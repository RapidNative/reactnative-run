import { test } from "node:test";
import assert from "node:assert/strict";
import { IncrementalBundler, VirtualFS, typescriptTransformer } from "../dist/index.js";

// LifeOS (2026-12-08): a turn added a YouTube embed that loads react-native-webview. The package was
// declared from the start (every scaffold has it) but no file had imported it. The phone showed
// "Cannot read property 'WebView' of undefined" and "property is not writable", and still did after
// a reload; a fresh server was fine. react-native-webview requires react-native internals
// (BatchedBridge, EventEmitter, codegenNativeCommands). Unless they are built together with
// react-native (the combined second prefetch), the phone runs a second copy of RN's singletons.
//  - the incremental rebuild fetched those internals one by one (second copies);
//  - the next full build skipped the combined second prefetch: it ran once per bundler, and the
//    first build had used it for other packages.

const pkgJson = (deps) => ({ content: JSON.stringify({ name: "t", version: "1.0.0", main: "index.js", dependencies: deps }), isExternal: false });
const DEPS = { base: "1.0.0", "lib-a": "1.0.0", "lib-b": "1.0.0" };

function setup() {
  const requests = [];
  const singles = [];
  // Each lib needs one internal of the base package, which only a combined build shares.
  const code = {
    base: "module.exports = { base: true };",
    "lib-a": 'module.exports = require("base/internal-a");',
    "lib-b": 'module.exports = require("base/internal-b");',
  };
  const fakeFetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/bundle-deps")) {
      if ((init?.method ?? "GET").toUpperCase() !== "POST") return new Response("// Not found", { status: 404 });
      const { dependencies, subpaths } = JSON.parse(init.body);
      requests.push(subpaths);
      const names = [...Object.keys(dependencies), ...subpaths.filter((s) => s.startsWith("base/"))];
      const manifest = Object.fromEntries(names.map((n) => [n, "1.0.0"]));
      let body = `// @dep-bundle x\n// @dep-manifest ${JSON.stringify(manifest)}\n`;
      for (const n of names) body += `// @dep-start ${n}\n${code[n] ?? `module.exports = "SHARED ${n}";`}\n// @dep-end ${n}\n`;
      return new Response(body, { status: 200 });
    }
    singles.push(u);
    return new Response(`module.exports = "SEPARATE COPY";`, { status: 200 });
  };
  const vfs = new VirtualFS({
    "/package.json": pkgJson(DEPS),
    "/index.js": { content: 'require("lib-a");', isExternal: false },
  });
  const bundler = new IncrementalBundler(vfs, {
    resolver: { sourceExts: ["ts", "tsx", "js", "jsx"] },
    transformer: typescriptTransformer,
    platform: "android",
    server: { packageServerUrl: "http://fake.test", fetch: fakeFetch },
  });
  return { bundler, vfs, requests, singles };
}

const usesSharedB = (out) => out.bundle.includes("SHARED base/internal-b") && !out.bundle.includes("SEPARATE COPY");

test("native: a declared package first imported by a live change gets its internals combine-built", async () => {
  const { bundler, vfs, requests } = setup();
  const first = await bundler.build("/index.js");
  assert.ok(first.bundle.includes("SHARED base/internal-a"), "first build: lib-a's internal is shared");

  // The agent's new file imports lib-b (react-native-webview in LifeOS).
  vfs.write("/index.js", 'require("lib-a"); require("lib-b");');
  const live = await bundler.rebuild([{ path: "/index.js", type: "update" }]);
  assert.ok(requests.some((s) => s.includes("base/internal-b")), "lib-b's internal is requested combined");
  assert.ok(usesSharedB(live), "the live update uses the shared internal, not a separate copy");
});

test("native: the next full build (a reload) also combines internals the first build never saw", async () => {
  const { bundler, vfs } = setup();
  await bundler.build("/index.js");
  vfs.write("/index.js", 'require("lib-a"); require("lib-b");');
  const reload = await bundler.build("/index.js");
  assert.ok(usesSharedB(reload));
});

test("native: a rebuild that brings no new internal makes no dependency-bundle request", async () => {
  const { bundler, vfs, requests } = setup();
  await bundler.build("/index.js");
  const before = requests.length;
  vfs.write("/index.js", 'require("lib-a"); // edited');
  await bundler.rebuild([{ path: "/index.js", type: "update" }]);
  assert.equal(requests.length, before);
});
