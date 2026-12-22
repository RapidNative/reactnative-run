import { VirtualFS } from "./fs.js";
import { Resolver } from "./resolver.js";
import { DependencyGraph } from "./dependency-graph.js";
import { ModuleCache } from "./module-cache.js";
import { emitHmrBundle, HMR_RUNTIME_TEMPLATE } from "./hmr-runtime.js";
import { emitMetroWrappedBundle, emitMetroModulesBundle, BundleLineIndexEntry } from "./metro-emit.js";
import { ModuleIdRegistry } from "./module-ids.js";
import type { RawSourceMap } from "./source-map.js";
import {
  buildCombinedSourceMap,
  countNewlines,
  inlineSourceMap,
  shiftSourceMapOrigLines,
} from "./source-map.js";
import { findRequires, rewriteRequires, lowerDynamicImports, hashString, buildBundlePreamble, parseExternalsFromBody, hashDeps, readDepBundle, incompleteBodyReason, INCOMPLETE_RESPONSE_HEADER, IncompletePackageError, collectUsedSubpaths, rnCoreVersionFor, reactDomVersionFor, expoSdkVersionFor, INITIALIZE_CORE_SUBPATH, NATIVE_POLYFILL_SUBPATHS, nativePostCoreSubpaths, NATIVE_DEPS_VERSION, jsonModule } from "./utils.js";
import { formatTransformError } from "./transform-error.js";
import type {
  BundlerConfig,
  BundlerPlugin,
  ModuleMap,
  FileChange,
  HmrUpdate,
  IncrementalBuildResult,
} from "./types.js";

/** Combined re-prefetches one build may nest: each adds newly found internals, so 1 is the norm. */
const MAX_NATIVE_EXPANSIONS = 3;

export class IncrementalBundler {
  private fs: VirtualFS;
  private resolver: Resolver;
  private config: BundlerConfig;
  private plugins: BundlerPlugin[];
  readonly graph: DependencyGraph = new DependencyGraph();
  readonly cache: ModuleCache = new ModuleCache();
  private moduleMap: ModuleMap = {};
  private sourceMapMap: Record<string, RawSourceMap> = {};
  private entryFile: string | null = null;
  private packageVersions: Record<string, string> = {};
  private transitiveDepsVersions: Record<string, string> = {};
  private prefetchedPackages: Record<string, string> = {};
  /** The prefetched bundle's `@dep-manifest`: its batch entries plus the
   *  subpaths it combine-built with their base. */
  private prefetchedManifest: Record<string, string> = {};
  /** findRequires results per npm module, reused while its code is unchanged:
   *  findTransitiveNpmDeps rescans the whole module map on every round. */
  private npmRequiresMemo = new Map<string, { code: string; requires: string[] }>();
  /** Native: direct-dep internal subpaths folded into the combined prefetch
   *  on the second build pass (see the "NATIVE second pass" block in build). */
  private extraNativeSubpaths: string[] = [];
  /** How many combined re-prefetches the current build() has nested (see the NATIVE second pass). */
  private nativeExpansionDepth = 0;
  /** Stable numeric ids for metro-format output (per bundler session). */
  readonly moduleIds = new ModuleIdRegistry();
  /** Bundle-line → module ranges from the last metro emit (for /symbolicate). */
  nativeLineIndex: BundleLineIndexEntry[] = [];

  constructor(fs: VirtualFS, config: BundlerConfig) {
    this.fs = fs;
    this.config = config;
    const paths = IncrementalBundler.readTsconfigPaths(fs);
    this.resolver = new Resolver(fs, { ...config.resolver, ...(paths && { paths }) });
    this.plugins = config.plugins ?? [];
  }

  /** Read tsconfig.json "compilerOptions.paths" from the VirtualFS */
  private static readTsconfigPaths(fs: VirtualFS): Record<string, string[]> | null {
    const raw = fs.read("/tsconfig.json");
    if (!raw) return null;
    try {
      const tsconfig = JSON.parse(raw);
      const paths = tsconfig?.compilerOptions?.paths;
      return paths && typeof paths === "object" ? paths : null;
    } catch {
      return null;
    }
  }

  /** Run the full pre-transform -> Sucrase -> post-transform pipeline */
  private runTransform(
    filename: string,
    src: string,
  ): { code: string; sourceMap?: RawSourceMap } {
    const originalSrc = src;
    const originalLines = countNewlines(src);

    // Pre-transform hooks
    for (const plugin of this.plugins) {
      if (plugin.transformSource) {
        const result = plugin.transformSource({ src, filename });
        if (result) src = result.src;
      }
    }

    const preTransformAddedLines = countNewlines(src) - originalLines;

    // Core transform (Sucrase)
    let transformResult: { code: string; sourceMap?: RawSourceMap };
    try {
      transformResult = this.config.transformer.transform({ src, filename });
    } catch (err: unknown) {
      throw formatTransformError(err, filename, originalSrc, src, (s) =>
        this.config.transformer.transform({ src: s, filename }),
      );
    }
    let code = transformResult.code;
    let sourceMap = transformResult.sourceMap;

    // Post-transform hooks -- track line additions for source map offset
    const linesBeforePost = countNewlines(code);
    for (const plugin of this.plugins) {
      if (plugin.transformOutput) {
        const result = plugin.transformOutput({ code, filename });
        if (result) code = result.code;
      }
    }

    // Adjust source map for plugin modifications
    if (sourceMap) {
      // Post-transform: shift generated lines for prepended output lines
      const postAddedLines = countNewlines(code) - linesBeforePost;
      if (postAddedLines > 0) {
        sourceMap = {
          ...sourceMap,
          mappings: ";".repeat(postAddedLines) + sourceMap.mappings,
        };
      }
      // Pre-transform: shift origLine back so mappings point to original source
      if (preTransformAddedLines > 0) {
        sourceMap = shiftSourceMapOrigLines(sourceMap, -preTransformAddedLines);
      }
    }

    return { code, sourceMap };
  }

  /** Build a resolve callback that consults plugins then falls back to default resolution */
  private makeResolveTarget(fromFile: string): (target: string) => string | null {
    return (target: string): string | null => {
      // Let plugins resolve first
      for (const plugin of this.plugins) {
        if (plugin.resolveRequest) {
          const result = plugin.resolveRequest({ fromFile }, target);
          if (result !== null) return result;
        }
      }

      // Default resolution: skip npm packages, resolve local paths
      if (this.resolver.isNpmPackage(target)) return null;
      const resolved = this.resolver.resolvePath(fromFile, target);
      const actual = this.resolver.resolveFile(resolved);
      return actual ?? null;
    };
  }

  /** Collect module aliases from all plugins */
  private getModuleAliases(): Record<string, string> {
    const aliases: Record<string, string> = {};
    for (const plugin of this.plugins) {
      if (plugin.moduleAliases) {
        Object.assign(aliases, plugin.moduleAliases());
      }
    }
    return aliases;
  }

  /** Collect module shims from all plugins */
  private getShimModules(): Record<string, string> {
    const shims: Record<string, string> = {};
    for (const plugin of this.plugins) {
      if (plugin.shimModules) {
        Object.assign(shims, plugin.shimModules());
      }
    }
    return shims;
  }

  private getOverrideModules(): Record<string, string> {
    const overrides: Record<string, string> = {};
    for (const plugin of this.plugins) {
      if (plugin.overrideModules) {
        Object.assign(overrides, plugin.overrideModules());
      }
    }
    return overrides;
  }

  /**
   * Replace fetched npm modules with plugin-supplied wrappers, keeping the
   * fetched code reachable at `<name>__original`. Runs AFTER transitive
   * resolution (the original must be fetched first); a follow-up transitive
   * pass then fetches anything new the override code requires.
   */
  private async applyOverrideModules(skipNames: Set<string>): Promise<void> {
    const overrides = this.getOverrideModules();
    for (const [name, code] of Object.entries(overrides)) {
      // Only wrap what this project fetched. An override for a package it never
      // imports (expo-sensors, for every app without sensors) would otherwise
      // sit in the bundle and send the transitive pass below fetching
      // "<name>__original", which is not a package. The wrap happens on the
      // build that first fetches the package.
      if (this.moduleMap[name] === undefined) continue;
      if (!this.moduleMap[name + "__original"]) {
        this.moduleMap[name + "__original"] = this.moduleMap[name];
      }
      this.moduleMap[name] = code;
    }
    if (Object.keys(overrides).length === 0) return;
    let newDeps = this.findTransitiveNpmDeps(skipNames);
    while (newDeps.size > 0) {
      await this.fetchNpmPackages(newDeps);
      newDeps = this.findTransitiveNpmDeps(skipNames);
    }
  }

  /** Native packages plugins shim but which must still be declared in package.json. */
  private getNativePackages(): string[] {
    const names: string[] = [];
    for (const plugin of this.plugins) {
      if (plugin.nativePackages) names.push(...plugin.nativePackages());
    }
    return names;
  }

  /** Scan npm packages in the module map for require calls not yet fetched */
  private findTransitiveNpmDeps(skipNames: Set<string>): Set<string> {
    const newDeps = new Set<string>();
    for (const [name, code] of Object.entries(this.moduleMap)) {
      if (!this.resolver.isNpmPackage(name)) continue;
      let memo = this.npmRequiresMemo.get(name);
      if (!memo || memo.code !== code) {
        memo = { code, requires: findRequires(code) };
        this.npmRequiresMemo.set(name, memo);
      }
      for (const dep of memo.requires) {
        if (this.resolver.isNpmPackage(dep) && !(dep in this.moduleMap) && !skipNames.has(dep)) {
          newDeps.add(dep);
        }
      }
    }
    return newDeps;
  }

  /** Transform a single file using the configured transformer */
  private transformFile(filename: string, src: string): string {
    return this.runTransform(filename, src).code;
  }

  /** Read dependency versions from the project's package.json */
  private getPackageVersions(): Record<string, string> {
    const raw = this.fs.read("/package.json");
    if (!raw) return {};
    try {
      const pkg = JSON.parse(raw);
      return pkg.dependencies || {};
    } catch {
      return {};
    }
  }

  /**
   * Subpath imports that need EXTRA peer packages declared in package.json,
   * even though their base package is declared. Expo Router bundles the Stack
   * and Tabs navigators, but the Drawer is an optional peer: `expo-router/drawer`
   * requires `@react-navigation/drawer`. When it isn't declared the server still
   * serves a drawer bundle whose internal `require("@react-navigation/drawer")`
   * is missing, so the app boots into a cryptic expo-router runtime crash instead
   * of a clear "module not found". Listing the peer here lets us surface the
   * Metro-style resolution error attributed to the importing file.
   */
  private static readonly SUBPATH_REQUIRED_PEERS: Record<string, string[]> = {
    "expo-router/drawer": ["@react-navigation/drawer"],
  };

  /** Extract the package base name from an npm specifier (handles @scope and subpaths) */
  private npmBaseName(specifier: string): string {
    if (specifier.startsWith("@")) {
      const parts = specifier.split("/");
      return parts[0] + "/" + parts[1];
    }
    return specifier.split("/")[0];
  }

  /**
   * Enforce that direct imports from user source are declared in package.json.
   *
   * Mirrors Metro: an undeclared dependency is a hard resolution error, not an
   * implicit `@latest` fetch. Only `processFile` (which walks local VFS files)
   * calls this, so it applies exclusively to the user's own imports. Transitive
   * deps — discovered via findTransitiveNpmDeps by scanning fetched packages —
   * never pass through here and keep auto-fetching.
   *
   * Packages handled client-side (aliases/shims) count as declared since they
   * resolve without a registry fetch.
   */
  private assertDeclaredNpmDeps(filePath: string, npmDeps: string[]): void {
    if (npmDeps.length === 0) return;
    const aliases = this.getModuleAliases();
    const shims = this.getShimModules();
    const native = new Set(this.getNativePackages());
    // True when `spec` resolves without a registry fetch we'd have to declare:
    // present in package.json, aliased, or shimmed (but native shims must still
    // be declared so the native build resolves them, so they don't count here).
    const isDeclared = (spec: string): boolean => {
      const base = this.npmBaseName(spec);
      const isNative = native.has(base) || native.has(spec);
      const shimExempt = !isNative && (base in shims || spec in shims);
      return (
        base in this.packageVersions ||
        base in aliases || spec in aliases ||
        shimExempt
      );
    };
    for (const dep of npmDeps) {
      const base = this.npmBaseName(dep);
      // Native packages are shimmed for the web preview but must STILL be declared in
      // package.json so the native build resolves them — the shim must NOT exempt them.
      // Everything else handled client-side (aliases / other shims) counts as declared.
      if (!isDeclared(dep)) {
        const from = filePath.replace(/^\//, "");
        throw new Error(
          `Unable to resolve "${dep}" from "${from}"\n` +
            `  "${base}" is not listed in package.json "dependencies". ` +
            `Add it to package.json to install it.`,
        );
      }
      // Some subpaths (e.g. expo-router/drawer) need extra peer packages declared
      // even though their base IS declared. Surface the missing peer as a normal
      // resolution error attributed to the importing file, instead of letting the
      // app boot into a cryptic runtime crash from the missing internal require.
      const peers = IncrementalBundler.SUBPATH_REQUIRED_PEERS[dep];
      if (peers) {
        for (const peer of peers) {
          if (isDeclared(peer)) continue;
          const from = filePath.replace(/^\//, "");
          throw new Error(
            `Unable to resolve "${peer}" from "${from}"\n` +
              `  "${peer}" is required by "${dep}" but is not listed in ` +
              `package.json "dependencies". Add it to package.json to use ${dep}.`,
          );
        }
      }
    }
  }

  /** Resolve an npm specifier to a versioned form.
   *  Priority: user's package.json > react's version for `react-dom` >
   *  transitive dep versions from manifests > the Expo SDK line for
   *  `expo-*` > react-native's version for `@react-native/*` > bare name */
  private resolveNpmSpecifier(
    specifier: string,
    versions: Record<string, string>,
  ): string {
    const baseName = this.npmBaseName(specifier);
    const version =
      versions[baseName] ||
      reactDomVersionFor(baseName, versions) ||
      this.transitiveDepsVersions[baseName] ||
      expoSdkVersionFor(baseName, versions) ||
      rnCoreVersionFor(baseName, versions);
    if (!version) return specifier;
    const subpath = specifier.slice(baseName.length);
    return baseName + "@" + version + subpath;
  }

  /** Prefetch all dependencies in a single batch request */
  /** Scan VFS source files for bare subpath imports of direct deps so the
   *  server can bundle them combined with their base (shared internals). See
   *  collectUsedSubpaths for the duplicate-context rationale. */
  /** Build-tooling config files (metro/babel/tailwind/eslint/app.config):
   *  Node-side, never bundled. Shared by collectSubpaths and rebuild(). */
  private static readonly CONFIG_FILE_RE = /(?:^|\/)[^/]*\.config\.[cm]?[jt]sx?$/;

  /** Files the JS transformer can take. Anything else (eas.json,
   *  package-lock.json, README.md, *.sql, …) only ever enters the graph by
   *  being imported, so a change to one that no module imports is not a
   *  rebuild input. */
  private static readonly SOURCE_FILE_RE = /\.(tsx?|jsx?|mjs|cjs)$/;

  /** Non-web target platform, or null for the historical web behavior. */
  private nativePlatform(): string | null {
    const p = this.config.platform;
    return p && p !== "web" ? p : null;
  }

  private collectSubpaths(depNames: Set<string>): string[] {
    const SRC = /\.(tsx?|jsx?|mjs|cjs)$/;
    // Build-tooling config files import Node-side subpaths (e.g.
    // expo/metro-config) that aren't part of the RN bundle — exclude them so
    // we don't ask the server to combine-build those.
    const CONFIG = IncrementalBundler.CONFIG_FILE_RE;
    const files: Array<{ content: string }> = [];
    for (const path of this.fs.list()) {
      if (!SRC.test(path) || CONFIG.test(path)) continue;
      const content = this.fs.read(path);
      if (content !== undefined) files.push({ content });
    }
    return collectUsedSubpaths(files, depNames);
  }

  private async prefetchDependencies(): Promise<void> {
    if (Object.keys(this.prefetchedPackages).length > 0) return; // already prefetched

    const versions = { ...this.packageVersions };
    if (Object.keys(versions).length === 0) return;

    // Remove aliased and shimmed packages - they're handled client-side
    const aliases = this.getModuleAliases();
    const shims = this.getShimModules();
    for (const name of Object.keys(aliases)) delete versions[name];
    for (const name of Object.keys(shims)) delete versions[name];
    if (Object.keys(versions).length === 0) return;

    const subpaths = this.collectSubpaths(new Set(Object.keys(versions)));
    for (const sub of this.extraNativeSubpaths) {
      if (!subpaths.includes(sub)) subpaths.push(sub);
    }

    // Native bundles must run react-native's InitializeCore before the entry
    // (error handling, timers, DEV tooling -- Metro's modulesRunBeforeMainModule).
    // Requesting it as a subpath makes the server build it IN THE SAME esbuild
    // context as react-native itself, so stateful RN internals aren't duplicated.
    const platform = this.nativePlatform();
    if (platform && versions["react-native"] && !subpaths.includes(INITIALIZE_CORE_SUBPATH)) {
      subpaths.push(INITIALIZE_CORE_SUBPATH);
    }

    // nativewind's jsx-runtime re-exports react-native-css-interop/jsx-runtime.
    // That require lives inside the nativewind chunk, so it's only DISCOVERED
    // after the combined build -- which then builds it standalone with a
    // second copy of css-interop's runtime. injectData() would fill copy A
    // while components read copy B (styles silently never apply). Request the
    // subpaths up front so they fold into the shared-instance registry.
    if (platform && versions["react-native-css-interop"]) {
      for (const sub of [
        "react-native-css-interop/jsx-runtime",
        "react-native-css-interop/dist/runtime/native/styles",
        // wrapJSX: the CLI's react/jsx-runtime override wraps the REAL runtime
        // with it so package-internal JSX (RN core, react-navigation) also
        // resolves css-interop styles -- Metro parity (Metro aliases
        // react/jsx-runtime globally via its resolver).
        "react-native-css-interop/dist/runtime/wrap-jsx",
      ]) {
        if (!subpaths.includes(sub)) subpaths.push(sub);
      }
    }

    const hash = await hashDeps(versions, subpaths, platform ?? undefined);
    const baseUrl = this.config.server.packageServerUrl;
    const doFetch = this.config.server.fetch ?? fetch;

    // A cold build can outlast every timeout between us and the builder:
    // fetch's own header timeout, a CDN's origin timeout (Cloudflare 524), and
    // any reverse proxy in between (an nginx cache with the default 60s
    // proxy_read_timeout returns 504 while the origin is still compiling --
    // observed in production). All of those mean "unknown, possibly still
    // building", so POLL THE GET rather than re-POSTing (a fresh POST
    // restarts the wait and multiplies upstream work) and rather than falling
    // back to individual fetches (those rebuild RN internals in separate
    // esbuild contexts -- duplicate singletons, fatal on native).
    //
    // Deliberately NOT retried this way: a 500, which is the origin itself
    // reporting the build threw. GET will 404 forever, so polling only stalls.
    const GATEWAY_STATUSES = new Set([408, 425, 429, 502, 503, 504, 524]);
    const pollForBuild = async (budgetMs: number): Promise<boolean> => {
      let deadline = Date.now() + budgetMs;
      // Short first check: if a proxy hung up at 60s the build may already be
      // done, and a 15s blind wait is pure latency.
      let delay = 3000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 15000);
        try {
          const poll = await doFetch(`${baseUrl}/bundle-deps/${hash}`);
          const polled = poll.ok ? await readDepBundle(poll) : null;
          if (polled) {
            const { manifest, packages } = polled;
            this.prefetchedPackages = packages;
            this.prefetchedManifest = manifest;
            log?.(`Dependency bundle ready (${Object.keys(packages).length} packages, ${secs()}s)`);
            return true;
          }
          // The server tells us whether a build is actually running for this
          // hash. While it says "building", keep the deadline ahead of us: a
          // fixed budget abandons builds that are simply slow under load (a
          // 746s build was dropped by a 600s budget in production, which then
          // fell back to per-package fetches -- duplicate-singleton territory
          // on native).
          if (poll.headers.get("x-build-status") === "building") {
            deadline = Math.max(deadline, Date.now() + budgetMs);
          }
        } catch {
          // keep polling
        }
      }
      return false;
    };
    // Native cold builds legitimately run for minutes (RN core + 40 deps);
    // web dep sets are far smaller, so a shorter budget keeps a genuinely
    // unbuildable web set falling back to individual fetches quickly.
    const pollBudgetMs = platform ? 10 * 60_000 : 90_000;

    // A request that dies in milliseconds is an unreachable server (offline,
    // wrong URL, connection refused), NOT a build in progress -- polling there
    // just stalls startup, so the throw path requires real elapsed time first.
    const MIN_ELAPSED_TO_POLL_MS = 5000;
    const started = Date.now();
    const log = this.config.log;
    const secs = () => Math.round((Date.now() - started) / 1000);
    // A cold combined build of a native dep set runs for minutes on the
    // server. Announce it and tick, so the caller isn't staring at silence.
    let ticker: ReturnType<typeof setInterval> | undefined;
    const announceBuild = (count: number): void => {
      if (!log) return;
      log(
        `Building dependency bundle for ${count} packages on the package server -- ` +
          `first run for this dependency set, this can take a few minutes ...`
      );
      ticker = setInterval(() => log(`  ... still building on the package server (${secs()}s elapsed)`), 20_000);
    };
    // The combined bundle is what keeps stateful package internals (RN core,
    // css-interop) to ONE instance. Falling back to per-package fetches
    // rebuilds them in separate esbuild contexts, which is a correctness risk
    // on native, not just a slowdown -- so say so, loudly, with the platform.
    const warnFallback = (reason: string): void => {
      const msg =
        `[prefetch] combined dependency bundle unavailable (${reason}); ` +
        `falling back to individual package fetches` +
        (platform
          ? ` -- on ${platform} this can duplicate stateful package internals ` +
            `(react-native, css-interop) and cause subtle runtime failures. ` +
            `Retry once the package server is reachable.`
          : "");
      console.warn(msg);
      log?.(msg);
    };

    const stopTicker = (): void => {
      if (ticker !== undefined) clearInterval(ticker);
      ticker = undefined;
    };

    try {
      const getRes = await doFetch(`${baseUrl}/bundle-deps/${hash}`);
      // A cut-off 200 is treated like a miss: the POST below is not served from
      // any cache in front of the package server, so it brings the whole bundle.
      const got = getRes.ok ? await readDepBundle(getRes) : null;
      if (got) {
        const { manifest, packages } = got;
        this.prefetchedPackages = packages;
        this.prefetchedManifest = manifest;
        return;
      }

      announceBuild(Object.keys(versions).length);
      const postRes = await doFetch(`${baseUrl}/bundle-deps`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hash,
          dependencies: versions,
          subpaths,
          ...(platform ? { platform } : {}),
        }),
      });
      const built = postRes.ok ? await readDepBundle(postRes) : null;
      if (built) {
        const { manifest, packages } = built;
        this.prefetchedPackages = packages;
        this.prefetchedManifest = manifest;
        log?.(`Dependency bundle ready (${Object.keys(packages).length} packages, ${secs()}s)`);
        return;
      }
      if (GATEWAY_STATUSES.has(postRes.status)) {
        console.warn(
          `[prefetch] POST returned HTTP ${postRes.status} (gateway/timeout -- the build may still be running upstream); polling GET /bundle-deps/${hash}`
        );
        if (await pollForBuild(pollBudgetMs)) return;
      }
      warnFallback(postRes.ok ? "the response was cut off" : `HTTP ${postRes.status}`);
    } catch (err) {
      // A thrown fetch error after a long wait is also "unknown": the request
      // died in transit while the server may well still be building.
      if (Date.now() - started > MIN_ELAPSED_TO_POLL_MS) {
        console.warn("[prefetch] request failed after a long wait; polling for server-side build to finish:", err);
        if (await pollForBuild(pollBudgetMs)) return;
      }
      warnFallback((err as Error)?.message ?? String(err));
    } finally {
      stopTicker();
    }
  }

  /** Fetch a pre-bundled npm package from the package server */
  private async fetchPackage(specifier: string): Promise<{ code: string; externals: Record<string, string> }> {
    // Check prefetched registry first
    let baseName = specifier;
    const atIdx = specifier.indexOf("@", specifier.startsWith("@") ? 1 : 0);
    if (atIdx > 0) {
      baseName = specifier.slice(0, atIdx);
      const afterVersion = specifier.indexOf("/", atIdx + 1);
      if (afterVersion > 0) {
        baseName = specifier.slice(0, atIdx) + specifier.slice(afterVersion);
      }
    }

    if (this.prefetchedPackages[baseName]) {
      return { code: lowerDynamicImports(this.prefetchedPackages[baseName]), externals: {} };
    }

    // Fallback to individual fetch.
    //
    // nv=<NATIVE_DEPS_VERSION> on native URLs: /pkg responses are served as
    // immutable (CDN + the CLI's disk cache), but their BYTES change whenever
    // server-side native bundling changes -- so without a version in the URL
    // every cache layer keeps serving pre-fix chunks and a server fix reaches
    // nobody without manual purges. Web URLs stay untouched (byte-identical
    // cache-key invariant).
    const nativePlat = this.nativePlatform();
    const url =
      this.config.server.packageServerUrl +
      "/pkg/" +
      specifier +
      (nativePlat ? "?platform=" + nativePlat + "&nv=" + NATIVE_DEPS_VERSION : "");
    const res = await (this.config.server.fetch ?? fetch)(url);
    if (!res.ok) {
      const incomplete = res.headers.get(INCOMPLETE_RESPONSE_HEADER);
      if (incomplete) throw new IncompletePackageError(specifier, incomplete);
      const body = await res.text().catch(() => "");
      throw new Error("Failed to fetch package '" + specifier + "' (HTTP " + res.status + ")" + (body ? ": " + body.slice(0, 200) : ""));
    }
    const raw = await res.text();
    // Never bundle part of a package: the device would be handed a bundle that
    // does not compile, and it would be cached. See incompleteBodyReason.
    const cut = incompleteBodyReason(raw);
    if (cut) throw new IncompletePackageError(specifier, cut + " (" + raw.length + " characters received)");
    const externals = parseExternalsFromBody(raw);
    // Lower dynamic `import("x")` left behind by esbuild for externalized
    // specifiers — these otherwise hit the browser's native module loader
    // instead of our `require` registry.
    const code = lowerDynamicImports(raw);
    return { code, externals };
  }

  /**
   * Process a single local file: transform, rewrite requires, extract deps,
   * update cache and graph. Returns the list of npm deps found.
   */
  private processFile(filePath: string): {
    localDeps: string[];
    npmDeps: string[];
  } {
    // A virtualSource override replaces the file's content entirely (even for
    // asset-extension paths like `.css`) and flows through the normal
    // transform pipeline below.
    const virtualSource = this.config.virtualSource?.(filePath);

    // Asset files get a stub module that exports the filename (or a real URL for external assets)
    if (virtualSource === undefined && this.resolver.isAssetFile(filePath)) {
      // Native: register with RN's AssetRegistry so Image/resolveAssetSource
      // produce a real dev-server URL (/assets/<path>) with dimensions.
      if (this.nativePlatform()) {
        const dot = filePath.lastIndexOf(".");
        const slash = filePath.lastIndexOf("/");
        const name = filePath.slice(slash + 1, dot);
        const type = filePath.slice(dot + 1).toLowerCase();
        const meta = this.config.assetMeta?.[filePath];
        const descriptor = {
          __packager_asset: true,
          name,
          type,
          hash: meta?.hash ?? "0",
          httpServerLocation: "/assets" + filePath.slice(0, Math.max(0, slash)),
          // Scale variants come pre-grouped by the host's scanner (@2x/@3x);
          // RN picks the best scale and requests it with the @Nx suffix.
          scales: meta?.scales ?? [1],
          fileHashes: meta?.fileHashes ?? [meta?.hash ?? "0"],
          ...(meta?.width !== undefined ? { width: meta.width } : {}),
          ...(meta?.height !== undefined ? { height: meta.height } : {}),
        };
        this.moduleMap[filePath] =
          'module.exports = require("@react-native/assets-registry/registry").registerAsset(' +
          JSON.stringify(descriptor) +
          ");";
        return { localDeps: [], npmDeps: ["@react-native/assets-registry/registry"] };
      }
      if (this.fs.isExternalAsset(filePath) && this.config.assetPublicPath) {
        const assetUrl = this.config.assetPublicPath + filePath;
        this.moduleMap[filePath] = "module.exports = { uri: " + JSON.stringify(assetUrl) + " };";
      } else {
        this.moduleMap[filePath] = "module.exports = " + JSON.stringify(filePath) + ";";
      }
      return { localDeps: [], npmDeps: [] };
    }

    const source = virtualSource ?? this.fs.read(filePath);
    if (source === undefined) {
      throw new Error("File not found: " + filePath);
    }

    // Imported .json is a leaf module whose value is the parsed document
    // (Metro parity). It must not reach the JS transformer, which parses
    // `{ "scale": 0.82 }` as a block statement and fails the whole bundle.
    if (virtualSource === undefined && filePath.endsWith(".json")) {
      this.moduleMap[filePath] = jsonModule(filePath, source);
      return { localDeps: [], npmDeps: [] };
    }

    const sourceHash = hashString(source);

    // Check cache validity
    if (this.cache.isValid(filePath, sourceHash)) {
      const cached = this.cache.getModule(filePath)!;
      // Re-validate even on cache hit: a package.json edit triggers a full
      // rebuild that re-walks unchanged (cached) files, so a now-undeclared
      // dep must still be caught here.
      this.assertDeclaredNpmDeps(filePath, cached.npmDeps);
      this.moduleMap[filePath] = cached.rewrittenCode;
      if (cached.sourceMap) this.sourceMapMap[filePath] = cached.sourceMap;
      return {
        localDeps: cached.resolvedLocalDeps,
        npmDeps: cached.npmDeps,
      };
    }

    // Transform
    const { code: transformed, sourceMap } = this.runTransform(filePath, source);
    if (sourceMap) this.sourceMapMap[filePath] = sourceMap;

    // Rewrite requires
    const rewritten = rewriteRequires(transformed, filePath, this.makeResolveTarget(filePath));

    // Extract deps from rewritten code (has absolute paths for local deps)
    const rawDeps = findRequires(transformed);
    const allDeps = findRequires(rewritten);

    const localDeps: string[] = [];
    const npmDeps: string[] = [];

    for (const dep of allDeps) {
      if (this.resolver.isNpmPackage(dep)) {
        npmDeps.push(dep);
      } else {
        localDeps.push(dep);
      }
    }

    // Fail fast on undeclared direct imports (Metro parity) before caching.
    this.assertDeclaredNpmDeps(filePath, npmDeps);

    // Update cache
    this.cache.setModule(filePath, {
      sourceHash,
      transformedCode: transformed,
      rewrittenCode: rewritten,
      rawDeps,
      resolvedLocalDeps: localDeps,
      npmDeps,
      sourceMap,
    });

    // Update graph
    this.graph.setModule(filePath, localDeps, npmDeps);

    // Update module map
    this.moduleMap[filePath] = rewritten;

    return { localDeps, npmDeps };
  }

  /**
   * Importers of each stubbed (missing) dependency, keyed by the stub's id.
   *
   * An import that cannot be resolved to a file -- an extensionless path or an
   * alias such as `@/src/lib/id`, written before the file exists -- keeps its
   * raw specifier, so the stub is registered under that specifier, not under
   * the path the file is later created at. Creating the file therefore replaces
   * nothing, and the importer's cache entry stays valid because its source did
   * not change: it kept requiring the throwing stub until a full page reload.
   * rebuild() uses this map to re-resolve exactly those importers when a file
   * is created.
   */
  private stubImporters = new Map<string, Set<string>>();

  /**
   * A resolved local dep with no VFS content can't be processed, but its
   * importer's dependency map still references it — on metro-format output
   * that mints a numeric id the bundle never defines, and the device throws
   * the unactionable 'Requiring unknown module "N"' (seen in production when
   * a binary asset never reached the workspace: the app booted, then every
   * render of the importing component threw the mystery number). Register a
   * throwing stub instead: the id is defined, the build stays alive
   * (mid-stream the file may land moments later, and the rebuild that
   * creates it replaces the stub), and touching the module at runtime names
   * the real file, Metro-style.
   */
  private stubMissingModule(filePath: string, importer?: string): void {
    if (importer) {
      let importers = this.stubImporters.get(filePath);
      if (!importers) this.stubImporters.set(filePath, (importers = new Set()));
      importers.add(importer);
    }
    if (this.moduleMap[filePath] !== undefined) return;
    const from = importer ? ` from "${importer}"` : "";
    const hint = this.resolver.isAssetFile(filePath)
      ? "The asset file is missing from the project — it may not have been saved or synced yet."
      : "The file does not exist on the project filesystem.";
    this.moduleMap[filePath] =
      "throw new Error(" + JSON.stringify(`Unable to resolve "${filePath}"${from}. ${hint}`) + ");";
  }

  /**
   * Walk the dependency tree starting from a file, processing all reachable modules.
   *
   * Returns all files that were visited and processed, so callers can include
   * them in HMR updatedModules. Without this, only the direct dependency would
   * be sent to the iframe — transitive deps (e.g. hooks/index.ts → hooks/useAuth.ts)
   * would be missing from the HMR payload, causing "Module not found" at runtime.
   *
   * Files that don't exist yet on the VFS don't crash the walk. During AI
   * streaming, a barrel file (e.g. seeds/index.ts) may reference a sibling
   * (e.g. seeds/users.ts) that hasn't been created yet; processFile() would
   * throw "File not found" and kill the entire rebuild. They are not silently
   * skipped either — that left the importer's dependency map pointing at a
   * module id the bundle never defines (see stubMissingModule). Each one gets
   * a throwing stub and is replaced for real on the rebuild that creates it.
   */
  private walkDeps(
    startFile: string,
    npmPackagesNeeded: Set<string>,
  ): string[] {
    const visited = new Set<string>();
    const queue: Array<{ path: string; importer?: string }> = [{ path: startFile }];

    while (queue.length > 0) {
      const { path: filePath, importer } = queue.shift()!;
      if (visited.has(filePath)) continue;
      if (!this.fs.exists(filePath)) {
        this.stubMissingModule(filePath, importer);
        visited.add(filePath);
        continue;
      }
      visited.add(filePath);

      const { localDeps, npmDeps } = this.processFile(filePath);

      for (const dep of npmDeps) {
        npmPackagesNeeded.add(dep);
      }

      for (const dep of localDeps) {
        if (!visited.has(dep)) {
          queue.push({ path: dep, importer: filePath });
        }
      }
    }

    return [...visited];
  }

  /** Fetch all npm packages that aren't already cached */
  private async fetchNpmPackages(
    npmPackagesNeeded: Set<string>,
  ): Promise<void> {
    const versions = this.packageVersions;
    const toFetch: { name: string; specifier: string }[] = [];

    for (const name of npmPackagesNeeded) {
      const specifier = this.resolveNpmSpecifier(name, versions);
      if (!this.cache.hasNpmPackage(specifier)) {
        toFetch.push({ name, specifier });
      } else {
        // Use cached version
        this.moduleMap[name] = this.cache.getNpmPackage(specifier)!;
      }
    }

    if (toFetch.length > 0) {
      const results = await Promise.all(
        toFetch.map(async ({ name, specifier }) => {
          try {
            return await this.fetchPackage(specifier);
          } catch (err) {
            // A package that arrived cut off is not "unbundlable": stubbing it
            // would hide a transport fault behind a missing module.
            if (err instanceof IncompletePackageError) throw err;
            // Metro leniency for TRANSITIVE deps on native: chunks sometimes
            // carry requires of Node-side tooling (nativewind's preset pulls
            // metro-config) that can never bundle for a device. Stub those
            // with {} and warn -- exactly what the server does for its own
            // chunk failures. Direct project dependencies stay fail-fast.
            const isDirect = this.packageVersions[name.startsWith("@")
              ? name.split("/").slice(0, 2).join("/")
              : name.split("/")[0]] !== undefined;
            if (this.nativePlatform() && !isDirect) {
              console.warn(`[bundler] stubbing unbundlable transitive package "${name}":`, (err as Error).message?.slice(0, 160));
              return { code: "// unavailable on this platform\nmodule.exports = {};", externals: {} };
            }
            throw err;
          }
        }),
      );
      for (let i = 0; i < toFetch.length; i++) {
        const { name, specifier } = toFetch[i];
        const { code, externals } = results[i];
        this.cache.setNpmPackage(specifier, code);
        this.moduleMap[name] = code;
        // Merge externals into transitive versions (don't overwrite existing entries)
        for (const [dep, ver] of Object.entries(externals)) {
          if (!this.transitiveDepsVersions[dep]) {
            this.transitiveDepsVersions[dep] = ver;
          }
        }
      }
    }
  }

  /** Emit the bundle using HMR runtime or standard IIFE */
  private emitBundle(): string {
    // Metro format for native targets (Expo Go / Hermes). With a metro-runtime
    // prelude available we emit per-module __d registrations (stable numeric
    // ids -- the basis for native HMR); otherwise the single-__d wrapper.
    if (this.config.output?.format === "metro") {
      if (this.config.output.prelude) {
        const lineIndex: BundleLineIndexEntry[] = [];
        const bundle = emitMetroModulesBundle(
          this.moduleMap,
          this.entryFile!,
          this.moduleIds,
          {
            env: this.config.env,
            platform: this.config.platform,
            preRequires: this.config.output.preRequires,
            prelude: this.config.output.prelude,
            dev: true,
          },
          lineIndex
        );
        this.nativeLineIndex = lineIndex;
        return bundle;
      }
      return emitMetroWrappedBundle(this.moduleMap, this.entryFile!, {
        env: this.config.env,
        platform: this.config.platform,
        preRequires: this.config.output.preRequires,
        dev: true,
      });
    }

    const hmrEnabled = this.config.hmr?.enabled ?? false;
    const reactRefresh = this.config.hmr?.reactRefresh ?? false;

    let bundle: string;
    let headerStr: string;

    if (hmrEnabled) {
      bundle = emitHmrBundle(
        this.moduleMap,
        this.entryFile!,
        this.graph.getReverseDepsMap(),
        reactRefresh,
        this.config.env,
        this.config.routerShim,
      );
      headerStr =
        buildBundlePreamble(this.config.env, this.config.routerShim) +
        HMR_RUNTIME_TEMPLATE +
        "({\n";
    } else {
      // Fallback to standard IIFE (same as Bundler.emitBundle)
      const preamble = buildBundlePreamble(this.config.env, this.config.routerShim);
      const runtimeStr =
        "(function(modules) {\n" +
        "  var cache = {};\n" +
        "  function require(id) {\n" +
        "    if (cache[id]) return cache[id].exports;\n" +
        "    if (!modules[id]) throw new Error('Module not found: ' + id);\n" +
        "    var module = cache[id] = { exports: {} };\n" +
        "    modules[id].call(module.exports, module, module.exports, require);\n" +
        "    return module.exports;\n" +
        "  }\n" +
        "  require(" +
        JSON.stringify(this.entryFile) +
        ");\n" +
        "})({\n";

      headerStr = preamble + runtimeStr;

      const moduleEntries = Object.keys(this.moduleMap)
        .map((id) => {
          return (
            JSON.stringify(id) +
            ": function(module, exports, require) {\n" +
            this.moduleMap[id] +
            "\n}"
          );
        })
        .join(",\n\n");

      bundle = headerStr + moduleEntries + "\n});\n";
    }

    // Build and append combined source map
    const inputs = this.buildSourceMapInputs(countNewlines(headerStr));
    if (inputs.length > 0) {
      bundle += inlineSourceMap(buildCombinedSourceMap(inputs)) + "\n";
    }

    return bundle;
  }

  /** Compute source map inputs with correct line offsets for each module */
  private buildSourceMapInputs(headerLineCount: number): {
    sourceFile: string;
    sourceContent: string;
    map: RawSourceMap;
    generatedLineOffset: number;
  }[] {
    let lineOffset = headerLineCount;
    const inputs: {
      sourceFile: string;
      sourceContent: string;
      map: RawSourceMap;
      generatedLineOffset: number;
    }[] = [];
    const ids = Object.keys(this.moduleMap);

    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (i > 0) lineOffset += 2; // ",\n\n"
      lineOffset += 1; // wrapper function line

      if (this.sourceMapMap[id]) {
        const sourceContent = this.fs.read(id);
        if (sourceContent) {
          inputs.push({
            sourceFile: id,
            sourceContent,
            map: this.sourceMapMap[id],
            generatedLineOffset: lineOffset,
          });
        }
      }

      lineOffset += countNewlines(this.moduleMap[id]);
      lineOffset += 1; // "\n}"
    }

    return inputs;
  }

  /** Initial full build */
  /**
   * `beforeWalk` is awaited between the dependency prefetch and the module
   * walk: the caller can run work the walk needs (e.g. compiling CSS that a
   * virtualSource serves) concurrently with the prefetch round trip.
   */
  async build(entryFile: string, beforeWalk?: Promise<unknown>): Promise<IncrementalBuildResult> {
    const startTime = performance.now();

    this.entryFile = entryFile;
    this.fullBuildIncomplete = true;
    this.moduleMap = {};
    this.sourceMapMap = {};
    this.packageVersions = this.getPackageVersions();

    // Prefetch all deps in a single batch request
    await this.prefetchDependencies();
    if (beforeWalk) await beforeWalk;

    const npmPackagesNeeded = new Set<string>();

    this.walkDeps(entryFile, npmPackagesNeeded);

    // Process module aliases: swap sources for targets in the fetch list
    const aliases = this.getModuleAliases();
    for (const [from, to] of Object.entries(aliases)) {
      npmPackagesNeeded.delete(from);
      npmPackagesNeeded.add(to);
    }

    // Collect shims: these replace npm packages with inline code
    const shims = this.getShimModules();
    for (const name of Object.keys(shims)) {
      npmPackagesNeeded.delete(name);
    }

    // React Refresh runtime must be in the module map for the HMR runtime to require() it
    if (this.config.hmr?.reactRefresh) {
      npmPackagesNeeded.add("react-refresh/runtime");
    }

    // Native: Metro's prelude modules must be in the module map so the
    // metro-format emitter can run them before the entry (nothing in user
    // code requires them): js-polyfills (global.ErrorUtils, console), then
    // InitializeCore, then Expo's streams polyfill (global ReadableStream).
    if (this.nativePlatform() && this.packageVersions["react-native"]) {
      for (const polyfill of NATIVE_POLYFILL_SUBPATHS) npmPackagesNeeded.add(polyfill);
      npmPackagesNeeded.add(INITIALIZE_CORE_SUBPATH);
      for (const sub of nativePostCoreSubpaths(this.packageVersions)) npmPackagesNeeded.add(sub);
    }

    await this.fetchNpmPackages(npmPackagesNeeded);

    // Inject alias stubs + inline shim modules BEFORE resolving transitive
    // deps: shim code can itself require packages (the web react-native shim
    // re-exports react-native-web), and only requires visible in the module
    // map at scan time get fetched. Injecting after the loop shipped bundles
    // whose shims required packages that were never registered.
    for (const [from, to] of Object.entries(aliases)) {
      this.moduleMap[from] = 'module.exports = require("' + to + '");';
    }
    for (const [name, code] of Object.entries(shims)) {
      this.moduleMap[name] = code;
    }

    // Resolve transitive npm deps (subpath requires like react-dom/client)
    const skipNames = new Set([...Object.keys(aliases), ...Object.keys(shims)]);
    let newDeps = this.findTransitiveNpmDeps(skipNames);
    while (newDeps.size > 0) {
      await this.fetchNpmPackages(newDeps);
      newDeps = this.findTransitiveNpmDeps(skipNames);
    }

    // NATIVE second pass: transitive chunks require direct-dep INTERNALS
    // (react-native/Libraries/..., expo-modules-core internals). Fetched
    // individually those rebuild the base package's private modules in a
    // separate esbuild context -- a second copy of stateful RN singletons,
    // which is fatal at runtime. Re-prefetch ONCE with every such subpath
    // included so the server combine-builds them with their base (shared
    // internals via the __rnSubpaths registry), then rebuild the map.
    //
    // On EVERY build, not once per bundler: a package added later (react-native-webview in a
    // running preview, LifeOS 2026-12-08) brings internals the first build never saw, and with a
    // once-only flag they were fetched as separate copies -- "Cannot read property 'WebView' of
    // undefined" on the phone until the server restarted. It still ends: each pass adds what it
    // found to extraNativeSubpaths, which the next check skips; the depth cap is a backstop.
    if (this.nativePlatform() && this.nativeExpansionDepth < MAX_NATIVE_EXPANSIONS) {
      const internalSubs = this.nativeInternalsToCombine();
      if (internalSubs.length) {
        this.extraNativeSubpaths = [...new Set([...this.extraNativeSubpaths, ...internalSubs])];
        this.prefetchedPackages = {};
        this.cache.invalidateNpmPackages();
        this.nativeExpansionDepth++;
        try {
          return await this.build(entryFile, beforeWalk);
        } finally {
          this.nativeExpansionDepth--;
        }
      }
    }

    // (Alias stubs + shims were injected above, before the transitive scan.)

    // Overrides (wrapped npm modules) go in AFTER the scan: the wrapped
    // package must have been fetched so `<name>__original` can delegate.
    await this.applyOverrideModules(skipNames);

    // walkDeps() silently skips files that aren't on the VFS, so a missing or
    // unreadable entry would otherwise yield a bundle whose entryId is set but
    // whose module map has no entry factory -- booting into "Module not found:
    // <entry>" inside the iframe at runtime. Fail here instead, so the caller
    // (e.g. the worker's watch-start/​update catch) surfaces a clear error and
    // can recover, rather than shipping a bundle that can't boot.
    if (this.moduleMap[entryFile] === undefined) {
      throw new Error(
        `Entry module "${entryFile}" is missing from the bundle (not found on the virtual filesystem).`,
      );
    }

    const bundle = this.emitBundle();
    const buildTime = performance.now() - startTime;
    // Every client loads this bundle whole, so nothing is owed to them any more.
    this.fullBuildIncomplete = false;
    this.undelivered.clear();

    return {
      bundle,
      hmrUpdate: null,
      type: "full",
      rebuiltModules: Object.keys(this.moduleMap).filter(
        (id) => !this.resolver.isNpmPackage(id),
      ),
      removedModules: [],
      buildTime,
    };
  }

  /**
   * Native: the direct-dep internals in the module map (react-native/Libraries/..., expo-modules-core
   * internals) when at least one of them is missing from the combined dependency bundle, else [].
   * A subpath already in the bundle's manifest was combine-built with its base (or is its own batch
   * entry), so re-requesting it changes nothing; only a subpath the bundle lacks is worth a second
   * package-server round trip. When one is, the request carries every internal subpath, so its hash
   * (and cache) is the same as before.
   */
  private nativeInternalsToCombine(): string[] {
    const internalSubs = Object.keys(this.moduleMap).filter((k) => {
      if (!this.resolver.isNpmPackage(k)) return false;
      const base = k.startsWith("@") ? k.split("/").slice(0, 2).join("/") : k.split("/")[0];
      return base !== k && this.packageVersions[base] !== undefined && !this.extraNativeSubpaths.includes(k);
    });
    return internalSubs.some((k) => !(k in this.prefetchedManifest)) ? internalSubs : [];
  }

  /**
   * Modules an earlier rebuild picked up and then failed before its update went out.
   *
   * rebuild() changes the module map and the graph while it walks, then can still throw: another
   * file in the batch is half-edited, or a package fetch drops. Nothing is sent for that rebuild.
   * The next one only looked at its own changes, and a module already in the graph is not walked
   * again, so an open preview never got those files: it kept the old code of a changed screen and
   * threw "Module not found: /src/lib/purchases.ts" for a file saved minutes earlier, until the
   * page was reloaded (a free project, 2026-12-19). They are carried here and go out with the
   * next rebuild that succeeds.
   */
  private undelivered = new Set<string>();

  /**
   * True from the start of a full build until it finishes. build() empties the module map first,
   * so one that throws (a package fetch that failed) leaves a partial map behind, while the graph
   * still says every file is known. rebuild() must not build on that: it starts over.
   */
  private fullBuildIncomplete = false;

  /** Incremental rebuild based on file changes */
  async rebuild(changes: FileChange[]): Promise<IncrementalBuildResult> {
    if (this.entryFile && this.fullBuildIncomplete) {
      return this.build(this.entryFile);
    }
    const progress: { touched?: Set<string>; rebuilt?: string[] } = {};
    // What this rebuild carries (it reads `undelivered` before its first await). Only these are
    // known to have gone out when it succeeds: a rebuild that overlaps this one (a background
    // nativewind refresh in the cli) can fail meanwhile and add files this one never sent.
    const owed = [...this.undelivered];
    try {
      const result = await this.rebuildChanges(changes, progress);
      for (const id of owed) this.undelivered.delete(id);
      return result;
    } catch (err) {
      for (const id of progress.touched ?? []) this.undelivered.add(id);
      for (const id of progress.rebuilt ?? []) this.undelivered.add(id);
      throw err;
    }
  }

  private async rebuildChanges(
    changes: FileChange[],
    progress: { touched?: Set<string>; rebuilt?: string[] },
  ): Promise<IncrementalBuildResult> {
    const startTime = performance.now();

    if (!this.entryFile) {
      throw new Error("Must call build() before rebuild()");
    }

    // Check if we need a full rebuild
    const packageJsonChange = changes.find((c) => c.path === "/package.json");
    if (packageJsonChange && packageJsonChange.type !== "delete") {
      const newVersions = this.getPackageVersions();
      const oldVersions = this.packageVersions;
      const depsChanged =
        JSON.stringify(newVersions) !== JSON.stringify(oldVersions);
      if (depsChanged) {
        // Full rebuild: invalidate all npm caches and transitive version map
        this.cache.invalidateNpmPackages();
        this.transitiveDepsVersions = {};
        this.packageVersions = newVersions;
        return this.build(this.entryFile);
      }
    }

    // Check if entry file was deleted
    const entryDeleted = changes.some(
      (c) => c.path === this.entryFile && c.type === "delete",
    );
    if (entryDeleted) {
      return this.build(this.entryFile);
    }

    // Incremental rebuild
    const rebuiltModules: string[] = [];
    const removedModules: string[] = [];
    const filesToReprocess = new Set<string>();
    const npmPackagesNeeded = new Set<string>();
    progress.touched = filesToReprocess;
    progress.rebuilt = rebuiltModules;

    // Collect all npm packages already in the module map -- except the
    // originals kept for overrides ("<name>__original", see
    // applyOverrideModules). Those aren't packages: re-fetching one asks the
    // package server for e.g. "expo-sensors__original", which 404s and fails
    // every rebuild of an app that uses the package. applyOverrideModules
    // below keeps the original it already holds.
    const overridden = new Set(Object.keys(this.getOverrideModules()).map((n) => n + "__original"));
    for (const id of Object.keys(this.moduleMap)) {
      if (this.resolver.isNpmPackage(id) && !overridden.has(id)) {
        npmPackagesNeeded.add(id);
      }
    }

    // Every module the client has now: the HMR update says which ones are new
    // (addedModules), and injects new npm packages into updatedModules so the
    // running iframe's `modules` closure has them before re-execution --
    // otherwise require('new-package') throws "Module not found".
    const preRebuildIds = new Set<string>(Object.keys(this.moduleMap));

    // Phase 1: Classify changes and collect files to reprocess
    for (const change of changes) {
      if (change.path === "/package.json") continue;

      if (change.type === "delete") {
        // Remove from graph, cache, and module map
        const dependents = this.graph.getDependents(change.path);
        this.graph.removeModule(change.path);
        this.cache.invalidateModule(change.path);
        delete this.moduleMap[change.path];
        delete this.sourceMapMap[change.path];
        removedModules.push(change.path);

        // Dependents need reprocessing (their require target is gone)
        for (const dep of dependents) {
          filesToReprocess.add(dep);
        }
      } else {
        // Build-tooling config files (metro/babel/tailwind/eslint/app.config)
        // are Node-side and never part of the RN bundle — the initial build()
        // walks from the entry so they naturally stay out of the graph, but a
        // WRITE to one (AI generation, zip import) lands here and would drag
        // it through processFile, where its legitimately-undeclared Node-side
        // imports (e.g. "eslint/config") trip assertDeclaredNpmDeps and kill
        // the entire rebuild. Same exclusion as collectSubpaths.
        if (IncrementalBundler.CONFIG_FILE_RE.test(change.path)) continue;
        // Metro parity: only files reachable from the entry are modules. A
        // changed file that is neither already in the graph nor a JS/TS
        // source (a saved eas.json, an npm-rewritten package-lock.json, a
        // README) must not be pushed through the transformer -- it fails
        // with a bogus parse error ("/eas.json: Unexpected token") and
        // kills the whole rebuild for an edit that never touched the app.
        // An imported JSON stays covered: it is in the graph, so it is
        // reprocessed when it changes.
        if (
          this.moduleMap[change.path] === undefined &&
          !IncrementalBundler.SOURCE_FILE_RE.test(change.path)
        ) {
          continue;
        }
        // The same goes for a source file nothing imports: a Node
        // script the agent wrote next to the app (scripts/check.mjs with
        // `import { readFileSync } from "node:fs"`) failed the whole rebuild
        // with 'Unable to resolve "node:fs"' (Rip Yours, 2026-11-18), though
        // Metro never bundles it. A file that does belong still gets in: a new
        // route through the regenerated /__expo_ctx.js (applyRouteStructureChanges),
        // a new import through its importer (Phase 2 walks new local deps, and
        // Phase 1b re-processes importers of a stub). A file already in the
        // module map -- a module, or the stub of one that was missing -- is
        // reprocessed as before. (Created or updated alike: a script saved
        // twice is still not part of the app.)
        if (this.moduleMap[change.path] === undefined) {
          continue;
        }
        // Create or update: only reprocess the changed file itself.
        // Dependents don't need re-transformation -- the HMR runtime
        // handles re-execution by walking accept boundaries.
        this.cache.invalidateModule(change.path);
        filesToReprocess.add(change.path);
      }
    }

    // Phase 1b: a created file may be what a stubbed import was waiting for.
    // Re-process the importers of stubs that are not themselves the created
    // path (those are replaced directly by reprocessing the new file) and that
    // now resolve. Only importers with a missing dependency are touched.
    if (this.stubImporters.size > 0 && changes.some((c) => c.type !== "delete")) {
      for (const [stubId, importers] of [...this.stubImporters]) {
        if (this.fs.exists(stubId)) {
          // Stub keyed by a real path: the created file replaces it in place.
          this.stubImporters.delete(stubId);
          continue;
        }
        let resolvedAny = false;
        for (const importer of importers) {
          if (!this.fs.exists(importer)) {
            importers.delete(importer);
            continue;
          }
          if (this.makeResolveTarget(importer)(stubId) === null) continue;
          this.cache.invalidateModule(importer);
          filesToReprocess.add(importer);
          importers.delete(importer);
          resolvedAny = true;
        }
        if (importers.size === 0) {
          this.stubImporters.delete(stubId);
          if (resolvedAny) {
            delete this.moduleMap[stubId];
            delete this.sourceMapMap[stubId];
          }
        }
      }
    }

    // What a failed rebuild left unsent (see `undelivered`) goes after this batch's own files. A
    // file that exists is processed again, from the cache when it has not changed since; a stub
    // for a missing one is sent as it is.
    const carried = new Set<string>();
    for (const id of this.undelivered) {
      if (filesToReprocess.has(id)) continue;
      if (this.fs.exists(id)) {
        carried.add(id);
        filesToReprocess.add(id);
      } else if (this.moduleMap[id] !== undefined) {
        rebuiltModules.push(id);
      }
    }

    // Phase 2: Reprocess each affected file
    let unreachable: Set<string> | null = null;
    for (const filePath of filesToReprocess) {
      if (!this.fs.exists(filePath)) continue;
      // A carried file the entry no longer reaches is on its way out (Phase 4 drops it).
      // Processing it could only fail the rebuild again, for good if it is the file that was
      // broken. Reachability, not "has an importer": a broken file whose only importer is itself
      // cut off still has that importer in the graph. Carried files come after this batch's own,
      // so the batch's import changes are in the graph by the time this is computed.
      if (carried.has(filePath) && filePath !== this.entryFile) {
        unreachable ??= this.graph.findOrphans(this.entryFile);
        if (unreachable.has(filePath)) continue;
      }

      const { localDeps, npmDeps } = this.processFile(filePath);
      rebuiltModules.push(filePath);

      for (const dep of npmDeps) {
        npmPackagesNeeded.add(dep);
      }

      // Walk any new local deps that aren't yet in the graph.
      // Include ALL transitive deps in rebuiltModules so they appear in the
      // HMR updatedModules payload. Previously only the direct dep was pushed,
      // so transitive deps (e.g. barrel re-exports) were missing from HMR.
      for (const dep of localDeps) {
        if (!this.fs.exists(dep)) {
          // Missing, so it gets the throwing stub and the HMR payload defines
          // the id the module references (see stubMissingModule). That holds
          // for a file deleted in THIS batch too: the importer still requires
          // it (its source didn't change, so processFile served the cached
          // code), and skipping the stub left the bundle referencing an id it
          // never defines. The device threw 'Requiring unknown module "107"'
          // (a paid project, 2026-11-19: the owner deleted a hook's import target). The
          // stub replaces the delete, so the payload doesn't carry both.
          const deleted = removedModules.indexOf(dep);
          if (deleted !== -1) removedModules.splice(deleted, 1);
          this.stubMissingModule(dep, filePath);
          if (!rebuiltModules.includes(dep)) rebuiltModules.push(dep);
        } else if (!this.graph.hasModule(dep)) {
          const walked = this.walkDeps(dep, npmPackagesNeeded);
          for (const w of walked) {
            rebuiltModules.push(w);
          }
        }
      }
    }

    // Process module aliases for incremental rebuilds
    const aliases = this.getModuleAliases();
    for (const [from, to] of Object.entries(aliases)) {
      npmPackagesNeeded.delete(from);
      npmPackagesNeeded.add(to);
    }

    // Collect shims
    const shims = this.getShimModules();
    for (const name of Object.keys(shims)) {
      npmPackagesNeeded.delete(name);
    }

    // Ensure react-refresh/runtime stays in the module map
    if (this.config.hmr?.reactRefresh) {
      npmPackagesNeeded.add("react-refresh/runtime");
    }

    // Phase 3: Fetch any new npm packages + transitive deps. Alias stubs and
    // shims go in FIRST so requires inside shim code (e.g. the web
    // react-native shim's require of react-native-web) are visible to the
    // transitive scan and get fetched.
    await this.fetchNpmPackages(npmPackagesNeeded);
    for (const [from, to] of Object.entries(aliases)) {
      this.moduleMap[from] = 'module.exports = require("' + to + '");';
    }
    for (const [name, code] of Object.entries(shims)) {
      this.moduleMap[name] = code;
    }
    const skipNames = new Set([...Object.keys(aliases), ...Object.keys(shims)]);
    let newDeps = this.findTransitiveNpmDeps(skipNames);
    while (newDeps.size > 0) {
      await this.fetchNpmPackages(newDeps);
      newDeps = this.findTransitiveNpmDeps(skipNames);
    }
    // Native: a newly used package (react-native-webview, already declared, first imported by this
    // change) required react-native internals the combined bundle doesn't have. Fetched one by one
    // above they are second copies of RN's singletons, so the device gets "Cannot read property
    // 'WebView' of undefined" (LifeOS, 2026-12-08). A full build folds them into the combined bundle.
    if (this.nativePlatform() && this.nativeInternalsToCombine().length) {
      return this.build(this.entryFile);
    }
    await this.applyOverrideModules(skipNames);

    // Phase 4: Orphan cleanup
    const orphans = this.graph.findOrphans(this.entryFile);
    for (const orphan of orphans) {
      // Never evict the entry module. findOrphans() walks down from the entry
      // so it shouldn't return it, but guard explicitly: dropping the entry
      // would emit a bundle that boots into "Module not found: <entry>".
      if (orphan === this.entryFile) continue;
      this.graph.removeModule(orphan);
      this.cache.invalidateModule(orphan);
      delete this.moduleMap[orphan];
      delete this.sourceMapMap[orphan];
      removedModules.push(orphan);
    }

    // Safety net: if the entry fell out of the module map during this rebuild
    // (e.g. it was never re-processed after a VFS reset, or a synthetic entry
    // wasn't re-injected), don't ship a bundle that can't boot. A fresh full
    // build re-walks from the entry and re-includes it; build() throws with a
    // clear message if even that can't find the entry on the VFS.
    if (this.moduleMap[this.entryFile] === undefined) {
      return this.build(this.entryFile);
    }

    // Phase 5: Emit result
    const bundle = this.emitBundle();
    const buildTime = performance.now() - startTime;

    // Build HMR update
    let hmrUpdate: HmrUpdate | null = null;
    const hmrEnabled = this.config.hmr?.enabled ?? false;

    if (hmrEnabled && rebuiltModules.length > 0) {
      const entryChanged = rebuiltModules.includes(this.entryFile);
      if (entryChanged) {
        hmrUpdate = {
          updatedModules: {},
          removedModules,
          requiresReload: true,
          reloadReason: "Entry file changed",
        };
      } else {
        const updatedModules: Record<string, string> = {};
        // Metro-format consumers (the native /hot server) wrap module bodies
        // themselves via emitMetroModule -- give them RAW bodies. Web gets the
        // historical decorations for the new Function eval path.
        const metroFormat = this.config.output?.format === "metro";
        // new Function('module','exports','require', code) wraps with:
        //   function anonymous(module,exports,require\n) {\n<code>\n}
        // That's 2 extra lines before code starts
        const NEW_FUNCTION_LINES = 2;
        for (const id of rebuiltModules) {
          if (this.moduleMap[id] !== undefined) {
            let code = this.moduleMap[id];
            if (!metroFormat) {
              // Append per-module inline source map for HMR
              const sm = this.sourceMapMap[id];
              if (sm) {
                const sourceContent = this.fs.read(id);
                if (sourceContent) {
                  code +=
                    "\n" +
                    inlineSourceMap({
                      version: 3,
                      sources: [id],
                      sourcesContent: [sourceContent],
                      names: sm.names || [],
                      mappings: ";".repeat(NEW_FUNCTION_LINES) + sm.mappings,
                    });
                }
              }
              code += "\n//# sourceURL=" + id;
            }
            updatedModules[id] = code;
          }
        }
        // Inject npm packages that are new since the last bundle the iframe loaded.
        // The HMR runtime's Phase 3 (module factory replacement) will add them to
        // `modules` before re-executing changed files, preventing "Module not found"
        // when a newly-generated component imports a package for the first time.
        // "New" = not in the module map before this rebuild. Not the npm set
        // collected above (npmPackagesNeeded): it leaves out the "<name>__original" copies on purpose (they
        // must never be fetched), so each one looked new on every rebuild and
        // went out in every update; the preview found no accept boundary for
        // it and every artboard did a full reload on each save (Biomed Family,
        // expo-sensors, 2026-12-14).
        for (const [id, code] of Object.entries(this.moduleMap)) {
          if (this.resolver.isNpmPackage(id) && !preRebuildIds.has(id)) {
            updatedModules[id] = code;
          }
        }

        hmrUpdate = {
          updatedModules,
          removedModules,
          requiresReload: false,
          reverseDepsMap: this.graph.getReverseDepsMap(),
          addedModules: Object.keys(updatedModules).filter((id) => !preRebuildIds.has(id)),
        };
      }
    }

    return {
      bundle,
      hmrUpdate,
      type: "incremental",
      rebuiltModules,
      removedModules,
      buildTime,
    };
  }

  /** Update the virtual filesystem */
  updateFS(fs: VirtualFS): void {
    this.fs = fs;
    const paths = IncrementalBundler.readTsconfigPaths(fs);
    this.resolver = new Resolver(fs, { ...this.config.resolver, ...(paths && { paths }) });
  }
}
