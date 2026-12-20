import { buildBundlePreamble } from "./utils.js";

/**
 * HMR-capable bundle runtime template.
 *
 * Called at emit time as an IIFE with:
 *   modules       - the module map object
 *   reverseDeps   - JSON reverse dependency map
 *   entryId       - entry file path string
 *   reactRefreshEnabled - boolean
 */
export const HMR_RUNTIME_TEMPLATE = `(function(modules, reverseDeps, entryId, reactRefreshEnabled) {
  var cache = {};
  var hotState = {};

  function initHot(id) {
    if (hotState[id]) return hotState[id];
    var state = {
      acceptCallbacks: [],
      disposeCallbacks: [],
      data: {},
      declined: false,
      accepted: false
    };
    hotState[id] = state;
    return state;
  }

  function createHotAPI(id) {
    var state = initHot(id);
    return {
      accept: function(cb) {
        state.accepted = true;
        if (cb) state.acceptCallbacks.push(cb);
      },
      dispose: function(cb) {
        if (cb) state.disposeCallbacks.push(cb);
      },
      decline: function() {
        state.declined = true;
      },
      get data() {
        return state.data;
      }
    };
  }

  function require(id) {
    var module = cache[id];
    if (module) {
      // Metro-compatible: a module that threw during evaluation re-throws its
      // original error on every subsequent require, instead of silently
      // returning a half-built {} (which masks the root cause behind downstream
      // errors like "No QueryClient set").
      if (module.hasError) throw module.error;
      return module.exports;
    }
    if (!modules[id]) throw new Error('Module not found: ' + id);
    module = cache[id] = { exports: {}, hot: createHotAPI(id) };
    try {
      modules[id].call(module.exports, module, module.exports, require);
    } catch (err) {
      module.hasError = true;
      module.error = err;
      throw err;
    }
    return module.exports;
  }

  // Walk reverse deps to find nearest module.hot.accept() boundary.
  // \`path\` collects every module passed on the way (changed module up to, not
  // including, the boundaries); see applyUpdate for when they are re-executed.
  function findAcceptBoundary(changedId, path) {
    var visited = {};
    var queue = [changedId];
    var boundaries = [];

    while (queue.length > 0) {
      var current = queue.shift();
      if (visited[current]) continue;
      visited[current] = true;

      var state = hotState[current];
      if (state && state.declined) {
        return null;
      }
      if (state && state.accepted) {
        boundaries.push(current);
        continue;
      }
      if (path && current !== changedId) path.push(current);
      // Walk upward through reverse deps
      var parents = reverseDeps[current];
      if (!parents || parents.length === 0) {
        return null;
      }
      for (var i = 0; i < parents.length; i++) {
        queue.push(parents[i]);
      }
    }

    return boundaries.length > 0 ? boundaries : null;
  }

  // The hook names a module's code mentions, in order. Source map comments are
  // left out: their base64 could contain anything.
  function hookSequence(code) {
    return (String(code).replace(/\\/\\/# source.*/g, '').match(/\\buse[A-Z][a-zA-Z0-9]*/g) || []).join(' ');
  }

  function applyUpdate(updatedModules, removedModules, newReverseDeps) {
    // Merge updated reverse deps so boundary walk sees new modules
    if (newReverseDeps) {
      for (var key in newReverseDeps) {
        reverseDeps[key] = newReverseDeps[key];
      }
    }

    // Phase 1: Check boundaries FIRST, before any state mutation.
    // The dispose phase used to reset accepted=false here, which wiped
    // out the accept registrations before the boundary walk could see them.
    var needsReload = false;
    var modulesToReExecute = new Set();
    // A component's refresh signature only lists the hooks in its own file. When
    // a custom hook in a plain module (useWeather.ts) changes which hooks it
    // uses, that signature stays the same, so React kept the old state and ran
    // the new hooks against it ("Should have a queue. You are likely calling
    // Hooks conditionally"). Such an update resets the components it re-executes.
    var hooksChanged = false;

    for (var uid in updatedModules) {
      var between = [];
      var boundaries = findAcceptBoundary(uid, between);
      if (!boundaries) {
        needsReload = true;
        break;
      }
      for (var b = 0; b < boundaries.length; b++) {
        modulesToReExecute.add(boundaries[b]);
      }
      // A module that accepts its own updates carries its own signature.
      if (modules[uid] && boundaries.indexOf(uid) === -1 && hookSequence(modules[uid]) !== hookSequence(updatedModules[uid])) {
        hooksChanged = true;
      }
      // The modules in between are re-executed only when one of them (or the
      // changed module) is in an error state. Then they hold a cached error,
      // not working state: expo-router's route context sits between a route
      // and the accepting entry and keeps a route's evaluation error, so a
      // route fixed by a hot update kept re-throwing the old error until a full
      // reload (GO VRRUUM, 2026-12-10). Otherwise they are left alone, as
      // before: re-running a healthy module in between (a plain .ts file that
      // creates a context or a store) would make a second instance that the
      // screens not re-executed don't share.
      var errored = !!(cache[uid] && cache[uid].hasError);
      for (var p = 0; p < between.length && !errored; p++) {
        if (cache[between[p]] && cache[between[p]].hasError) errored = true;
      }
      if (errored) {
        for (var q = 0; q < between.length; q++) {
          modulesToReExecute.add(between[q]);
        }
      }
      modulesToReExecute.add(uid);
    }

    if (needsReload) {
      console.warn('[HMR] No accept boundary found, requesting full reload');
      window.parent.postMessage({ type: 'hmr-full-reload' }, '*');
      return;
    }

    // Phase 2: Run dispose callbacks and reset state for modules about to be re-executed
    modulesToReExecute.forEach(function(id) {
      var state = hotState[id];
      if (state) {
        var newData = {};
        for (var i = 0; i < state.disposeCallbacks.length; i++) {
          state.disposeCallbacks[i](newData);
        }
        state.data = newData;
        state.disposeCallbacks = [];
        state.acceptCallbacks = [];
        state.accepted = false;
      }
    });

    // Phase 3: Update module factories
    for (var mid in updatedModules) {
      modules[mid] = new Function('module', 'exports', 'require', updatedModules[mid]);
    }

    // Phase 4: Remove deleted modules
    for (var r = 0; r < removedModules.length; r++) {
      var rmId = removedModules[r];
      delete modules[rmId];
      delete cache[rmId];
      delete hotState[rmId];
    }

    // Phase 5: Re-execute modules. Clear ALL caches first so that nested
    // require() calls during re-execution pick up the new factories rather
    // than stale cached exports (e.g. entry requiring a dependency that
    // hasn't been re-executed yet in this loop).
    modulesToReExecute.forEach(function(execId) {
      delete cache[execId];
    });
    window.__HMR_RESET_STATE__ = hooksChanged; // read by the React Refresh postamble
    modulesToReExecute.forEach(function(execId) {
      try {
        require(execId);
      } catch(err) {
        console.error('[HMR] Error re-executing module ' + execId + ':', err);
        window.parent.postMessage({ type: 'hmr-full-reload' }, '*');
      }
    });

    window.__HMR_RESET_STATE__ = false;

    // Phase 6: React Refresh -- tell React to re-render with new component definitions
    if (reactRefreshEnabled && window.__REACT_REFRESH_RUNTIME__) {
      try {
        window.__REACT_REFRESH_RUNTIME__.performReactRefresh();
      } catch(err) {
        console.error('[HMR] React Refresh error:', err);
      }
    }

    console.log('[HMR] Updated ' + Object.keys(updatedModules).length + ' module(s)');
  }

  // Expose HMR API globally
  window.__BUNDLER_HMR__ = {
    applyUpdate: applyUpdate,
    require: require,
    modules: modules,
    cache: cache,
    hotState: hotState
  };

  // Listen for HMR updates from parent window
  window.addEventListener('message', function(e) {
    var data = e.data;
    if (data && data.type === 'hmr-update') {
      applyUpdate(data.updatedModules || {}, data.removedModules || [], data.reverseDepsMap);
    }
  });

  // Initialize React Refresh runtime BEFORE executing the entry module,
  // so $RefreshReg$ and $RefreshSig$ are available when component modules load.
  if (reactRefreshEnabled) {
    try {
      var RefreshRuntime = require('react-refresh/runtime');
      RefreshRuntime.injectIntoGlobalHook(window);
      window.__REACT_REFRESH_RUNTIME__ = RefreshRuntime;
      window.$RefreshReg$ = function() {};
      window.$RefreshSig$ = function() { return function(type) { return type; }; };
    } catch(e) {
      console.warn('[HMR] React Refresh runtime not available:', e.message || e);
    }
  }

  // Execute entry module
  require(entryId);
})`;

/**
 * Emit an HMR-capable bundle string.
 */
export function emitHmrBundle(
  moduleMap: Record<string, string>,
  entryFile: string,
  reverseDepsMap: Record<string, string[]>,
  reactRefresh: boolean,
  env?: Record<string, string>,
  routerShim?: boolean,
): string {
  const moduleEntries = Object.keys(moduleMap)
    .map((id) => {
      return (
        JSON.stringify(id) +
        ": function(module, exports, require) {\n" +
        moduleMap[id] +
        "\n}"
      );
    })
    .join(",\n\n");

  return (
    buildBundlePreamble(env, routerShim) +
    HMR_RUNTIME_TEMPLATE +
    "({\n" +
    moduleEntries +
    "\n}, " +
    JSON.stringify(reverseDepsMap) +
    ", " +
    JSON.stringify(entryFile) +
    ", " +
    String(reactRefresh) +
    ");\n"
  );
}
