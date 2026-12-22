// Regression tests: a hot update never runs new hooks against a screen's old state.
//
// A component's refresh signature used to be the hook names in its own file. It
// could not see a custom hook in another file change the hooks it uses, so React
// Refresh kept the screen's state and React crashed a few seconds after a save:
//   - "Should have a queue" / "Rendered more hooks than during the previous render"
//   - TypeError in updateMemo / updateCallback, reading [1] of a null hook state:
//     "prevState is null" in Firefox, "Cannot read properties of null (reading '1')"
//     in Chrome and here.
// 1.5.32 covered one case in the web runtime (a plain .ts hook file changed and
// its screen was re-run by that same update). Still crashing after it:
//   web    - the hook sits in a .tsx file (a context/provider file), behind a
//            barrel, or behind another hook: the screen keeps the old hook until a
//            later update re-runs it, and that update changes no hook names
//   native - every case, the plain .ts one included
//
// These run the real output (transformer + runtime) with real react,
// react-refresh and react-test-renderer. Each screen prints `m<mount>|<value>`:
// the mount number goes up when React remounts it, i.e. when its state was reset.
//
// Run: npm test  (builds with tsc, then `node --test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { HMR_RUNTIME_TEMPLATE } from '../dist/hmr-runtime.js';
import {
  reactRefreshTransformer,
  metroReactRefreshTransformer,
  emitMetroModule,
  buildMetroHmrBody,
  ModuleIdRegistry,
} from '../dist/index.js';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const cacheDir = path.join(here, '../../reactnative-esm/cache');
const preludeFile = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).find((f) => f.startsWith('prelude-')) : undefined;

// ---------------------------------------------------------------- sources

const SCREEN = '/app/index.tsx';
const HOOK = '/src/useWeather.ts';
const ENTRY = '/index.tsx';

const screen = (hookImport, call = 'useWeather()') => `import React, { useState } from 'react';
${hookImport}
export default function Home() {
  const [id] = useState(() => ++globalThis.__mounts);
  return 'm' + id + '|' + ${call};
}`;
const fromHookFile = `import { useWeather } from '${HOOK}';`;
const hookFile = (body) => `import { useState, useMemo, useCallback } from 'react';
export function useWeather() { ${body} }`;
const NULL_STATE = 'const [a] = useState(null); return String(a);';
const MEMO = 'const a = useMemo(() => 7, []); return String(a);';

const entry = (root) => `import React from 'react';
import { create } from 'react-test-renderer';
import Screen from '${root}';
globalThis.__render = () => { globalThis.__root = create(React.createElement(Screen)); };`;

const scenarios = {
  plainHookFile: {
    files: { [SCREEN]: screen(fromHookFile), [HOOK]: hookFile(NULL_STATE) },
    steps: [{ [HOOK]: hookFile(MEMO) }],
  },
  sameHooks: {
    files: { [SCREEN]: screen(fromHookFile), [HOOK]: hookFile('const [a] = useState(1); return a;') },
    steps: [
      { [HOOK]: hookFile('const [a] = useState(1); return a * 10;') },
      { [SCREEN]: screen(fromHookFile) + '\n// saved again' },
    ],
  },
  hookInTsxFile: (oneUpdate) => {
    const v = (body) => `import React, { useState, useMemo } from 'react';
export function WeatherBadge() { return null; }
export function useWeather() { ${body} }`;
    const imp = `import { useWeather } from '/src/Weather.tsx';`;
    const hookEdit = { '/src/Weather.tsx': v(MEMO) };
    const screenEdit = { [SCREEN]: screen(imp) + '\n// saved again' };
    return {
      files: { [SCREEN]: screen(imp), '/src/Weather.tsx': v(NULL_STATE) },
      steps: oneUpdate ? [{ ...hookEdit, ...screenEdit }] : [hookEdit, screenEdit],
    };
  },
  providerFile: (() => {
    const v = (hookBody) => `import React, { createContext, useContext, useState, useCallback } from 'react';
const AuthContext = createContext(null);
export function AuthProvider({ children }) { const [user] = useState('riya'); return React.createElement(AuthContext.Provider, { value: { user } }, children); }
export function useAuth() { ${hookBody} }`;
    const home = screen(`import { useAuth } from '/src/AuthContext.tsx';`, 'useAuth().user');
    return {
      root: '/app/_layout.tsx',
      files: {
        '/app/_layout.tsx': `import React from 'react';
import { AuthProvider } from '/src/AuthContext.tsx';
import Home from '${SCREEN}';
export default function Layout() { return React.createElement(AuthProvider, null, React.createElement(Home)); }`,
        [SCREEN]: home,
        '/src/AuthContext.tsx': v('const [pending] = useState(null); return useContext(AuthContext);'),
      },
      steps: [
        { '/src/AuthContext.tsx': v('const refresh = useCallback(() => {}, []); const [pending] = useState(null); return { ...useContext(AuthContext), refresh };') },
        { [SCREEN]: home + '\n// saved again' },
      ],
    };
  })(),
  barrel: {
    files: {
      [SCREEN]: screen(`import { useWeather } from '/src/hooks.ts';`),
      '/src/hooks.ts': `export { useWeather } from '${HOOK}';`,
      [HOOK]: hookFile(NULL_STATE),
    },
    steps: [
      { [HOOK]: hookFile(MEMO) },
      { '/src/hooks.ts': `export { useWeather } from '${HOOK}';\nexport const VERSION = 2;` },
    ],
  },
  hookInsideHook: (() => {
    const outer = (p) => `import useInner from '/src/useInner.ts';\nexport function useWeather() { return '${p}' + useInner(); }`;
    const inner = (body) => `import { useState, useMemo } from 'react';\nexport default function useInner() { ${body} }`;
    return {
      files: { [SCREEN]: screen(fromHookFile), [HOOK]: outer('w'), '/src/useInner.ts': inner(NULL_STATE) },
      steps: [{ '/src/useInner.ts': inner(MEMO) }, { [HOOK]: outer('W') }],
    };
  })(),
  sameNamesOtherFile: {
    // The hook file's own text keeps the same hook names: only the file it takes useThing from changes.
    files: {
      [SCREEN]: screen(fromHookFile),
      [HOOK]: `import { useThing } from '/src/a.ts';\nexport function useWeather() { return String(useThing()); }`,
      '/src/a.ts': `import { useState } from 'react';\nexport function useThing() { const [a] = useState(null); return a; }`,
      '/src/b.ts': `import { useMemo } from 'react';\nexport function useThing() { return useMemo(() => 7, []); }`,
      '/app/other.tsx': `import '/src/b.ts';\nexport default function Other() { return null; }`,
    },
    steps: [{ [HOOK]: `import { useThing } from '/src/b.ts';\nexport function useWeather() { return String(useThing()); }` }],
  },
  importCycle: (() => {
    // AuthContext.tsx renders LoginModal.tsx, which takes useAuth from AuthContext.tsx. On the
    // first load LoginModal finishes before useAuth exists; a hot update re-runs it after.
    const modal = (extra) => `import React, { useState } from 'react';
import { useAuth } from '/src/AuthContext.tsx';
export default function LoginModal() { const [id] = useState(() => ++globalThis.__mounts); return 'm' + id + '|' + useAuth().user; }${extra}`;
    return {
      root: '/app/_layout.tsx',
      files: {
        '/app/_layout.tsx': `import React from 'react';
import { AuthProvider } from '/src/AuthContext.tsx';
export default function Layout() { return React.createElement(AuthProvider); }`,
        '/src/AuthContext.tsx': `import React, { createContext, useContext, useState } from 'react';
import LoginModal from '/src/LoginModal.tsx';
const Ctx = createContext(null);
export function AuthProvider() { const [user] = useState('riya'); return React.createElement(Ctx.Provider, { value: { user } }, React.createElement(LoginModal)); }
export function useAuth() { return useContext(Ctx); }`,
        '/src/LoginModal.tsx': modal(''),
      },
      steps: [{ '/src/LoginModal.tsx': modal('\n// saved') }, { '/src/LoginModal.tsx': modal('\n// saved again') }],
    };
  })(),
};

// ---------------------------------------------------------------- harness

const depsOf = (src) => [...src.matchAll(/(?:from|^import) '(\/[^']+)'/gm)].map((m) => m[1]);
function reverseDeps(files) {
  const reverse = {};
  for (const id of Object.keys(files)) reverse[id] = [];
  for (const [id, src] of Object.entries(files)) for (const dep of depsOf(src)) reverse[dep].push(id);
  return reverse;
}

/** A fresh react + react-refresh + renderer for each run: React Refresh keeps its families in module state. */
function freshReact() {
  for (const key of Object.keys(require.cache)) {
    if (/node_modules[\\/](react|react-refresh|react-test-renderer|react-is|scheduler)[\\/]/.test(key)) delete require.cache[key];
  }
  const g = globalThis;
  delete g.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  delete g.__RNRUN_HOOK_KEYS__;
  delete g.__RNRUN_HOOK_DEPS__;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.__mounts = 0;
  g.__root = null;
  g.__host = (id) => require(id);
}

/** Run `fn` with the console quiet (React logs every hook-order error; the runtime logs each update). */
async function quietly(fn) {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, saved);
  }
}

/** Mounts the scenario, applies its updates through `apply`, and returns what the screen showed after each. */
async function play(scenario, boot) {
  return quietly(async () => {
    freshReact();
    const files = { ...scenario.files, [ENTRY]: entry(scenario.root || SCREEN) };
    const apply = boot(files);
    const { act } = require('react');
    const shown = [];
    const step = async (fn) => {
      try {
        await act(fn);
        shown.push(JSON.stringify(globalThis.__root.toJSON()).replace(/"/g, ''));
      } catch (err) {
        const site = /at (\w+)/.exec(String(err.stack).split('\n')[1] || '');
        shown.push(`CRASH in ${site ? site[1] : '?'}: ${err.message}`);
      }
    };
    await step(async () => globalThis.__render());
    for (const update of scenario.steps) {
      Object.assign(files, update);
      await step(() => apply(update, files));
    }
    return shown;
  });
}

/** The web preview: browser-metro's HMR runtime and the web refresh output. */
function bootWeb(files) {
  const g = globalThis;
  const listeners = [];
  g.window = g;
  g.addEventListener = (type, fn) => { if (type === 'message') listeners.push(fn); };
  g.parent = { postMessage() {} };
  const compile = (id, src) => reactRefreshTransformer.transform({ filename: id, src }).code;
  const modules = {};
  for (const id of ['react', 'react-test-renderer', 'react-refresh/runtime']) {
    modules[id] = (module) => { module.exports = require(id); };
  }
  for (const [id, src] of Object.entries(files)) modules[id] = new Function('module', 'exports', 'require', compile(id, src));
  new Function('modules', 'reverse', 'entry', `(${HMR_RUNTIME_TEMPLATE})(modules, reverse, entry, true)`)(modules, reverseDeps(files), ENTRY);
  return async (update, all) => {
    const updatedModules = {};
    for (const [id, src] of Object.entries(update)) updatedModules[id] = compile(id, src);
    listeners.forEach((fn) => fn({ data: { type: 'hmr-update', updatedModules, removedModules: [], reverseDepsMap: reverseDeps(all) } }));
  };
}

/** What react-native's setUpReactRefresh installs on the phone. */
function installNativeRefresh() {
  const g = globalThis;
  const runtime = require('react-refresh/runtime');
  runtime.injectIntoGlobalHook(g);
  g.__ReactRefresh = {
    performFullRefresh() {},
    createSignatureFunctionForTransform: runtime.createSignatureFunctionForTransform,
    isLikelyComponentType: runtime.isLikelyComponentType,
    getFamilyByType: runtime.getFamilyByType,
    register: runtime.register,
    performReactRefresh: () => runtime.performReactRefresh(),
  };
  return g.__ReactRefresh;
}

/**
 * The phone, with the REAL metro-runtime (the prelude the package server
 * caches): the native refresh output, emitted as __d() modules and hot-updated
 * with the bodies the /hot channel sends.
 */
function bootNativeMetro(files) {
  installNativeRefresh();
  const prelude = fs.readFileSync(path.join(cacheDir, preludeFile), 'utf8');
  const registry = new ModuleIdRegistry();
  const compile = (id, src) => metroReactRefreshTransformer.transform({ filename: id, src }).code;
  const parts = [];
  for (const id of ['react', 'react-test-renderer']) {
    parts.push(emitMetroModule(`module.exports = globalThis.__host(${JSON.stringify(id)});`, id, registry).text);
  }
  for (const [id, src] of Object.entries(files)) parts.push(emitMetroModule(compile(id, src), id, registry).text);
  new Function(
    `var global = globalThis; global.global = global; var __DEV__ = true; var __METRO_GLOBAL_PREFIX__ = '';\n` +
      `${prelude}\n${parts.join('\n')}\n__r(${registry.idFor(ENTRY)});`,
  )();
  let revision = 0;
  return async (update, all) => {
    const updatedModules = {};
    for (const [id, src] of Object.entries(update)) updatedModules[id] = compile(id, src);
    const body = buildMetroHmrBody({ updatedModules, removedModules: [], reverseDepsMap: reverseDeps(all) }, registry, `rev-${++revision}`);
    // RN's HMRClient evals each module; metro-runtime re-runs it and its
    // dependents up to a refresh boundary, then refreshes 30 ms later.
    for (const entry of [...body.added, ...body.modified]) (0, eval)(entry.module[1]);
    await new Promise((resolve) => setTimeout(resolve, 60));
  };
}

/**
 * The phone, with a stand-in for metro-runtime, for machines without the cached
 * prelude. It does what metro-runtime's hot update does: re-run the changed
 * module, then its dependents up to the first module whose exports are all
 * components, with $RefreshReg$ / $RefreshSig$ set while a module runs.
 */
function bootNativeStandIn(files) {
  const Refresh = installNativeRefresh();
  const g = globalThis;
  const compile = (id, src) => metroReactRefreshTransformer.transform({ filename: id, src }).code;
  const factories = {};
  const cache = {};
  let reverse = reverseDeps(files);
  const requireModule = (id) => {
    if (id === 'react' || id === 'react-test-renderer') return require(id);
    if (cache[id]) return cache[id].exports;
    const module = (cache[id] = { exports: {} });
    const saved = [g.$RefreshReg$, g.$RefreshSig$];
    g.$RefreshReg$ = (type, name) => Refresh.register(type, id + ' ' + name);
    g.$RefreshSig$ = Refresh.createSignatureFunctionForTransform;
    try {
      factories[id](g, requireModule, module, module.exports);
    } finally {
      [g.$RefreshReg$, g.$RefreshSig$] = saved;
    }
    return module.exports;
  };
  const isBoundary = (exports) => {
    const values = Object.keys(exports).filter((k) => k !== '__esModule').map((k) => exports[k]);
    return values.length > 0 && values.every((v) => Refresh.isLikelyComponentType(v));
  };
  const define = (id, src) => { factories[id] = new Function('global', 'require', 'module', 'exports', compile(id, src)); };
  for (const [id, src] of Object.entries(files)) define(id, src);
  requireModule(ENTRY);
  return async (update, all) => {
    reverse = reverseDeps(all);
    for (const [id, src] of Object.entries(update)) {
      define(id, src);
      const rerun = [];
      const walk = (mid) => {
        if (rerun.includes(mid)) return;
        rerun.push(mid);
        if (!isBoundary(cache[mid].exports)) reverse[mid].forEach(walk);
      };
      walk(id);
      for (const mid of rerun) delete cache[mid];
      for (const mid of rerun) requireModule(mid);
    }
    Refresh.performReactRefresh();
  };
}

const targets = [
  ['web', bootWeb],
  ['native (stand-in for metro-runtime)', bootNativeStandIn],
  ['native (real metro-runtime)', preludeFile ? bootNativeMetro : null],
];

// ---------------------------------------------------------------- tests

for (const [target, boot] of targets) {
  const native = target !== 'web';
  const run = (name, fn) =>
    test(`${target}: ${name}`, async (t) => {
      if (!boot) {
        t.skip('no cached prelude (start reactnative-esm and fetch /prelude/<rnVersion> once)');
        return;
      }
      await fn();
    });

  run('a plain hook file that changes its hooks resets the screen', async () => {
    assert.deepEqual(await play(scenarios.plainHookFile, boot), ['m1|null', 'm2|7']);
  });

  run('a hook file that keeps its hooks keeps the state of the screen', async () => {
    assert.deepEqual(await play(scenarios.sameHooks, boot), ['m1|1', 'm1|10', 'm1|10']);
  });

  // On the web a .tsx file accepts its own updates, so the screen keeps the hook
  // it already had until something re-runs the screen. metro-runtime re-runs the
  // screen straight away (a file that exports a hook is not a refresh boundary).
  run('a hook in a .tsx file changes, then the screen is saved', async () => {
    assert.deepEqual(
      await play(scenarios.hookInTsxFile(false), boot),
      native ? ['m1|null', 'm2|7', 'm2|7'] : ['m1|null', 'm1|null', 'm2|7'],
    );
  });

  run('a hook in a .tsx file and the screen change in one update', async () => {
    assert.deepEqual(await play(scenarios.hookInTsxFile(true), boot), ['m1|null', 'm2|7']);
  });

  run('a provider file gives its hook a useCallback, then the screen is saved', async () => {
    const shown = await play(scenarios.providerFile, boot);
    assert.equal(shown.length, 3);
    for (const text of shown) assert.match(text, /^m\d\|riya$/);
  });

  run('a hook behind a barrel file changes, then the barrel is saved', async () => {
    assert.deepEqual(
      await play(scenarios.barrel, boot),
      // Web: a hook file change resets the screen (1.5.32), though the barrel
      // still hands out the old hook until the barrel itself is re-run.
      native ? ['m1|null', 'm2|7', 'm2|7'] : ['m1|null', 'm2|null', 'm3|7'],
    );
  });

  run('a hook called by another hook changes, then the outer hook is saved', async () => {
    assert.deepEqual(
      await play(scenarios.hookInsideHook, boot),
      native ? ['m1|wnull', 'm2|w7', 'm2|W7'] : ['m1|wnull', 'm2|wnull', 'm3|W7'],
    );
  });

  run('a screen in an import cycle with its hook keeps its state when saved', async () => {
    assert.deepEqual(await play(scenarios.importCycle, boot), ['m1|riya', 'm1|riya', 'm1|riya']);
  });

  run('a hook file takes an inner hook from another file, hook names unchanged', async () => {
    assert.deepEqual(await play(scenarios.sameNamesOtherFile, boot), ['m1|null', 'm2|7']);
  });
}

test('a plain hook file gets no refresh registration and does not accept its own updates', () => {
  for (const transformer of [reactRefreshTransformer, metroReactRefreshTransformer]) {
    const { code } = transformer.transform({ filename: HOOK, src: hookFile(NULL_STATE) });
    assert.match(code, /_refreshKey\.add\(useWeather\)/);
    assert.doesNotMatch(code, /\$RefreshReg\$|\$RefreshSig\$|module\.hot/);
  }
  // Nothing to key: left exactly as the base transformer wrote it.
  const plain = reactRefreshTransformer.transform({ filename: '/src/api.ts', src: 'export const base = "/api";' }).code;
  assert.doesNotMatch(plain, /_refreshKey/);
});

test('a module with hooks runs where there is no window (an API route)', () => {
  const { code } = reactRefreshTransformer.transform({ filename: '/src/useThing.ts', src: 'export const useThing = () => 1;' });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', 'window', 'global', code)(module, module.exports, () => ({}), undefined, undefined);
  assert.equal(module.exports.useThing(), 1);
});
