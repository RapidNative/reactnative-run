import { countNewlines } from "../source-map.js";
import { Transformer } from "../types.js";
import { typescriptTransformer } from "./typescript.js";

function isJsxFile(filename: string): boolean {
  return filename.endsWith(".tsx") || filename.endsWith(".jsx");
}

/**
 * Extract a hook signature string from source.
 *
 * Returns the full ordered sequence of hook calls (with duplicates), joined by
 * newline. This is passed to $RefreshSig$ so React Refresh can detect ANY change
 * that affects the hook fiber chain — including adding a second call to an
 * already-present hook (e.g. a second useMutation).
 *
 * Why NOT deduplicate: if we used a Set, adding a second `useMutation` would
 * leave the signature unchanged → React Refresh would attempt an in-place update
 * → "Rendered more hooks than during the previous render" crash. The full
 * ordered sequence changes whenever hook count or order changes, so React
 * Refresh always forces a clean remount instead.
 */
function extractHookSignature(src: string): string {
  const hooks: string[] = [];
  const re = /\buse[A-Z][a-zA-Z0-9]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    hooks.push(m[0]);
  }
  return hooks.join('\n');
}

/**
 * Detect React component names from source code.
 * Heuristic: any function or const/let with an uppercase first letter.
 * We scan BOTH original source (catches `export default function App`)
 * and transformed output (catches sucrase rewrites like `function App`).
 */
function detectComponents(originalSrc: string, transformedCode: string): string[] {
  const seen = new Set<string>();
  const components: string[] = [];

  // Patterns to match component-like declarations
  const patterns = [
    // function Foo(, export function Foo(, export default function Foo(
    /(?:export\s+(?:default\s+)?)?function\s+([A-Z][a-zA-Z0-9]*)\s*\(/g,
    // const Foo =, let Foo =, var Foo =  (covers arrow components, React.memo, etc.)
    /(?:export\s+)?(?:const|let|var)\s+([A-Z][a-zA-Z0-9]*)\s*=/g,
  ];

  for (const src of [originalSrc, transformedCode]) {
    for (const pattern of patterns) {
      const re = new RegExp(pattern.source, pattern.flags);
      let match: RegExpExecArray | null;
      while ((match = re.exec(src)) !== null) {
        const name = match[1];
        if (!seen.has(name)) {
          seen.add(name);
          components.push(name);
        }
      }
    }
  }

  return components;
}

/** Custom hooks a module defines at its top level: `function useX(` and `const useX =`. */
function detectHooks(transformedCode: string): string[] {
  const seen = new Set<string>();
  const patterns = [
    /\bfunction\s+(use[A-Z][a-zA-Z0-9]*)\s*\(/g,
    /\b(?:const|let|var)\s+(use[A-Z][a-zA-Z0-9]*)\s*=/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(transformedCode)) !== null) seen.add(m[1]);
  }
  return [...seen];
}

/**
 * Expressions that read the hooks a module imports, as sucrase compiled them:
 * `_useWeather.useWeather`, `NS.useThing`, `_react2.default.useMemo`, and
 * `_useWeather2.default` for a default import. Only names that sucrase bound to
 * a `require()` are used, so every expression is safe to evaluate at the end of
 * the module.
 */
function importedHookExpressions(transformedCode: string): string[] {
  const roots = new Set<string>();
  const defaults = new Set<string>();
  let m: RegExpExecArray | null;
  const requireRe = /\bvar\s+([\w$]+)\s*=\s*require\(/g;
  while ((m = requireRe.exec(transformedCode)) !== null) roots.add(m[1]);
  const interopRe = /\bvar\s+([\w$]+)\s*=\s*_interopRequire(Default|Wildcard)\(\s*[\w$]+\s*\)/g;
  while ((m = interopRe.exec(transformedCode)) !== null) {
    roots.add(m[1]);
    if (m[2] === "Default") defaults.add(m[1]);
  }
  const out = new Set<string>();
  for (const name of defaults) out.add(name + ".default");
  // No lookbehind: this runs in customers' browsers, and older Safari cannot parse one.
  const memberRe = /(^|[^\w$.])([\w$]+)((?:\.default)?)\.(use[A-Z][a-zA-Z0-9]*)\b/g;
  while ((m = memberRe.exec(transformedCode)) !== null) {
    if (roots.has(m[2])) out.add(m[2] + m[3] + "." + m[4]);
  }
  return [...out];
}

/**
 * Code for the end of a module: works out the module's refresh key and records
 * it for the hooks the module defines.
 *
 * A refresh signature made of the hook names in a component's own file cannot
 * see a custom hook in ANOTHER file change the hooks it uses. React Refresh
 * then keeps the component's state and the new hooks run against the old state:
 * "Should have a queue", "Rendered more hooks", or a TypeError reading [1] of
 * null in updateMemo / updateCallback ("prevState is null" in Firefox).
 *
 * So each module records a key for every hook it defines (its own hook names
 * plus the keys of the hooks it imports), and a component's signature is its
 * file's hook names plus the keys of the hooks it imports. The key is read from
 * the very functions the module is bound to, so it changes exactly when the
 * hooks this module will call have changed: through a barrel file, through a
 * hook that calls another hook, and when the screen is only re-run by a later
 * update. Babel's react-refresh plugin gets the same result with getCustomHooks.
 */
function buildHookKeyCode(
  filename: string,
  hookSig: string,
  hooks: string[],
  imported: string[],
): string {
  // Each imported hook adds its key, read when the module runs. A hook that is
  // not there yet is an import cycle at work (AuthContext.tsx imports
  // LoginModal.tsx, which takes useAuth from AuthContext.tsx: on the first
  // load LoginModal finishes before useAuth exists). It would be there when the
  // module is re-run by a hot update, so the key would change on an edit that
  // touched no hooks and the screen would lose its state. So what a module saw
  // the first time it ran decides, per import, for this page load
  // (__RNRUN_HOOK_DEPS__): an import that was missing then is left out of the
  // key for good (the names-only signature, as before), and one that is
  // missing in a later run (a cycle entered from the other side) keeps the key
  // it last had.
  let code =
    "var _refreshKey = (function (g, file, key, deps) {\n" +
    "  var keys = g.__RNRUN_HOOK_KEYS__ || (g.__RNRUN_HOOK_KEYS__ = new WeakMap());\n" +
    "  var seen = g.__RNRUN_HOOK_DEPS__ || (g.__RNRUN_HOOK_DEPS__ = {});\n" +
    "  for (var i = 0; i < deps.length; i++) {\n" +
    "    var id = file + \"\\n\" + deps[i][0], part = undefined;\n" +
    "    try { var f = deps[i][1](); if (typeof f === \"function\" && keys.has(f)) part = keys.get(f); } catch (e) {}\n" +
    "    var known = Object.prototype.hasOwnProperty.call(seen, id);\n" +
    "    if (known && seen[id] === null) continue;\n" +
    "    if (part === undefined) { if (!known) { seen[id] = null; continue; } part = seen[id]; }\n" +
    "    seen[id] = part;\n" +
    "    key += \"\\n\" + part;\n" +
    "  }\n" +
    "  var h = 5381;\n" +
    "  for (var j = 0; j < key.length; j++) h = ((h << 5) + h + key.charCodeAt(j)) | 0;\n" +
    "  return { key: key, add: function (f) { if (typeof f === \"function\") keys.set(f, \"#\" + (h >>> 0).toString(36)); } };\n" +
    // globalThis is `window` in the preview and `global` on the phone; a module
    // can also run where there is no window (an API route).
    '})(typeof globalThis !== "undefined" ? globalThis : typeof global !== "undefined" ? global : window, ' +
    JSON.stringify(filename) + ", " + JSON.stringify(hookSig) + ", [" +
    imported.map((e) => "[" + JSON.stringify(e) + ", function () { return " + e + "; }]").join(", ") +
    "]);\n";
  for (const name of hooks) {
    code += "if (typeof " + name + ' === "function") _refreshKey.add(' + name + ");\n";
  }
  return code;
}

/**
 * Wrap a base transformer with React Refresh instrumentation for .tsx/.jsx.
 * A file of any source type that defines hooks also records their refresh keys
 * (buildHookKeyCode), so the screens that use them know when to reset.
 *
 * style "web" (default): the historical browser runtime -- registration goes
 * through window.__REACT_REFRESH_RUNTIME__ and a module.hot.accept() marks
 * the accept boundary for the postMessage HMR runtime.
 *
 * style "metro": the Metro/native convention. metro-runtime's define() in DEV
 * exposes bare $RefreshReg$/$RefreshSig$ globals around factory execution
 * (when RN's setUpReactRefresh installed global.__ReactRefresh), and computes
 * refresh boundaries itself -- no window, no explicit accept.
 */
export function createReactRefreshTransformer(
  base: Transformer,
  style: "web" | "metro" = "web"
): Transformer {
  return {
    transform(params) {
      const result = base.transform(params);

      if (!/\.[cm]?[jt]sx?$/.test(params.filename)) {
        return result;
      }

      const components = isJsxFile(params.filename) ? detectComponents(params.src, result.code) : [];
      const hooks = detectHooks(result.code);
      if (components.length === 0 && hooks.length === 0) {
        return result;
      }

      // Compute hook signature for this module — changes when hooks are added/removed
      const hookSig = extractHookSignature(params.src + result.code);
      // ...and the part of the signature that follows the hooks this module imports.
      const hookKeyCode = buildHookKeyCode(
        params.filename,
        hookSig,
        hooks,
        importedHookExpressions(result.code),
      );

      if (components.length === 0) {
        // A file that only defines hooks (useWeather.ts): record their keys.
        // No registration and no accept, so it is not a refresh boundary.
        return { code: result.code + "\n" + hookKeyCode, sourceMap: result.sourceMap };
      }

      if (style === "metro") {
        let preamble = "";
        for (const name of components) {
          preamble +=
            "var _s_" + name + ' = typeof $RefreshSig$ === "function" ? $RefreshSig$() : function(t){return t;};\n';
        }
        let postamble = "\n" + hookKeyCode;
        for (const name of components) {
          postamble +=
            'if (typeof ' + name + ' === "function" && typeof $RefreshReg$ === "function") {\n' +
            "  _s_" + name + "(" + name + ", _refreshKey.key);\n" +
            "  $RefreshReg$(" + name + ", " + JSON.stringify(name) + ");\n" +
            "}\n";
        }
        let sourceMap = result.sourceMap;
        if (sourceMap) {
          const preambleLines = countNewlines(preamble);
          sourceMap = { ...sourceMap, mappings: ";".repeat(preambleLines) + sourceMap.mappings };
        }
        return { code: preamble + result.code + postamble, sourceMap };
      }

      // Check if module uses createContext (needs HMR identity preservation)
      const usesCreateContext =
        params.src.includes('createContext') || result.code.includes('createContext');

      // Preamble: set up refresh hooks scoped to this module + signature vars per component
      let preamble =
        'var _prevRefreshReg = window.$RefreshReg$;\n' +
        'var _prevRefreshSig = window.$RefreshSig$;\n' +
        'var _refreshModuleId = ' + JSON.stringify(params.filename) + ';\n' +
        'window.$RefreshReg$ = function(type, id) {\n' +
        '  if (window.__REACT_REFRESH_RUNTIME__) {\n' +
        '    window.__REACT_REFRESH_RUNTIME__.register(type, _refreshModuleId + " " + id);\n' +
        '  }\n' +
        '};\n' +
        'window.$RefreshSig$ = function() {\n' +
        '  if (window.__REACT_REFRESH_RUNTIME__) {\n' +
        '    return window.__REACT_REFRESH_RUNTIME__.createSignatureFunctionForTransform();\n' +
        '  }\n' +
        '  return function(type) { return type; };\n' +
        '};\n';
      // One signature function per component — enables hooks-change detection
      for (const name of components) {
        preamble += 'var _s_' + name + ' = $RefreshSig$();\n';
      }

      // Context identity preservation: patch React.createContext so that on HMR
      // re-executions the same context object is returned instead of a new one.
      // Without this, Provider uses a new context reference while consumers still
      // hold the old one → useContext() returns null → "must be used within Provider".
      // Contexts are keyed by moduleId + call-order index and stored in
      // window.__HMR_CONTEXTS__ which persists across re-executions.
      if (usesCreateContext) {
        preamble +=
          'var _hmrCtxIdx = 0;\n' +
          'var _hmrOrigCC;\n' +
          'try {\n' +
          '  var _hmrReact = require("react");\n' +
          '  _hmrOrigCC = _hmrReact.createContext;\n' +
          '  if (!window.__HMR_CONTEXTS__) window.__HMR_CONTEXTS__ = {};\n' +
          '  _hmrReact.createContext = function(defaultValue) {\n' +
          '    var key = _refreshModuleId + ":ctx:" + (_hmrCtxIdx++);\n' +
          '    if (window.__HMR_CONTEXTS__[key]) return window.__HMR_CONTEXTS__[key];\n' +
          '    var ctx = _hmrOrigCC(defaultValue);\n' +
          '    window.__HMR_CONTEXTS__[key] = ctx;\n' +
          '    return ctx;\n' +
          '  };\n' +
          '} catch(_e) {}\n';
      }

      // Postamble: register each component and accept HMR
      let postamble = '\n' + hookKeyCode;
      for (const name of components) {
        postamble +=
          'if (typeof ' + name + ' === "function") {\n' +
          // __HMR_RESET_STATE__: a custom hook in another file changed its hooks (hmr-runtime.ts)
          '  _s_' + name + '(' + name + ', _refreshKey.key, window.__HMR_RESET_STATE__ === true);\n' +
          '  $RefreshReg$(' + name + ', ' + JSON.stringify(name) + ');\n' +
          '}\n';
      }
      // Restore original React.createContext after module body runs
      if (usesCreateContext) {
        postamble +=
          'if (_hmrOrigCC) {\n' +
          '  try { require("react").createContext = _hmrOrigCC; } catch(_e) {}\n' +
          '}\n';
      }
      postamble +=
        'window.$RefreshReg$ = _prevRefreshReg;\n' +
        'window.$RefreshSig$ = _prevRefreshSig;\n' +
        'if (module.hot) {\n' +
        '  module.hot.accept();\n' +
        '}\n';

      // Offset source map to account for preamble lines
      let sourceMap = result.sourceMap;
      if (sourceMap) {
        const preambleLines = countNewlines(preamble);
        sourceMap = {
          ...sourceMap,
          mappings: ";".repeat(preambleLines) + sourceMap.mappings,
        };
      }

      return { code: preamble + result.code + postamble, sourceMap };
    },
  };
}

/** Pre-built React Refresh transformer wrapping the default TypeScript transformer */
export const reactRefreshTransformer: Transformer =
  createReactRefreshTransformer(typescriptTransformer);

/** Metro-convention Fast Refresh transformer for native (Expo Go) bundles. */
export const metroReactRefreshTransformer: Transformer =
  createReactRefreshTransformer(typescriptTransformer, "metro");
