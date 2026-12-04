import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { scanProject } from "../project/scan.js";
import { watchProject } from "../project/watch.js";
import { loadProjectConfig } from "../project/config.js";
import { BundlerSession } from "../bundler/session.js";
import { DomComponentSessions } from "../bundler/dom-sessions.js";
import type { FileMap } from "browser-metro";
import { VirtualFS, NATIVE_DEPS_VERSION } from "browser-metro";
import { detectNativewind } from "../project/nativewind.js";
import { resolveWorkletsPlugin } from "../bundler/worklets.js";
import { startServer, getLanIp, type ServerContext } from "../server/server.js";
import { createLogger } from "../ui/logger.js";
import { printStartupBanner, attachInteractiveKeys } from "../ui/interactive.js";
import { createCachedFetch } from "../project/pkg-cache.js";
import { warnIfEphemeralCache, bundleCacheDir, BUNDLE_CACHE_ENV } from "../bundler/bundle-cache.js";
import { toolVersions } from "../project/tool-versions.js";
import { seenPlatforms, rememberPlatform, prewarmPlan } from "../project/platform-history.js";

export interface StartOptions {
  dir: string;
  port: number;
  packageServer: string;
  localPackages: boolean;
  host: string;
  quiet: boolean;
  /**
   * Comma-separated platforms to build at startup instead of lazily on the
   * first device request ("ios", "android", "ios,android").
   *
   * Lazy is right for local development: a web-only session shouldn't pay for
   * a native build. It is wrong for a hosted preview container, where the
   * container starts, idles, and only then does someone scan the QR -- they
   * wait out the whole cold build, and a device that times out looks broken
   * (retry-until-it-works). Pre-warming moves that build into the idle time.
   */
  prewarm?: string;
  /**
   * Serve an ANONYMOUS Expo manifest -- omit `expoGo.developer.tool` so Expo Go
   * on a physical iOS device does NOT treat it as a dev server, which skips the
   * SDK 57 sign-in gate (Expo Go blocks dev-server URLs unless you're signed in
   * to a matching Expo account). The cost is that Expo Go no longer treats it as
   * a dev client: Fast Refresh / bundle reload are given up. Localhost/LAN never
   * hit the gate, so this is off by default; a hosted preview (orchd) turns it
   * on. See docs on the Expo Go SDK 57 login requirement.
   */
  expoGoAnonymous?: boolean;
}

// A later pre-warm platform starts once no request has been in flight for this
// long (the phone runs the bundle it just got, then asks for its assets), or
// after the cap, so a busy server still gets every platform warmed.
const PREWARM_QUIET_MS = 3_000;
const PREWARM_MAX_WAIT_MS = 60_000;

export const DEFAULT_PACKAGE_SERVER = "https://esm.reactnative.run";
export const LOCAL_PACKAGE_SERVER = "http://localhost:5200";

export async function startCommand(options: StartOptions): Promise<void> {
  const log = createLogger(options.quiet);
  const tools = toolVersions();
  if (tools.includes("unknown")) {
    log.warn(`[cache] could not resolve tool versions (${tools}); the bundle cache will not invalidate on rnrun/browser-metro upgrades`);
  }
  const rootDir = path.resolve(options.dir);
  const packageServerUrl = options.localPackages ? LOCAL_PACKAGE_SERVER : options.packageServer;

  let packageServerChild: ChildProcess | null = null;
  if (options.localPackages) {
    packageServerChild = await spawnLocalPackageServer(rootDir, log.info);
  }

  const cachedFetch = createCachedFetch();
  const config = await loadProjectConfig(rootDir, log.warn);
  const title = config.app.name || path.basename(rootDir);

  log.info(`Scanning ${rootDir} ...`);
  const scanStart = performance.now();
  const { files, skippedLarge, assetMeta } = scanProject(rootDir);
  for (const p of skippedLarge) log.warn(`Skipped large file (>2MB): ${p}`);
  log.info(`Scanned ${Object.keys(files).length} files in ${Math.round(performance.now() - scanStart)}ms`);

  // Under gVisor/read-only rootfs the default cache is on the ephemeral
  // writable layer and never survives a wake -- warn so it can be redirected.
  warnIfEphemeralCache(bundleCacheDir(), BUNDLE_CACHE_ENV, log.warn);

  const webNw = detectNativewind(new VirtualFS(files));
  if (webNw.reason) log.warn(`[nativewind] ${webNw.reason}`);
  let session = new BundlerSession(files, {
    packageServerUrl,
    env: config.env,
    platform: "web",
    assetPublicPath: "/__bm_assets",
    fetch: cachedFetch,
    nativewind: webNw.enabled,
    warn: log.warn,
    toolVersions: tools,
    assetMeta,
  });

  // Expo DOM components ("use dom"): one web session each, built when a
  // WebView in the app first opens its page (server/routes/dom.ts).
  const domComponents = new DomComponentSessions(
    files,
    (domEntry: string, domFiles: FileMap) =>
      new BundlerSession(domFiles, {
        packageServerUrl,
        env: config.env,
        platform: "web",
        assetPublicPath: "/__bm_assets",
        fetch: cachedFetch,
        nativewind: detectNativewind(new VirtualFS(domFiles)).enabled,
        warn: log.warn,
        toolVersions: tools,
        assetMeta,
        domEntry,
      }),
    log.info
  );

  // Native sessions (ios/android) are created lazily on the first bundle
  // request for that platform -- an Expo Go scan shouldn't cost anything until
  // a device actually asks for a bundle.
  const nativeSessions = new Map<string, Promise<BundlerSession>>();
  // The session each platform is CURRENTLY served from (set as soon as it is
  // created, before its build finishes, so a device that reconnects during
  // the build already compares against the right epoch and its bundle request
  // coalesces onto that build) -- what the ws hub reads through
  // ctx.peekPlatformSession. Plus each session's hub subscription, so a
  // re-init can drop it instead of leaving a dead session listening.
  const readyNative = new Map<string, BundlerSession>();
  const nativeUnsubs = new Map<string, () => void>();
  const makeNativeSession = async (platform: "ios" | "android"): Promise<BundlerSession> => {
    log.info(`Building first ${platform} bundle (Metro format) ...`);
    const rescan = scanProject(rootDir);
    const probeVfs = new VirtualFS(rescan.files);
    const nw = detectNativewind(probeVfs);
    if (nw.reason) log.warn(`[nativewind] ${nw.reason}`);
    if (nw.enabled) log.info(`[${platform}] nativewind detected -- className support enabled`);
    let projectDeps: Record<string, string> = {};
    try {
      projectDeps = JSON.parse(probeVfs.read("/package.json") || "{}").dependencies || {};
    } catch {
      /* no deps */
    }
    const workletsPluginPath = resolveWorkletsPlugin(rootDir, projectDeps, log.warn);
    if (workletsPluginPath) {
      log.info(`[${platform}] reanimated detected -- worklets plugin enabled`);
    } else if ("react-native-reanimated" in projectDeps) {
      // Building without the plugin produces a bundle that looks fine and then
      // fails on device ("Failed to create a worklet") the moment an animation
      // runs. A production fleet shipped exactly that for 15 minutes because
      // this was only a warning -- so refuse to build instead.
      log.error(
        `[${platform}] react-native-reanimated is declared but its babel plugin could not be resolved. ` +
          `Refusing to build a bundle whose worklets would fail at runtime.\n` +
          `  Fix any of: run npm install in the project; set RNRUN_WORKLETS_PLUGIN to a plugin path; ` +
          `set RNRUN_TOOLS_DIR to a writable directory; or check network access to the npm registry.`
      );
      throw new Error(`[${platform}] worklets plugin unavailable while react-native-reanimated is declared`);
    }
    const native = new BundlerSession(rescan.files, {
      packageServerUrl,
      env: config.env,
      platform,
      assetPublicPath: "/__bm_assets",
      metroPrelude: await fetchMetroPrelude(packageServerUrl, config, log.warn, cachedFetch),
      assetMeta: rescan.assetMeta,
      fetch: cachedFetch,
      nativewind: nw.enabled,
      warn: log.warn,
      workletsPluginPath,
      toolVersions: tools,
    });
    native.onEvent((e) => {
      if (e.type === "build-error") log.error(`[${platform}] build error:\n${e.message}`);
      else if (e.type === "hmr") log.info(`[${platform}] Fast Refresh: ${Object.keys(e.update.updatedModules).length} module(s)`);
    });
    // Metro /hot protocol (Fast Refresh) + /message reload fan-out.
    readyNative.set(platform, native);
    nativeUnsubs.get(platform)?.();
    nativeUnsubs.set(platform, dev.hub.attachNativeSession(native));
    const t = performance.now();
    const ok = await native.build();
    if (ok) {
      log.info(`[${platform}] bundled in ${Math.round(performance.now() - t)}ms (${(native.getBundle().length / 1024).toFixed(0)} KB)`);
    } else {
      log.error(`[${platform}] build failed:\n${native.buildError}`);
    }
    return native;
  };

  // A native session that cannot be built (e.g. reanimated present but its
  // babel plugin unresolvable) must not take the server down -- web clients are
  // unaffected and the device should get a redbox it can act on. Record the
  // reason and let the route report it.
  const nativeSessionErrors = new Map<string, string>();

  const platformSession = async (platform: string): Promise<BundlerSession | null> => {
    if (platform !== "ios" && platform !== "android") return null;
    if (!nativeSessions.has(platform)) {
      nativeSessions.set(
        platform,
        makeNativeSession(platform).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          nativeSessionErrors.set(platform, msg);
          // Drop the rejected promise so a retry after a fix can succeed
          // without restarting the server.
          nativeSessions.delete(platform);
          readyNative.delete(platform);
          throw err;
        })
      );
    }
    try {
      return await nativeSessions.get(platform)!;
    } catch {
      return null;
    }
  };
  // Platforms a device has asked for, for `--prewarm <platform>:seen`. Only
  // requests count; the pre-warm itself goes through platformSession.
  const platformsSeen = seenPlatforms(rootDir);

  const ctx: ServerContext = {
    session,
    nativeGeneration: randomUUID().slice(0, 8),
    config,
    rootDir,
    title,
    port: options.port,
    expoGoAnonymous: options.expoGoAnonymous ?? false,
    log: log.info,
    getPlatformSession: (platform: string) => {
      if (platform === "ios" || platform === "android") rememberPlatform(rootDir, platformsSeen, platform);
      return platformSession(platform);
    },
    getPlatformError: (platform: string) => nativeSessionErrors.get(platform) ?? null,
    peekPlatformSession: (platform: string) => readyNative.get(platform) ?? null,
    domComponents,
  };

  // Bind the server BEFORE the first build: build errors are served/pushed
  // and the watcher self-heals, instead of the process dying pre-listen.
  const dev = await startServer(ctx, options.host === "localhost" ? "127.0.0.1" : "0.0.0.0");

  const lan = getLanIp();
  const expUrl = `exp://${lan}:${dev.port}`;
  const webUrl = `http://localhost:${dev.port}`;
  const interactive = Boolean(process.stdin.isTTY) && !options.quiet;
  if (!options.quiet) {
    printStartupBanner({ rootDir, expUrl, webUrl, interactive });
  }

  // --prewarm names the platforms worth building up front. When it names only
  // native ones, DON'T build web here: a container woken by a phone scan would
  // otherwise build a web bundle nobody asked for before starting the iOS one
  // (measured on the orchd fleet as a full web build ahead of every scan).
  // The web routes build on first browser request instead.
  const prewarm = prewarmPlan(options.prewarm, platformsSeen);
  const prewarmList = prewarm.build;
  const skipEagerWeb = prewarm.named.length > 0 && !prewarm.web;

  if (skipEagerWeb) {
    log.info("Deferring the web bundle until a browser asks (--prewarm names native only)");
  } else {
    const buildStart = performance.now();
    const ok = await session.build();
    if (ok) {
      log.info(
        `Bundled in ${Math.round(performance.now() - buildStart)}ms (${(session.getBundle().length / 1024).toFixed(0)} KB)`
      );
    } else {
      log.error(`Build failed:\n${session.buildError}`);
    }
  }

  // Session events → terminal (the HmrHub independently forwards them to clients).
  session.onEvent((e) => {
    if (e.type === "hmr") {
      log.info(`HMR update: ${Object.keys(e.update.updatedModules).length} module(s)`);
    } else if (e.type === "reload") {
      log.info(`Full reload${e.reason ? ` (${e.reason})` : ""}`);
    } else {
      log.error(`Build error:\n${e.message}`);
    }
  });

  // Pre-warm requested native platforms so a device that scans later gets a
  // cached bundle instead of waiting out a cold build. Fire-and-forget: build
  // errors are already logged by the session and a failed pre-warm must not
  // stop the server (the device request will retry the build).
  if (prewarm.skipped.length > 0) {
    log.info(`Not pre-warming ${prewarm.skipped.join(", ")}: no device has asked for it yet`);
  }
  if (prewarmList.length > 0) {
    log.info(`Pre-warming ${prewarmList.join(", ")} bundle(s) ...`);
    // One after another, in the order given: the builds share one JS thread,
    // so running them together only delays the first. A device that asks for
    // a later platform meanwhile still starts its build on demand.
    void (async () => {
      for (const [i, platform] of prewarmList.entries()) {
        // A later platform waits for the server to go quiet: a build fed from
        // the package cache holds the JS thread for seconds at a stretch, and
        // the device that just scanned is still downloading the first bundle
        // and then its assets. On the test pad the iOS bundle, ready at ~15s,
        // reached the phone at ~28s, after the Android pre-warm build.
        if (i > 0) await ctx.whenIdle?.(PREWARM_QUIET_MS, PREWARM_MAX_WAIT_MS);
        // platformSession already swallows the rejection and records it; the
        // catch here is belt-and-braces against an unhandled rejection killing
        // the process.
        await platformSession(platform).catch(() => {});
      }
    })();
  }

  const watcher = watchProject({
    rootDir,
    vfsHas: (p) => session.getVfs().exists(p),
    onFlush: async ({ changes, needsReinit, assetChanges }) => {
      if (needsReinit) {
        log.info("Config file changed -- restarting bundler session");
        await reinit();
        return;
      }
      if (assetChanges.length > 0) {
        // Assets stream from disk per request; new assets need VFS entries so
        // requires resolve, then clients reload to pick up fresh bytes.
        let structural = false;
        for (const p of assetChanges) {
          if (!session.getVfs().exists(p)) {
            session.getVfs().write(p, "");
            structural = true;
          }
        }
        // A NEW asset re-initializes even when code changed in the same batch: the
        // native sessions keep their own file list and image sizes (assetMeta), so
        // an incremental build left the screen that requires it failing on the phone
        // with "The asset file is missing from the project". The rescan reads the
        // batch's code changes from disk too.
        if (structural) {
          await reinit();
          return;
        }
        if (changes.length === 0) {
          dev.hub.reloadAll();
          return;
        }
      }
      if (changes.length > 0) {
        // Not awaited here: DOM pages wait for it themselves, and the app's
        // own Fast Refresh shouldn't queue behind a DOM component's rebuild.
        const domDone = domComponents.applyChanges(changes);
        const t = performance.now();
        await session.applyChanges(changes);
        if (!session.buildError) {
          log.info(`Rebuilt in ${Math.round(performance.now() - t)}ms (${changes.map((c) => c.path).join(", ")})`);
        }
        // Keep any live native sessions in sync (their reload events fan out
        // to devices via /message).
        for (const pending of nativeSessions.values()) {
          const native = await pending;
          await native.applyChanges(changes);
        }
        await domDone;
      }
    },
  });

  async function reinit(): Promise<void> {
    const newConfig = await loadProjectConfig(rootDir, log.warn);
    const rescan = scanProject(rootDir);
    const freshNw = detectNativewind(new VirtualFS(rescan.files));
    const fresh = new BundlerSession(rescan.files, {
      packageServerUrl,
      env: newConfig.env,
      platform: "web",
      assetPublicPath: "/__bm_assets",
      fetch: cachedFetch,
      nativewind: freshNw.enabled,
      warn: log.warn,
      toolVersions: tools,
    });
    // Swap the session everywhere, rewire hub + terminal logging. Native
    // sessions are dropped and rebuilt lazily on the next device request.
    // Devices learn from the hub that their bundle's session is gone and
    // reload (on top of the reloadAll below).
    const livePlatforms = [...readyNative.keys()] as Array<"ios" | "android">;
    for (const off of nativeUnsubs.values()) off();
    nativeUnsubs.clear();
    readyNative.clear();
    nativeSessions.clear();
    domComponents.reset(rescan.files);
    ctx.nativeGeneration = randomUUID().slice(0, 8);
    session = fresh;
    ctx.session = fresh;
    ctx.config = newConfig;
    dev.hub.rebind(fresh);
    fresh.onEvent((e) => {
      if (e.type === "build-error") log.error(`Build error:\n${e.message}`);
    });
    await fresh.build();
    // In anonymous mode a device can't fetch a new bundle by reloading, so it
    // never makes the request that would rebuild its platform; rebuild now.
    // When the bundle's inputs didn't change that is a cache hit under the
    // same tag, and the device stays current.
    if (options.expoGoAnonymous) {
      for (const platform of livePlatforms) await platformSession(platform);
    }
    dev.hub.reloadAll();
  }

  // expo-cli-style interactive keys (a/i/w/r/m/o/?/q).
  if (interactive) {
    attachInteractiveKeys({
      rootDir,
      port: dev.port,
      expUrl,
      webUrl,
      hub: dev.hub,
      log,
      shutdown: () => void shutdown(),
    });
  }

  let shuttingDown = false;
  const shutdown = async () => {
    // Second Ctrl+C (or anything wedging the graceful path) exits immediately.
    if (shuttingDown) process.exit(0);
    shuttingDown = true;
    log.info("Shutting down ...");
    const hardExit = setTimeout(() => process.exit(0), 2000);
    hardExit.unref();
    await watcher.close();
    await dev.close();
    if (packageServerChild) packageServerChild.kill("SIGTERM");
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

/**
 * Fetch the metro-runtime require.js prelude for the project's react-native
 * version. Enables per-module __d output (and with it, native HMR). Absent
 * or failing, the session falls back to the single-__d wrapper -- boots fine,
 * edits are full reloads.
 */
let metroPreludeCache: string | undefined;
async function fetchMetroPrelude(
  packageServerUrl: string,
  config: { pkg: Record<string, unknown> },
  warn: (msg: string) => void,
  doFetch: typeof fetch = fetch
): Promise<string | undefined> {
  if (metroPreludeCache !== undefined) return metroPreludeCache || undefined;
  const deps = (config.pkg?.dependencies || {}) as Record<string, string>;
  const rnVersion = deps["react-native"];
  if (!rnVersion) return undefined;
  try {
    const res = await doFetch(
      `${packageServerUrl}/prelude/${encodeURIComponent(rnVersion)}?nv=${NATIVE_DEPS_VERSION}`,
      { signal: AbortSignal.timeout(180_000) }
    );
    if (res.ok) {
      metroPreludeCache = await res.text();
      return metroPreludeCache;
    }
    warn(`metro-runtime prelude unavailable (HTTP ${res.status}); native HMR disabled this session.`);
  } catch (err) {
    warn(`metro-runtime prelude fetch failed (${(err as Error).message}); native HMR disabled this session.`);
  }
  metroPreludeCache = "";
  return undefined;
}

/**
 * --local-packages: spawn reactnative-esm when running inside the monorepo;
 * otherwise instruct the user to point --package-server at a running instance.
 */
async function spawnLocalPackageServer(
  rootDir: string,
  log: (msg: string) => void
): Promise<ChildProcess | null> {
  // Probe: already running?
  try {
    const res = await fetch(`${LOCAL_PACKAGE_SERVER}/bundle-deps/probe`, { signal: AbortSignal.timeout(1000) });
    if (res.status === 404 || res.ok) {
      log(`Package server already running at ${LOCAL_PACKAGE_SERVER}`);
      return null;
    }
  } catch {
    // Not running -- try to spawn from the monorepo layout.
  }

  const { existsSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const path = await import("node:path");
  const here = path.dirname(fileURLToPath(import.meta.url));
  // cli/dist/commands -> repo root
  const repoRoot = path.resolve(here, "../../..");
  const serverDir = path.join(repoRoot, "reactnative-esm");
  if (!existsSync(path.join(serverDir, "package.json"))) {
    throw new Error(
      `--local-packages: no local reactnative-esm found. Start one manually and pass --package-server ${LOCAL_PACKAGE_SERVER}`
    );
  }

  log(`Starting local package server (${serverDir}) ...`);
  const child = spawn("npm", ["start"], { cwd: serverDir, stdio: "ignore", detached: false });

  // Wait for readiness (up to 15s).
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${LOCAL_PACKAGE_SERVER}/bundle-deps/probe`, { signal: AbortSignal.timeout(500) });
      if (res.status === 404 || res.ok) {
        log("Package server ready");
        return child;
      }
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  child.kill("SIGTERM");
  throw new Error("--local-packages: package server did not become ready within 15s");
}
