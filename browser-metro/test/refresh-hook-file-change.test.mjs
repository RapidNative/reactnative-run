// Regression tests: a hot update that changes which hooks a custom hook uses
// resets the screens that run it, instead of keeping their old state.
//
// A component's refresh signature lists the hook names in its own file. When
// `useWeather` lives in useWeather.ts and gains a useMemo, the screen's own
// file still says just `useWeather`, so React kept the old state and ran the new
// hooks against it: "Should have a queue. You are likely calling Hooks
// conditionally", seconds after an agent saved a hook file (2026-12-19).
//
// Run: npm test  (builds with tsc, then `node --test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { HMR_RUNTIME_TEMPLATE } from '../dist/hmr-runtime.js';
import { reactRefreshTransformer } from '../dist/index.js';

const compile = (filename, src) => reactRefreshTransformer.transform({ filename, src }).code;

const HOOK = '/src/useWeather.ts';
const SCREEN = '/app/index.tsx';
const screenSrc = `import { useWeather } from '../src/useWeather';
export default function Home() { return useWeather(); }`;
const hookSrc = (body) => `import { useState, useMemo } from 'react';
export function useWeather() { ${body} }`;
const V1 = hookSrc('const [a] = useState(1); return a;');
const MORE_HOOKS = hookSrc('const b = useMemo(() => 2, []); const [a] = useState(1); return a + b;');
const SAME_HOOKS = hookSrc('const [a] = useState(5); return a * 10;');

/** Boot the real runtime with a stand-in for react-refresh that records each signature call. */
function boot(sources) {
  const listeners = [];
  const posted = [];
  const signed = [];
  const ctx = vm.createContext({ console: { ...console, warn() {}, error() {}, log() {} } });
  const win = vm.runInContext('globalThis', ctx);
  win.window = win;
  win.addEventListener = (t, fn) => { if (t === 'message') listeners.push(fn); };
  win.parent = { postMessage: (m) => posted.push(m) };
  win.__refresh = {
    injectIntoGlobalHook() {},
    register() {},
    performReactRefresh() {},
    createSignatureFunctionForTransform: () => (type, key, forceReset) => { signed.push({ name: type.name, reset: !!forceReset }); return type; },
  };
  const modules = { 'react-refresh/runtime': 'module.exports = window.__refresh;', react: 'module.exports = {};' };
  for (const [id, src] of Object.entries(sources)) {
    modules[id] = compile(id, src).replaceAll("'../src/useWeather'", `'${HOOK}'`);
  }
  win.__sources = modules;
  vm.runInContext(
    `var __modules = {}; for (var k in __sources) __modules[k] = new Function('module', 'exports', 'require', __sources[k]);
     (${HMR_RUNTIME_TEMPLATE})(__modules, ${JSON.stringify({ [HOOK]: [SCREEN] })}, ${JSON.stringify(SCREEN)}, true)`,
    ctx,
  );
  const hot = (id, src) => {
    signed.length = 0;
    const code = compile(id, src).replaceAll("'../src/useWeather'", `'${HOOK}'`);
    listeners.forEach((fn) => fn({ data: { type: 'hmr-update', updatedModules: { [id]: code }, removedModules: [] } }));
    return signed.slice();
  };
  return { hot, posted, signed };
}

test('a hook file that changes its hooks resets the screen that uses it', () => {
  const { hot, posted, signed } = boot({ [HOOK]: V1, [SCREEN]: screenSrc });
  assert.deepEqual(signed, [{ name: 'Home', reset: false }], 'the first load never resets');
  assert.deepEqual(hot(HOOK, MORE_HOOKS), [{ name: 'Home', reset: true }]);
  assert.deepEqual(posted.filter((m) => m.type === 'hmr-full-reload'), [], 'applied hot, no reload needed');
});

test('a hook file that keeps its hooks keeps the state of the screen', () => {
  const { hot } = boot({ [HOOK]: V1, [SCREEN]: screenSrc });
  assert.deepEqual(hot(HOOK, SAME_HOOKS), [{ name: 'Home', reset: false }]);
});

test('the reset lasts for one update: the next edit keeps state again', () => {
  const { hot } = boot({ [HOOK]: V1, [SCREEN]: screenSrc });
  hot(HOOK, MORE_HOOKS);
  assert.deepEqual(hot(HOOK, MORE_HOOKS.replace('a + b', 'a - b')), [{ name: 'Home', reset: false }]);
  assert.deepEqual(hot(SCREEN, screenSrc + '\n// touched'), [{ name: 'Home', reset: false }]);
});
