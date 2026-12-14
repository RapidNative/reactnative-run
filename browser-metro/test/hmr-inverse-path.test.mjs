// Regression tests: when a hot update passes through a module in an error
// state, every module between the changed module and its accept boundary is
// re-executed, not just the two ends. Healthy modules in between are left
// alone, as before.
//
// GO VRRUUM (2026-12-10): the agent removed an import and restored it in one
// turn. A preview that booted the in-between bundle got the fix as a hot
// update; the route module re-evaluated fine, but expo-router's route context
// (__expo_ctx.js, between the route and the accepting entry) was not re-run,
// so it kept re-throwing the old "BoltIcon is not defined" on every render.
// The editor showed it and auto-fixed working code.
//
// Run: npm test  (builds with tsc, then `node --test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { HMR_RUNTIME_TEMPLATE } from '../dist/hmr-runtime.js';

/** `modules`: id -> module body source. Boot the real runtime in its own realm (global object = window), as a preview iframe does. */
function boot(modules, reverseDeps, entryId) {
  const listeners = [];
  const posted = [];
  const ctx = vm.createContext({ console: { ...console, warn() {}, error() {}, log() {} } });
  const win = vm.runInContext('globalThis', ctx);
  win.window = win;
  win.addEventListener = (t, fn) => { if (t === 'message') listeners.push(fn); };
  win.parent = { postMessage: (m) => posted.push(m) };
  // Module factories are made inside the realm, so their `window` is this document's.
  win.__sources = modules;
  win.__reverseDeps = reverseDeps;
  vm.runInContext(
    `var __modules = {}; for (var k in __sources) __modules[k] = new Function('module', 'exports', 'require', __sources[k]);
     (${HMR_RUNTIME_TEMPLATE})(__modules, __reverseDeps, ${JSON.stringify(entryId)}, false)`,
    ctx,
  );
  const hot = (updatedModules, newReverseDeps) =>
    listeners.forEach((fn) => fn({ data: { type: 'hmr-update', updatedModules, removedModules: [], reverseDepsMap: newReverseDeps } }));
  return { win, hot, posted };
}

// lifo's route context, as buildExpoRouteContext emits it for two routes.
const CTX = `var modules = {};
var moduleErrors = {};
function ctx(id) { if (id in moduleErrors) throw moduleErrors[id]; return modules[id]; }
ctx.keys = function() { return Object.keys(modules).concat(Object.keys(moduleErrors)); };
module.exports = ctx;
  try { modules["./index.tsx"] = require("/app/index.tsx"); } catch(e) { moduleErrors["./index.tsx"] = e; }
  try { modules["./other.tsx"] = require("/app/other.tsx"); } catch(e) { moduleErrors["./other.tsx"] = e; }`;
// The entry accepts (React Refresh marks it); App reads a route through the context on every render.
const ENTRY = `window.__render = function (key) { return require("/__expo_ctx.js")(key).default(); };
module.hot.accept();`;
// Route bodies end with accept(), as the React Refresh postamble does; a throw never reaches it.
const route = (body) => `${body}\nmodule.hot.accept();`;
const DEPS = { '/app/index.tsx': ['/__expo_ctx.js'], '/app/other.tsx': ['/__expo_ctx.js'], '/__expo_ctx.js': ['/index.tsx'] };
const fn = (src) => src;
const tryRender = (win, key) => { try { return win.__render(key); } catch (e) { return e; } };

test('a route fixed by a hot update renders: the route context in between is re-executed', () => {
  const { win, hot, posted } = boot({
    '/index.tsx': fn(ENTRY),
    '/__expo_ctx.js': fn(CTX),
    '/app/index.tsx': fn(route(`var top = BoltIcon; exports.default = function () { return 'v2'; };`)), // import removed
    '/app/other.tsx': fn(route(`exports.default = function () { return 'other'; };`)),
  }, DEPS, '/index.tsx');
  const before = tryRender(win, './index.tsx');
  assert.match(String(before && before.message), /BoltIcon is not defined/);

  hot({ '/app/index.tsx': route(`var BoltIcon = 'bolt'; exports.default = function () { return 'v3 ' + BoltIcon; };`) });

  assert.equal(tryRender(win, './index.tsx'), 'v3 bolt', 'the old cached error must not be re-thrown');
  assert.equal(tryRender(win, './other.tsx'), 'other');
  assert.deepEqual(posted.filter((m) => m.type === 'hmr-full-reload'), [], 'applied hot, no reload needed');
});

test('a route that is still broken keeps its error when another broken route is fixed', () => {
  const { win, hot } = boot({
    '/index.tsx': fn(ENTRY),
    '/__expo_ctx.js': fn(CTX),
    '/app/index.tsx': fn(route(`throw new Error('really broken');`)),
    '/app/other.tsx': fn(route(`var x = Missing; exports.default = function () { return 'other v1'; };`)),
  }, DEPS, '/index.tsx');
  assert.match(String(tryRender(win, './other.tsx').message), /Missing is not defined/);

  hot({ '/app/other.tsx': route(`exports.default = function () { return 'other v2'; };`) });

  assert.equal(tryRender(win, './other.tsx'), 'other v2');
  assert.match(String(tryRender(win, './index.tsx').message), /really broken/, 'a real error is not hidden');
});

test('a healthy module in between is not re-executed (no second context or store instance)', () => {
  // screen (accepts) -> store.ts (no accept, makes an instance) -> api.ts (changed)
  const { win, hot } = boot({
    '/index.tsx': fn(`window.__render = function () { return require('/screen.tsx').default(); }; module.hot.accept();`),
    '/screen.tsx': fn(route(`var store = require('/store.ts'); exports.default = function () { return store.instance; };`)),
    '/store.ts': fn(`require('/api.ts'); window.__instances = (window.__instances || 0) + 1; exports.instance = window.__instances;`),
    '/api.ts': fn(`exports.label = 'old';`),
  }, { '/api.ts': ['/store.ts'], '/store.ts': ['/screen.tsx'], '/screen.tsx': ['/index.tsx'] }, '/index.tsx');
  assert.equal(win.__render(), 1);

  hot({ '/api.ts': `exports.label = 'new';` });

  assert.equal(win.__instances, 1, 'store.ts must not run again');
  assert.equal(win.__render(), 1);
});
