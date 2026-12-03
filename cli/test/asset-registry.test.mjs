// One asset registry for bundled images (asset-registry.ts).
//
// 2026-12-03: every require()d image in a hosted iPhone preview rendered blank. The bundle had TWO
// asset registries: asset modules registered through `@react-native/assets-registry/registry`,
// which the package server had built inside a dependency batch as a pre-0.87 copy with its own
// `assets` array, while react-native 0.88's Image (resolveAssetSource) reads react-native's private
// registry (RN.AssetRegistry). So the id an asset module returned resolved to nothing, and the dev
// client's anonymous-mode fix (absolute asset URLs, see anonymous-asset-urls.test.mjs) wrapped a
// registry no asset ever went through.
//
// These build a real native bundle through BundlerSession against a fake package server that
// serves exactly that pair, run it, and look the asset up the way Image and expo-asset do.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as vm from 'node:vm';
import { scanProject } from '../dist/project/scan.js';
import { BundlerSession } from '../dist/bundler/session.js';

const SERVER = 'https://abc.rapidnative.dev';
const SCRIPT_URL = SERVER + '/index.bundle?platform=ios&dev=true&rnrunClient=tok';

// A minimal metro-runtime: __d registers, __r runs once (a cycle gets the partial exports, as in Metro).
const PRELUDE = `
var __mods = {};
function __d(factory, id, deps, name) { __mods[id] = { factory: factory, deps: deps, name: name, module: null }; }
function __r(id) {
  var m = __mods[id];
  if (!m) throw new Error('unknown module ' + id);
  if (m.module) return m.module.exports;
  m.module = { exports: {} };
  m.factory(global, __r, null, null, m.module, m.module.exports, m.deps);
  return m.module.exports;
}
`;

const RN_COMMON = `
  Platform: { OS: "ios" },
  NativeModules: { SourceCode: { getConstants: function () { return { scriptURL: globalThis.__TEST_SCRIPT_URL__ }; } } },
  DevSettings: { reload: function () {} },
  Alert: { alert: function () {} }
`;

// react-native 0.88 as the package server builds it: a private registry that Image reads.
const RN_PRIVATE_REGISTRY = `
var assets = [];
var AssetRegistry = {
  registerAsset: function (asset) { return assets.push(asset); },
  getAssetByID: function (id) { return assets[id - 1]; }
};
module.exports = {
  get AssetRegistry() { return AssetRegistry; },
  Image: { resolveAssetSource: function (id) { return AssetRegistry.getAssetByID(id) || null; } },
  ${RN_COMMON}
};
`;

// react-native <= 0.86: RN.AssetRegistry IS @react-native/assets-registry/registry (left external).
const RN_PACKAGE_REGISTRY = `
module.exports = {
  get AssetRegistry() { return require("@react-native/assets-registry/registry"); },
  Image: { resolveAssetSource: function (id) { return require("@react-native/assets-registry/registry").getAssetByID(id) || null; } },
  ${RN_COMMON}
};
`;


// The live preview's copy of the package: a real implementation with its own array.
const OWN_ARRAY_REGISTRY = `
var assets = [];
module.exports = {
  registerAsset: function (asset) { return assets.push(asset); },
  getAssetByID: function (id) { return assets[id - 1]; }
};
`;

// expo-asset reads the package, never react-native.
const EXPO_ASSET_LIKE = `
var registry = require("@react-native/assets-registry/registry");
module.exports = { lookup: function (id) { return registry.getAssetByID(id) || null; } };
`;

function fakeFetch(rnBody) {
  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.startsWith('/bundle-deps')) return new Response('no', { status: init?.method === 'POST' ? 500 : 404 });
    const spec = decodeURIComponent(url.pathname.replace(/^\/pkg\//, ''));
    let body = 'module.exports = {};';
    if (/^react-native@[^/]+$/.test(spec)) body = rnBody;
    else if (/^@react-native\/assets-registry@[^/]+\/registry$/.test(spec)) body = OWN_ARRAY_REGISTRY;
    else if (/^fake-expo-asset@[^/]+$/.test(spec)) body = EXPO_ASSET_LIKE;
    return new Response(body, { status: 200 });
  };
}

let root;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnrun-asset-registry-'));
  process.env.RNRUN_NO_BUNDLE_CACHE = '1';
});
after(() => {
  delete process.env.RNRUN_NO_BUNDLE_CACHE;
  fs.rmSync(root, { recursive: true, force: true });
});

async function buildAndRun({ rn, anonymous }) {
  const dir = fs.mkdtempSync(path.join(root, 'app-'));
  fs.mkdirSync(path.join(dir, 'assets'));
  // A 1x1 PNG.
  fs.writeFileSync(
    path.join(dir, 'assets/logo.png'),
    Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex'),
  );
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'app', main: 'index.js', dependencies: { 'react-native': '0.88.0', 'fake-expo-asset': '1.0.0' } }),
  );
  fs.writeFileSync(
    path.join(dir, 'index.js'),
    'var RN = require("react-native");\n' +
      'var expoAsset = require("fake-expo-asset");\n' +
      'var logo = require("./assets/logo.png");\n' +
      'globalThis.__RESULT__ = { id: logo, image: RN.Image.resolveAssetSource(logo), expoAsset: expoAsset.lookup(logo) };\n',
  );
  const { files } = scanProject(dir);
  const session = new BundlerSession(files, {
    packageServerUrl: 'http://pkg.test',
    env: {},
    platform: 'ios',
    assetPublicPath: '/__bm_assets',
    metroPrelude: PRELUDE,
    toolVersions: 'test',
    fetch: fakeFetch(rn),
    warn: () => {},
  });
  assert.equal(await session.build(), true, 'the bundle builds');
  const bundle = session.getBundle();
  assert.ok(bundle, 'there is a bundle');

  const expoGo = anonymous ? { debuggerHost: 'abc.rapidnative.dev' } : { debuggerHost: 'abc.rapidnative.dev', developer: { tool: 'rnrun' } };
  const context = {
    __TEST_SCRIPT_URL__: SCRIPT_URL,
    WebSocket: class { send() {} close() {} },
    setTimeout: () => 0,
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    expo: { modules: { ExponentConstants: { manifest: { launchAsset: { key: 'k', url: SCRIPT_URL }, extra: { expoGo } } } } },
  };
  context.globalThis = context;
  vm.runInNewContext(bundle, context);
  return context.__RESULT__;
}

test('react-native with its own registry + a package copy with its own array: Image finds the asset', async () => {
  const r = await buildAndRun({ rn: RN_PRIVATE_REGISTRY, anonymous: false });
  assert.ok(r.image, "react-native's resolveAssetSource finds the asset module's id");
  assert.equal(r.image.name, 'logo');
  assert.equal(r.image.httpServerLocation, '/assets/assets', 'a dev-server (Android, local) bundle keeps relative locations');
  assert.equal(r.expoAsset, r.image, 'expo-asset sees the very same asset');
});

test('anonymous mode (iOS hosted previews): the asset is found AND its location is absolute on the preview origin', async () => {
  const r = await buildAndRun({ rn: RN_PRIVATE_REGISTRY, anonymous: true });
  assert.ok(r.image, "react-native's resolveAssetSource finds the asset");
  assert.equal(r.image.httpServerLocation, SERVER + '/assets/assets');
  assert.equal(r.expoAsset && r.expoAsset.httpServerLocation, SERVER + '/assets/assets');
});

test('react-native that reads the package itself (<= 0.86): no recursion, one registry, absolute in anonymous mode', async () => {
  const dev = await buildAndRun({ rn: RN_PACKAGE_REGISTRY, anonymous: false });
  assert.ok(dev.image);
  assert.equal(dev.image.httpServerLocation, '/assets/assets');
  assert.equal(dev.expoAsset, dev.image);
  const anon = await buildAndRun({ rn: RN_PACKAGE_REGISTRY, anonymous: true });
  assert.ok(anon.image);
  assert.equal(anon.image.httpServerLocation, SERVER + '/assets/assets');
  assert.equal(anon.expoAsset, anon.image);
});
