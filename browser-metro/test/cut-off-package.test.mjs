import { test } from "node:test";
import assert from "node:assert";
import { IncrementalBundler, VirtualFS, typescriptTransformer } from "../dist/index.js";

// A 200 from the package server can carry a body that stops part way: a
// caching proxy that speaks HTTP/1.0 upstream stores whatever arrived before
// the connection dropped, and fetch decodes a compressed stream that ends early
// without throwing. In production a dependency bundle cut to 258KB of 32MB
// parsed as 16 of its 120 packages with no warning, the rest were fetched
// singly, and a cut single package went into the device bundle: Expo Go
// answered "Compiling JS failed: ')' expected". Part of a response is never
// bundled.

const LAST_LINE = 'if (typeof __module !== "undefined") { module.exports = __module; }';
const WHOLE_PKG = `// Bundled: some-lib@1.0.0\n// @externals {}\nvar __module = (() => { return { marker: "WHOLE_SINGLE" }; })();\n${LAST_LINE}\n`;
// What actually arrived for react-native's InitializeCore: cut inside a call.
const CUT_PKG = `// Bundled: some-lib@1.0.0\n// @externals {}\nvar __module = (() => { var path = []; path.push(nativeKey`;
const WHOLE_DEPS = `// @dep-bundle abc\n// @dep-manifest {"some-lib":"1.0.0"}\n// @dep-count 1\n// @dep-start some-lib\nvar __module = { marker: "WHOLE_COMBINED" };\n${LAST_LINE}\n// @dep-end some-lib\n`;
const CUT_DEPS = `// @dep-bundle abc\n// @dep-manifest {"some-lib":"1.0.0"}\n// @dep-count 1\n// @dep-start some-lib\nvar __module = { marker: "WHOLE_COMB`;

const FILES = {
  "/package.json": {
    content: JSON.stringify({ name: "t", version: "1.0.0", main: "index.js", dependencies: { "some-lib": "1.0.0" } }),
    isExternal: false,
  },
  "/index.js": { content: 'module.exports = require("some-lib");', isExternal: false },
};

function bundlerWith({ get, post, pkg }) {
  const calls = { get: 0, post: 0, pkg: 0 };
  const js = (body, status = 200) => new Response(body, { status, headers: { "content-type": "application/javascript" } });
  const fakeFetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/bundle-deps")) {
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        calls.post++;
        return js(...post);
      }
      calls.get++;
      return js(...get);
    }
    calls.pkg++;
    return js(...pkg);
  };
  const bundler = new IncrementalBundler(new VirtualFS(structuredClone(FILES)), {
    resolver: { sourceExts: ["ts", "tsx", "js", "jsx"] },
    transformer: typescriptTransformer,
    server: { packageServerUrl: "http://fake.test", fetch: fakeFetch },
  });
  return { bundler, calls };
}

const bundleText = (result) => (typeof result === "string" ? result : (result.bundle ?? result.code ?? JSON.stringify(result)));

test("a cut-off dependency bundle (200) is not used: the bundler asks for the whole one", async () => {
  const { bundler, calls } = bundlerWith({ get: [CUT_DEPS], post: [WHOLE_DEPS], pkg: [WHOLE_PKG] });
  const out = bundleText(await bundler.build("/index.js"));
  assert.strictEqual(calls.post, 1, "the cut-off GET is treated as a miss, so the bundle is requested by POST");
  assert.ok(out.includes("WHOLE_COMBINED"), "the package comes from the whole dependency bundle");
  assert.strictEqual(calls.pkg, 0, "no package is fetched singly");
});

test("a cut-off single package (200) fails the build instead of going into the bundle", async () => {
  const { bundler } = bundlerWith({ get: ["// Not found", 404], post: ["build failed", 500], pkg: [CUT_PKG] });
  await assert.rejects(
    () => bundler.build("/index.js"),
    (err) => {
      assert.match(String(err?.message ?? err), /some-lib/);
      assert.match(String(err?.message ?? err), /cut off/);
      return true;
    }
  );
});

test("whole responses still build", async () => {
  const { bundler, calls } = bundlerWith({ get: ["// Not found", 404], post: ["build failed", 500], pkg: [WHOLE_PKG] });
  const out = bundleText(await bundler.build("/index.js"));
  assert.ok(out.includes("WHOLE_SINGLE"));
  assert.strictEqual(calls.pkg, 1);
});
