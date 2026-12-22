import { test } from "node:test";
import assert from "node:assert";
import vm from "node:vm";
import { createExpoWebShimsPlugin } from "../dist/plugins/expo-web-shims.js";

// react-native-web's Image has no resolveAssetSource. An app that prefetches
// its bundled images on launch,
//   const uri = Image.resolveAssetSource(require('../assets/emblem.png'))?.uri;
// works on a phone and threw "Cannot read properties of undefined (reading
// 'call')" from its root layout in the web preview: every screen was blank.
// Run the react-native shim against a stub rnw and check Image answers.
function loadShim(rnwStub) {
  const src = createExpoWebShimsPlugin().shimModules()["react-native"];
  const module = { exports: {} };
  const ctx = vm.createContext({
    module,
    require: (name) => {
      if (name === "react-native-web") return rnwStub;
      throw new Error(`unexpected require: ${name}`);
    },
    console: { info() {}, error() {} },
    Proxy,
    Reflect,
  });
  vm.runInContext(src, ctx);
  return module.exports;
}

const stubRnw = (image) => ({ Image: image, Alert: { alert() {} }, Appearance: { getColorScheme: () => "light" } });

test("Image.resolveAssetSource returns the uri of an imported image", () => {
  const RN = loadShim(stubRnw({ prefetch() {} }));
  assert.equal(typeof RN.Image.resolveAssetSource, "function");
  assert.equal(RN.Image.resolveAssetSource({ uri: "blob:http://x/1" })?.uri, "blob:http://x/1");
  assert.equal(RN.Image.resolveAssetSource("/assets/emblem.png")?.uri, "/assets/emblem.png");
  assert.equal(RN.Image.resolveAssetSource({ default: { uri: "/a.png" } })?.uri, "/a.png");
  assert.equal(typeof RN.Image.prefetch, "function", "the other statics are untouched");
});

test("a source object comes back as it is, as React Native returns it", () => {
  const RN = loadShim(stubRnw({}));
  const remote = { uri: "https://x.test/a.png", width: 40, height: 20, headers: { a: "b" } };
  assert.equal(RN.Image.resolveAssetSource(remote), remote);
  const set = [{ uri: "/a.png", scale: 1 }, { uri: "/a@2x.png", scale: 2 }];
  assert.equal(RN.Image.resolveAssetSource(set), set);
  const empty = {};
  assert.equal(RN.Image.resolveAssetSource(empty), empty, "no uri: still the object, so .uri is undefined, not a throw");
});

test("a bundled image (a path string here) is { uri, scale: 1 }", () => {
  const RN = loadShim(stubRnw({}));
  assert.deepEqual({ ...RN.Image.resolveAssetSource("/assets/emblem.png") }, { uri: "/assets/emblem.png", scale: 1 });
  assert.deepEqual({ ...RN.Image.resolveAssetSource({ default: "/assets/emblem.png" }) }, { uri: "/assets/emblem.png", scale: 1 });
});

test("nothing to resolve is null, never a throw", () => {
  const RN = loadShim(stubRnw({}));
  for (const v of [null, undefined, 7]) assert.equal(RN.Image.resolveAssetSource(v), null);
});

test("a resolveAssetSource that react-native-web provides is left alone", () => {
  const own = () => "own";
  const RN = loadShim(stubRnw({ resolveAssetSource: own }));
  assert.equal(RN.Image.resolveAssetSource, own);
});

test("a frozen Image does not break the shim", () => {
  const RN = loadShim(stubRnw(Object.freeze({ prefetch() {} })));
  assert.equal(typeof RN.Alert.prompt, "function");
});
