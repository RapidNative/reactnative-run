import { parse as acornParse } from "acorn";

const REQUIRE_RE = /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
// Dynamic `import("x")`. Use a negative lookbehind to avoid matching `.import(`
// (e.g. method calls) and require `import` to be a standalone keyword.
const DYNAMIC_IMPORT_RE = /(?<![.$\w])import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
// Matches lines that are single-line comments or JSDoc/block comment continuations
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/?\*)/;
const EXTERNALS_RE = /^\/\/ @externals (.+)$/m;
const DEP_MANIFEST_RE = /^\/\/ @dep-manifest (.+)$/m;
const DEP_START_RE = /^\/\/ @dep-start (.+)$/gm;
const DEP_END_RE = /^\/\/ @dep-end (.+)$/gm;

/** Parse externals metadata from a package bundle body.
 *  Looks for a `// @externals {...}` comment line near the top.
 *  Falls back to empty object if not found. */
export function parseExternalsFromBody(code: string): Record<string, string> {
  const match = EXTERNALS_RE.exec(code);
  if (!match) return {};
  try { return JSON.parse(match[1]); } catch { return {}; }
}

/**
 * A call target that can name a module. The line scan also matches code written inside a string:
 * pdfjs-dist 6 builds its worker wrapper as `await import("${url}");` in a template literal, and the
 * bundle then failed fetching the package "${url}" (HTTP 400, Invalid package specifier). No module
 * specifier contains a template interpolation.
 */
function isSpecifier(target: string): boolean {
  return !target.includes("${");
}

/** Extract all require('...') and dynamic import('...') call targets from source */
export function findRequires(source: string): string[] {
  if (!source) return [];
  const requires: string[] = [];
  // Line by line, as before, but only the lines that can match: neither regex
  // matches without the literal "require" / "import", so jump between those.
  // Splitting a 30 MB dependency bundle into lines and building two RegExps
  // per line was seconds of a cold native build (and most of its GC).
  //
  // Each word is searched for again only once the scan has passed its last
  // hit, and a miss is final. Searching for both on every iteration read a
  // CommonJS package (thousands of `require`, no `import`) to its end once
  // per require: 646 ms for a 73-package web dependency set, on the main
  // thread while the editor opened, against 16 ms this way.
  let from = 0;
  let r = -2; // -2: not searched yet; -1: no further occurrence
  let m = -2;
  while (from < source.length) {
    if (r !== -1 && r < from) r = source.indexOf("require", from);
    if (m !== -1 && m < from) m = source.indexOf("import", from);
    const hit = r === -1 ? m : m === -1 ? r : Math.min(r, m);
    if (hit === -1) break;
    const lineStart = source.lastIndexOf("\n", hit) + 1;
    let lineEnd = source.indexOf("\n", hit);
    if (lineEnd === -1) lineEnd = source.length;
    from = lineEnd + 1;
    const line = source.slice(lineStart, lineEnd);
    // Skip comment lines to avoid picking up require() in JSDoc examples
    if (COMMENT_LINE_RE.test(line)) continue;
    let match: RegExpExecArray | null;
    LINE_REQUIRE_RE.lastIndex = 0;
    while ((match = LINE_REQUIRE_RE.exec(line)) !== null) {
      if (isSpecifier(match[1])) requires.push(match[1]);
    }
    LINE_IMPORT_RE.lastIndex = 0;
    while ((match = LINE_IMPORT_RE.exec(line)) !== null) {
      if (isSpecifier(match[1])) requires.push(match[1]);
    }
  }
  return requires;
}

// Reused by findRequires (reset per line) instead of one RegExp per line.
const LINE_REQUIRE_RE = new RegExp(REQUIRE_RE.source, REQUIRE_RE.flags);
const LINE_IMPORT_RE = new RegExp(DYNAMIC_IMPORT_RE.source, DYNAMIC_IMPORT_RE.flags);
/** Cheap gate for lowerDynamicImports: no possible `import(` means no parse. */
const MAYBE_DYNAMIC_IMPORT_RE = /(?<![.$\w])import\s*\(/;

/**
 * Rewrite require calls using a resolve callback.
 * resolveTarget returns a string to rewrite to, or null to leave unchanged.
 */
export function rewriteRequires(
  source: string,
  fromFile: string,
  resolveTarget: (target: string) => string | null,
): string {
  const requireRewritten = source.replace(
    REQUIRE_RE,
    (full: string, target: string): string => {
      const resolved = resolveTarget(target);
      if (resolved === null) return full;
      return 'require("' + resolved + '")';
    },
  );
  // Lower dynamic `import("x")` so it flows through the same module registry
  // as static requires. Wrap the result with __esModule interop so callers
  // like React.lazy — which expect a module namespace with `.default` —
  // work for plain CJS modules whose `module.exports` is the value itself.
  return rewriteDynamicImports(requireRewritten, (target) => {
    const resolved = resolveTarget(target);
    return resolved === null ? target : resolved;
  });
}

/**
 * Lower dynamic `import("x")` without rewriting require targets. Used for
 * prebundled npm package code where specifiers are already registry keys.
 */
export function lowerDynamicImports(source: string): string {
  // A full acorn parse of every prebundled package was the single largest cost
  // of a cold native build (~8s of 18s, while 3 of 90 packages have an
  // `import(` at all). esbuild emits ImportExpressions as `import(`, so no
  // match means nothing to lower.
  if (!MAYBE_DYNAMIC_IMPORT_RE.test(source)) return source;
  return rewriteDynamicImports(source, (target) => target);
}

function loweredDynamicImport(id: string): string {
  return (
    'Promise.resolve().then(function(){var m=require("' +
    id +
    '");return m&&m.__esModule?m:{default:m};})'
  );
}

/**
 * AST-based lowering of `import("x")` calls using acorn. Walks the parsed
 * tree and only rewrites real `ImportExpression` nodes whose argument is a
 * string literal, so source that merely *mentions* `import(...)` inside
 * strings, template literals, regex literals, or comments (e.g. React's
 * "lazy: Expected the result of a dynamic import()" error message) is
 * left untouched. Falls back to returning the source unchanged if parsing
 * fails — the regex-based passes that consume this output handle the rest.
 */
function rewriteDynamicImports(
  source: string,
  resolveId: (target: string) => string,
): string {
  let ast: AcornNode;
  try {
    ast = acornParse(source, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowImportExportEverywhere: true,
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      allowHashBang: true,
    }) as unknown as AcornNode;
  } catch {
    return source;
  }

  const edits: { start: number; end: number; target: string }[] = [];
  const visit = (node: AcornNode | null | undefined): void => {
    if (!node || typeof node !== "object" || typeof node.type !== "string") return;
    if (
      node.type === "ImportExpression" &&
      node.source &&
      node.source.type === "Literal" &&
      typeof (node.source as { value?: unknown }).value === "string"
    ) {
      edits.push({
        start: node.start as number,
        end: node.end as number,
        target: (node.source as unknown as { value: string }).value,
      });
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === "start" || key === "end" || key === "loc" || key === "range") continue;
      const v = (node as Record<string, unknown>)[key];
      if (Array.isArray(v)) {
        for (const item of v) visit(item as AcornNode);
      } else if (v && typeof v === "object" && typeof (v as AcornNode).type === "string") {
        visit(v as AcornNode);
      }
    }
  };
  visit(ast);

  if (edits.length === 0) return source;
  edits.sort((a, b) => b.start - a.start);
  let out = source;
  for (const e of edits) {
    const id = resolveId(e.target);
    out = out.slice(0, e.start) + loweredDynamicImport(id) + out.slice(e.end);
  }
  return out;
}

interface AcornNode {
  type: string;
  start?: number;
  end?: number;
  source?: AcornNode;
  [key: string]: unknown;
}

const PUBLIC_ENV_PREFIXES = ["EXPO_PUBLIC_", "NEXT_PUBLIC_"];

/**
 * Node `process` methods that npm packages call at load time, defined only when missing.
 * Silent, like Metro: there these packages resolve to their ESM builds and never call them.
 * three 0.187's CommonJS build runs `process.emitWarning("require(\"three\") is deprecated")`
 * as it loads, so every app using three / @react-three/* died with
 * "process.emitWarning is not a function" (CoachLife, Nov 2026).
 */
export const PRELUDE_PROCESS_STUBS =
  'if (typeof process.emitWarning !== "function") process.emitWarning = function () {};\n';

/**
 * Build the bundle preamble (Metro-style). Defines `process` global so npm
 * packages that check `process.env.NODE_ENV` work in the browser.
 * Optionally injects public env vars (EXPO_PUBLIC_*, NEXT_PUBLIC_*).
 * Optionally appends the router shim for virtualizing History/Location APIs.
 */
export function buildBundlePreamble(
  env?: Record<string, string>,
  routerShim?: boolean,
  /** This preamble serves the web bundle; native goes through metro-emit. */
  platform: string = "web"
): string {
  let preamble =
    "var process = globalThis.process || {};\n" +
    "process.env = process.env || {};\n" +
    PRELUDE_PROCESS_STUBS +
    'process.env.NODE_ENV = process.env.NODE_ENV || "development";\n' +
    // babel-preset-expo inlines this under Metro; expo / expo-router /
    // expo-modules-core branch on it at runtime.
    "process.env.EXPO_OS = process.env.EXPO_OS || " + JSON.stringify(platform) + ";\n";

  if (env) {
    for (const [key, value] of Object.entries(env)) {
      if (PUBLIC_ENV_PREFIXES.some((p) => key.startsWith(p))) {
        preamble += "process.env." + key + " = " + JSON.stringify(value) + ";\n";
      }
    }
  }

  if (routerShim) {
    preamble += buildRouterShim();
  }

  return preamble;
}

/**
 * Build a self-contained IIFE that virtualizes the History API.
 *
 * The iframe is loaded via a blob URL with the initial route encoded in the
 * hash fragment (e.g. blob:origin/uuid#/explore). Location properties are
 * [LegacyUnforgeable] so we can't override them, but we CAN call the real
 * replaceState to change the blob URL's pathname from the UUID to the
 * virtual path. After that, location.pathname returns the correct value
 * for Expo Router's initial route match.
 *
 * All subsequent pushState/replaceState calls are intercepted so no further
 * real URL changes occur. The current virtual route is stored in
 * window.__ROUTER_SHIM_HASH__ for the parent to read across iframe rebuilds.
 */
export function buildRouterShim(): string {
  return `(function() {
  var rawHash = location.hash.slice(1) || '/';

  var hashIdx = rawHash.indexOf('#');
  var virtualHash = '';
  var pathAndSearch = rawHash;
  if (hashIdx > 0) {
    virtualHash = rawHash.slice(hashIdx);
    pathAndSearch = rawHash.slice(0, hashIdx);
  }

  var searchIdx = pathAndSearch.indexOf('?');
  var virtualPathname = searchIdx >= 0 ? pathAndSearch.slice(0, searchIdx) : pathAndSearch;
  var virtualSearch = searchIdx >= 0 ? pathAndSearch.slice(searchIdx) : '';

  if (virtualPathname.charAt(0) !== '/') virtualPathname = '/' + virtualPathname;

  var virtualOrigin = location.origin || 'http://localhost';
  var virtualHref = virtualOrigin + virtualPathname + virtualSearch + virtualHash;

  // Override document.URL (configurable, unlike location.*)
  try {
    Object.defineProperty(Document.prototype, 'URL', {
      get: function() { return virtualHref; },
      configurable: true
    });
  } catch(e) {}

  // Wrap URL constructor so new URL(location.href) returns the virtual URL
  // instead of parsing the blob UUID as a pathname.
  var OrigURL = URL;
  var _URL = function(url, base) {
    var u = String(url);
    if (u.indexOf('blob:') === 0) u = virtualHref;
    if (arguments.length > 1) return new OrigURL(u, base);
    return new OrigURL(u);
  };
  _URL.prototype = OrigURL.prototype;
  _URL.createObjectURL = OrigURL.createObjectURL;
  _URL.revokeObjectURL = OrigURL.revokeObjectURL;
  _URL.canParse = OrigURL.canParse;
  window.URL = _URL;

  // Save real replaceState before overriding
  var _realReplaceState = history.replaceState;
  // Base blob URL without hash, for constructing absolute URLs in sync()
  var _blobBase = location.href.split('#')[0];

  var stack = [{ state: null, pathname: virtualPathname, search: virtualSearch, hash: virtualHash }];
  var stackIndex = 0;

  function currentEntry() { return stack[stackIndex]; }

  function sync() {
    var e = currentEntry();
    virtualPathname = e.pathname;
    virtualSearch = e.search;
    virtualHash = e.hash;
    virtualHref = virtualOrigin + virtualPathname + virtualSearch + virtualHash;
    var routeHash = '#' + e.pathname + e.search;
    window.__ROUTER_SHIM_HASH__ = routeHash;
    // Update the real blob URL hash, but only if it actually changed.
    var newUrl = _blobBase + routeHash;
    if (newUrl !== location.href) {
      try { _realReplaceState.call(history, e.state, '', newUrl); } catch(e) {}
    }
  }

  function parseUrl(url) {
    var s = String(url);
    // A blob: URL identifies THIS document, so its path segment is the blob UUID and is
    // never a route. Take the route from the fragment instead — the same convention the
    // initial mount uses when it reads location.hash, and what sync() writes back.
    //
    // Reading inner.pathname here instead meant any router calling
    // history.replaceState(state, '', location.href) on init — React Navigation does exactly
    // that — latched '/<blob-uuid>' as the current route. __ROUTER_SHIM_HASH__ then reported
    // the UUID, and a host that restores that value on reload (to preserve the in-app route
    // across a rebuild) remounted at blob:<new-uuid>#<old-uuid>, so Expo Router rendered
    // "Unmatched Route".
    //
    // Only a preview whose route is "/" could hit it: that is the one case where the mount
    // URL carries no fragment for the shim to read back, so a home screen broke on its own
    // while sibling routes ("#/explore" and friends) kept working. It was racy too — it only
    // bit when the router's replaceState ran before the first sync() had written the hash.
    if (s.indexOf('blob:') === 0) {
      var fragIdx = s.indexOf('#');
      // No fragment means the URL says nothing about the route, so stay where we are
      // rather than adopting the UUID.
      s = fragIdx >= 0 ? (s.slice(fragIdx + 1) || '/') : (virtualPathname + virtualSearch);
      if (s.charAt(0) !== '/') s = '/' + s;
    }
    try {
      var u = new OrigURL(s, virtualOrigin);
      return { pathname: u.pathname, search: u.search, hash: u.hash };
    } catch(e) {}
    var pathname = s, search = '', hash = '';
    var hi = pathname.indexOf('#');
    if (hi >= 0) { hash = pathname.slice(hi); pathname = pathname.slice(0, hi); }
    var si = pathname.indexOf('?');
    if (si >= 0) { search = pathname.slice(si); pathname = pathname.slice(0, si); }
    if (!pathname) pathname = '/';
    if (pathname.charAt(0) !== '/') pathname = '/' + pathname;
    return { pathname: pathname, search: search, hash: hash };
  }

  history.pushState = function(state, title, url) {
    if (url != null) {
      var p = parseUrl(url);
      // Ignore hash: it's our own route hash echoed back from location.hash
      stack = stack.slice(0, stackIndex + 1);
      stack.push({ state: state, pathname: p.pathname, search: p.search, hash: '' });
      stackIndex = stack.length - 1;
      sync();
    }
  };

  history.replaceState = function(state, title, url) {
    if (url != null) {
      var p = parseUrl(url);
      stack[stackIndex] = { state: state, pathname: p.pathname, search: p.search, hash: '' };
      sync();
    }
  };

  history.go = function(n) {
    if (!n) return;
    var ni = stackIndex + n;
    if (ni < 0) ni = 0;
    if (ni >= stack.length) ni = stack.length - 1;
    if (ni === stackIndex) return;
    stackIndex = ni;
    sync();
    window.dispatchEvent(new PopStateEvent('popstate', { state: currentEntry().state }));
  };
  history.back = function() { history.go(-1); };
  history.forward = function() { history.go(1); };

  Object.defineProperty(history, 'state', {
    get: function() { return currentEntry().state; },
    configurable: true
  });

  sync();
})();
`;
}

/** Fast djb2 hash for cache invalidation */
export function hashString(str: string): string {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

/** Module body for an imported .json file: `module.exports = <value>`.
 *  Parsed first so a malformed file reports a JSON error, not a JS one. */
export function jsonModule(filePath: string, source: string): string {
  let value: unknown;
  try {
    value = JSON.parse(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source);
  } catch (err) {
    throw new Error(filePath + ": Invalid JSON: " + (err instanceof Error ? err.message : String(err)));
  }
  return "module.exports = " + JSON.stringify(value) + ";";
}

// Must match SERVER_VERSION in reactnative-esm/src/index.ts
const DEPS_HASH_VERSION = "8";
// Native-only bundle-format version; folded into non-web hashes (see hashDeps).
// History: 2 = server-side worklets babel pass (PR #48);
//          3 = loose class fields for Metro parity (PR #55);
//          4 = codegenNativeComponent view-config pass for New Arch (SDK 57 / RN 0.86).
//          5 = .xml/image loaders so expo-router (and any .xml/.svg/image import)
//              builds for android; a clean nv rather than purging 4 immutable
//              cache layers (origin/CF/esm-cache proxy/tenant). See PR #87.
//          6 = native chunk banners define process.env.EXPO_OS (see
//              reactnative-esm/src/platform.ts rnEsbuildSettings).
//          7 = .fx side-effect re-exports are lazy on the server
//              (reactnative-esm lazy-fx-reexports plugin).
//          9 = the worklets babel pass covers EVERY package that can contain
//              worklets, not just reanimated/worklets themselves -- so
//              react-native-keyboard-controller, @gorhom/bottom-sheet and any
//              other animating package stop red-screening ("Passed handlers
//              that are not worklets"). See reactnative-esm/src/worklets.ts.
//         10 = package.json "react-native"/"browser" object maps apply on
//              native, as under Metro, so socket.io-client (and @base44/sdk,
//              which depends on it) stops bundling Node's `ws` and shipping
//              empty. See reactnative-esm/src/package-maps.ts.
//         11 = react-native-css-interop's dev-only upgrade warning stops
//              red-screening ("Couldn't find a navigation context") when a
//              className gains a shadow, transition or container after the
//              first render. See reactnative-esm/src/native-patches.ts.
export const NATIVE_DEPS_VERSION = "11";

/** Metro's "modulesRunBeforeMainModule": native bundles must execute this
 *  before the entry. Requested as a combined subpath so the server builds it
 *  in the same esbuild context as react-native itself. */
export const INITIALIZE_CORE_SUBPATH = "react-native/Libraries/Core/InitializeCore";

/** Metro injects these as prelude polyfills before any module runs. Without
 *  error-guard, `global.ErrorUtils` is undefined and InitializeCore's
 *  setUpErrorHandling crashes on the first setGlobalHandler call. Order
 *  matches Metro's getPolyfills(): console first, then error-guard. */
export const NATIVE_POLYFILL_SUBPATHS = [
  "@react-native/js-polyfills/console",
  "@react-native/js-polyfills/error-guard",
];

/** Expo's web-streams polyfill (global ReadableStream/WritableStream/
 *  TransformStream). expo/src/winter/runtime.native.ts does NOT install
 *  ReadableStream itself -- "ReadableStream is injected by Metro as a global":
 *  @expo/cli appends this file to Metro's getPolyfills(). We replace Metro, so
 *  without it expo/fetch's `response.body` getter (`new ReadableStream(...)`)
 *  throws "Property 'ReadableStream' doesn't exist" on Hermes. */
export const EXPO_STREAMS_POLYFILL_SUBPATH = "expo/virtual/streams.js";

/** First Expo SDK whose package ships virtual/streams.js (52 and below 404). */
const EXPO_STREAMS_POLYFILL_MIN_SDK = 53;

/** Subpaths a native bundle must run AFTER InitializeCore and before the
 *  entry. Metro runs the streams polyfill as a standalone prelude script, but
 *  here a subpath is served inside its package's combined chunk, so requiring
 *  it evaluates all of `expo` -- which must not happen before InitializeCore
 *  has set up the native environment. Nothing needs ReadableStream until app
 *  code runs, so after-core is equivalent for the app and safe for boot.
 *  `versions` is the project's dependency map; an expo version with no
 *  readable major (e.g. "latest") is skipped rather than risk requesting a
 *  file that isn't in the package. */
export function nativePostCoreSubpaths(versions: Record<string, string | undefined>): string[] {
  const major = Number(versions["expo"]?.match(/(\d+)/)?.[1]);
  return major >= EXPO_STREAMS_POLYFILL_MIN_SDK ? [EXPO_STREAMS_POLYFILL_SUBPATH] : [];
}

/** Hash a dependencies object to a stable cache key.
 *  Uses SHA-256 (via Web Crypto or Node crypto) truncated to 16 hex chars
 *  for collision resistance while keeping URLs short.
 *  Includes a version prefix so cache is invalidated when bundling logic changes.
 *  `subpaths` (e.g. "expo-router/drawer") are folded in because the server
 *  bundles them combined with their base package — different used subpaths
 *  produce a different bundle and must not collide on cache key. */
export async function hashDeps(deps: Record<string, string>, subpaths: string[] = [], platform?: string): Promise<string> {
  const sorted = Object.keys(deps).sort().map(k => `${k}@${deps[k]}`).join(",");
  const subs = subpaths.length ? `;subpaths:${[...subpaths].sort().join(",")}` : "";
  // Platform folds into the hash ONLY when non-web, so every existing web hash
  // (and the production bundle-deps cache behind it) stays valid. Must match
  // hashDepsServer in reactnative-esm exactly.
  //
  // NATIVE_DEPS_VERSION: bump when a server-side change alters NATIVE bundle
  // output for the same dep set (e.g. the worklets babel pass). Same hash +
  // different bytes silently poisons every layer that treats bundle-deps as
  // immutable (server cache, CDN, the CLI's disk cache); a bump mints fresh
  // native hashes while web keys stay byte-identical.
  const plat = platform && platform !== "web" ? `;platform=${platform};nv=${NATIVE_DEPS_VERSION}` : "";
  const input = `v${DEPS_HASH_VERSION}:${sorted}${subs}${plat}`;

  // Web Crypto API (works in browsers and workers)
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    const data = new TextEncoder().encode(input);
    const buf = await crypto.subtle.digest("SHA-256", data);
    const arr = Array.from(new Uint8Array(buf));
    return arr.map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
  }

  // Fallback: djb2 (Node.js without crypto, shouldn't normally happen)
  return hashString(input);
}

/** Scan source files for bare subpath imports of direct dependencies
 *  (e.g. `expo-router/drawer`, `react-dom/client`). Returns the unique set.
 *
 *  Why: the dep-bundle server bundles each direct dep as its own isolated
 *  esbuild IIFE. A subpath imported only by *user* code (never by a dep) is
 *  not in that bundle, so it falls through to a standalone `/pkg` fetch that
 *  re-bundles the base package's private internals — producing a SECOND copy
 *  of module-level singletons like expo-router's `CurrentRouteContext`. The
 *  Drawer then reads a context with no Provider → "No filename found".
 *
 *  By reporting used subpaths up front, the server can bundle them together
 *  with their base in one esbuild run (shared internals → one context). This
 *  is usage-driven: only subpaths actually imported are combined, so unused
 *  ones are never built (fast) and nothing is hardcoded per package. */
export function collectUsedSubpaths(
  files: Array<{ content: string }>,
  depNames: Set<string>,
): string[] {
  const found = new Set<string>();
  // Match the string literal of: `from "x"`, `require("x")`, `import("x")`,
  // and bare `import "x"`. Captures the specifier.
  const re = /(?:\bfrom|\brequire\s*\(|\bimport\s*\(|\bimport)\s*["']([^"']+)["']/g;
  for (const { content } of files) {
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(content)) !== null) {
      const spec = m[1];
      if (spec[0] === "." || spec[0] === "/") continue; // relative/absolute
      // Derive the base package (handle scoped @scope/name/sub).
      let base: string;
      if (spec[0] === "@") {
        const parts = spec.split("/");
        if (parts.length < 3) continue; // @scope/name has no subpath
        base = parts.slice(0, 2).join("/");
      } else {
        const slash = spec.indexOf("/");
        if (slash === -1) continue; // bare package, no subpath
        base = spec.slice(0, slash);
      }
      if (depNames.has(base) && spec !== base) found.add(spec);
    }
  }
  return [...found];
}

/** The last line the package server writes after every bundled package (`/pkg` bodies and
 *  each real chunk of a dependency bundle). */
const PACKAGE_LAST_LINE = 'if (typeof __module !== "undefined") { module.exports = __module; }';

/**
 * Why a 200 body from the package server is not whole, or null when it is (or when the body is
 * in a format this cannot judge, such as a stub).
 *
 * A response can arrive cut off and still look like a success: a caching proxy that talks
 * HTTP/1.0 upstream stores whatever came before the connection dropped, and `fetch` decodes a
 * compressed stream that ends early without an error. The status is 200 and nothing throws, so
 * the only evidence is the body. Both formats the server writes end in a fixed line, and a cut
 * always keeps the head and loses the tail:
 *
 *  - `/pkg`: starts `// Bundled: <spec>`, ends with the `module.exports = __module` line.
 *  - `/bundle-deps`: starts `// @dep-bundle <hash>`, ends with a `// @dep-end <name>` line.
 *
 * In production a dependency bundle cut to 258KB of 32MB parsed as 16 of its 120 packages with
 * no warning, every other package was fetched singly, and one of those was cut too: the device
 * got a bundle that did not compile ("')' expected"), cached for good.
 *
 * `tail` lets a caller holding a large buffer pass only its two ends.
 */
export function incompleteBodyReason(head: string, tail: string = head): string | null {
  const end = tail.slice(-600).trimEnd();
  if (head.startsWith("// Bundled: ")) {
    return end.endsWith(PACKAGE_LAST_LINE) ? null : "the package is cut off before its last line";
  }
  if (head.startsWith("// @dep-bundle ")) {
    return /(?:^|\n)\/\/ @dep-end [^\n]+$/.test(end) ? null : "the dependency bundle is cut off before its last // @dep-end line";
  }
  return null;
}

/** Response header a caching `fetch` sets on the error it returns in place of a cut-off 200. */
export const INCOMPLETE_RESPONSE_HEADER = "x-incomplete-response";

/** A package that arrived cut off. Never stubbed: the next build must ask again. */
export class IncompletePackageError extends Error {
  constructor(specifier: string, reason: string) {
    super("Failed to fetch package '" + specifier + "': " + reason + "; refusing to bundle part of a package");
    this.name = "IncompletePackageError";
  }
}

/** Read a 200 `/bundle-deps` response; null (with a warning) when the body is cut off. */
export async function readDepBundle(res: Response): Promise<{ manifest: Record<string, string>; packages: Record<string, string> } | null> {
  const code = await res.text();
  const reason = incompleteBodyReason(code);
  if (reason) {
    console.warn(`[prefetch] ignoring a dependency bundle answered with HTTP ${res.status}: ${reason} (${code.length} characters received)`);
    return null;
  }
  return parseDepBundle(code);
}

/** Parse a dep bundle response into individual package code chunks.
 *  Format: `// @dep-start <name>\n..code..\n// @dep-end <name>` */
export function parseDepBundle(code: string): { manifest: Record<string, string>; packages: Record<string, string> } {
  let manifest: Record<string, string> = {};
  const manifestMatch = DEP_MANIFEST_RE.exec(code);
  if (manifestMatch) {
    try { manifest = JSON.parse(manifestMatch[1]); } catch {}
  }

  const packages: Record<string, string> = {};
  const startRe = /^\/\/ @dep-start (.+)$/gm;
  let match: RegExpExecArray | null;

  while ((match = startRe.exec(code)) !== null) {
    const name = match[1];
    const startIdx = match.index + match[0].length + 1; // skip newline
    const endMarker = `// @dep-end ${name}`;
    const endIdx = code.indexOf(endMarker, startIdx);
    if (endIdx !== -1) {
      packages[name] = code.slice(startIdx, endIdx).trimEnd();
    }
  }

  return { manifest, packages };
}

/**
 * The version to fetch a `@react-native/*` package at when nothing else pins it.
 *
 * These scoped packages are published in lockstep with `react-native` core — a project on
 * react-native 0.81.4 gets @react-native/assets-registry 0.81.4 — so core's declared version is
 * the correct answer, and it is already in package.json.
 *
 * WHY THIS EXISTS
 * They are almost never direct dependencies (they arrive under expo, expo-asset, react-native
 * itself), and the package server externalizes them WITHOUT reporting a version: for RN/Expo
 * builds it strips `@react-native/*` out of the externals list before the branch that records
 * versions ever runs, so `X-Externals` comes back `{}`. With no version from either source the
 * specifier stayed bare, which the server resolves as `@latest` — silently following whatever
 * npm tagged most recently, across major RN releases.
 *
 * That is not hypothetical. @react-native/assets-registry@0.87.0 (published 2026-08-11) rewrote
 * `registry.js` from a real implementation into `require('react-native').AssetRegistry.registerAsset`.
 * On web `react-native` is aliased to react-native-web, which has no top-level `AssetRegistry`, so
 * every project that rebuilt after that date died on "Cannot read properties of undefined (reading
 * 'registerAsset')" — with no project change, and a stack pointing only into an anonymous bundled
 * IIFE. 0.86.2 and every earlier release work fine.
 *
 * Ranges pass through unchanged (`~0.81.4` resolves server-side, same as any other dependency), so
 * this pins to the project's own RN line rather than to an exact release.
 */
export function rnCoreVersionFor(
  baseName: string,
  versions: Record<string, string>,
): string | undefined {
  if (!baseName.startsWith("@react-native/")) return undefined;
  return versions["react-native"];
}

/**
 * The version to fetch `react-dom` at when the project doesn't declare it: react's own.
 *
 * React requires `react` and `react-dom` to be the EXACT same version — react-dom throws
 * "Incompatible React versions" at boot otherwise. Expo templates declare `react` but usually not
 * `react-dom` (it only matters on web, where react-native-web pulls it in as a peer). The package
 * server npm-installs react-native-web in isolation, so npm resolves that peer range to the newest
 * matching release and `X-Externals` pins react-dom there (e.g. react 19.1.0 declared, react-dom
 * 19.2.8 fetched) — guaranteed to drift from the project's react whenever npm publishes a newer one.
 *
 * Callers consult this BEFORE transitiveDepsVersions so the project's declared react always wins
 * over the server's isolated peer resolution. An explicit `react-dom` entry in package.json still
 * takes priority via the `versions[baseName]` lookup ahead of this.
 */
export function reactDomVersionFor(
  baseName: string,
  versions: Record<string, string>,
): string | undefined {
  if (baseName !== "react-dom") return undefined;
  return versions["react"];
}

/** `@expo/*` packages whose major follows the Expo SDK, like the `expo-*` packages. */
const SDK_ALIGNED_EXPO_SCOPED = new Set(["@expo/metro-runtime", "@expo/log-box", "@expo/ui"]);

/**
 * The version to fetch an undeclared Expo package at: the project's Expo SDK line.
 *
 * From SDK 55 on, every `expo-*` package (and the few `@expo/*` ones in SDK_ALIGNED_EXPO_SCOPED)
 * shares its major with the SDK: a project on expo 57 uses expo-asset 57.x, expo-font 57.x,
 * expo-constants 57.x. So `^<sdk>.0.0` is the right line for any of them the project does not
 * declare itself.
 *
 * WHY THIS EXISTS
 * Some Expo packages import siblings they do not declare: expo-font requires `expo-asset` with no
 * dependency on it (it arrives under `expo`). The package server builds expo-font in isolation, so
 * expo-asset is never installed there and `X-Externals` has no version for it; `expo`'s own
 * externals don't list it either. On the per-package path (a missed `/bundle-deps`, or a package
 * fetched outside the deps bundle) the specifier stayed bare, which the server resolves as `@latest`.
 *
 * That followed npm into the next SDK. expo-asset@58.0.16 (published 2026-10-15) imports
 * `expo/internal/bundle-origin`, a module expo 57 does not have. The importer's `expo` resolves to the
 * project's declared expo, so the server answered HTTP 500 "Could not resolve
 * expo/internal/bundle-origin" and the preview failed to build, with no project change of its own.
 *
 * Declared and transitive pins still win: callers consult this after transitiveDepsVersions.
 * Below SDK 55 the majors are not aligned (expo 54 ships expo-asset 12.x), and the `sdk-54` dist-tags
 * are missing on several packages, so those projects are left unchanged. A tag or URL in place of a
 * version (`latest`, `next`, a git URL) is not an SDK line and is left alone too.
 */
export function expoSdkVersionFor(
  baseName: string,
  versions: Record<string, string>,
): string | undefined {
  if (!baseName.startsWith("expo-") && !SDK_ALIGNED_EXPO_SCOPED.has(baseName)) return undefined;
  const match = /^\s*[\^~=v]?\s*(\d+)\.\d+/.exec(versions["expo"] ?? "");
  if (!match) return undefined;
  const sdk = Number(match[1]);
  if (sdk < 55) return undefined;
  return `^${sdk}.0.0`;
}
