// In anonymous mode (no expoGo.developer, iOS hosted previews) expo-asset can't map a
// dev-server asset to this server and falls back to Expo's CDN, so every require()d image was
// blank on iOS. The dev client makes asset locations absolute on this server's origin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NATIVE_DEV_CLIENT_SOURCE } from '../dist/bundler/native-dev-client.js';

function run({ developer }) {
  const g = globalThis;
  class FakeSocket {
    constructor(url) {
      this.url = url;
    }
    send() {}
    close() {}
  }
  const registered = [];
  const registry = {
    registerAsset(asset) {
      registered.push(asset);
      return registered.length;
    },
    getAssetByID: (id) => registered[id - 1],
  };
  const expoGo = developer ? { debuggerHost: 'abc.rapidnative.dev', developer: { tool: 'rnrun' } } : { debuggerHost: 'abc.rapidnative.dev' };
  const scriptURL = 'https://abc.rapidnative.dev/index.bundle?platform=ios&dev=true&rnrunClient=tok';
  g.WebSocket = FakeSocket;
  g.expo = { modules: { ExponentConstants: { manifest: { launchAsset: { key: 'k', url: scriptURL }, extra: { expoGo } } } } };
  const RN = {
    AssetRegistry: registry,
    Platform: { OS: 'ios' },
    NativeModules: { SourceCode: { getConstants: () => ({ scriptURL }) } },
    DevSettings: { reload() {} },
    Alert: { alert() {} },
  };
  try {
    new Function('require', NATIVE_DEV_CLIENT_SOURCE)((m) => (m === 'react-native' ? RN : null));
    // An asset module, as browser-metro emits it, after the dev client has run.
    registry.registerAsset({ __packager_asset: true, name: 'logo', type: 'png', hash: 'h', httpServerLocation: '/assets/assets', scales: [1] });
    registry.registerAsset({ __packager_asset: true, name: 'cdn', type: 'png', hash: 'h2', httpServerLocation: 'https://cdn.example/x', scales: [1] });
    return registered;
  } finally {
    for (const k of ['__rnrunDevClient', 'expo', 'WebSocket']) delete g[k];
  }
}

test('anonymous mode: asset locations become absolute on the preview origin', () => {
  const [logo, cdn] = run({ developer: false });
  assert.equal(logo.httpServerLocation, 'https://abc.rapidnative.dev/assets/assets');
  assert.equal(logo.name, 'logo');
  assert.equal(cdn.httpServerLocation, 'https://cdn.example/x', 'an absolute location is left alone');
});

test('dev-server mode (Android, local): asset locations stay relative', () => {
  const [logo] = run({ developer: true });
  assert.equal(logo.httpServerLocation, '/assets/assets');
});

// React Native's own resolver (Libraries/Image/resolveAssetSource + AssetSourceResolver, 0.88): custom
// transformers first, then `serverUrl + httpServerLocation (leading "/" dropped) + /name@Nx.type?...`. With
// the absolute location above and no expo-asset transformer installed (an app that never loads expo-asset),
// that gave https://abc.rapidnative.dev/https://abc.rapidnative.dev/assets/... and a 404: every <Image
// source={require(...)}> was blank on an iPhone preview (2026-12-04).
function fakeResolveAssetSource(registry, serverUrl) {
  const transformers = [];
  const fromSource = (asset) => (uri) => ({ __packager_asset: true, width: asset.width, height: asset.height, uri, scale: 1 });
  function resolveAssetSource(id) {
    const asset = registry.getAssetByID(id);
    const resolver = { asset, serverUrl, fromSource: fromSource(asset) };
    for (const t of transformers) {
      const out = t(resolver);
      if (out != null) return out;
    }
    const base = asset.httpServerLocation[0] === '/' ? asset.httpServerLocation.slice(1) : asset.httpServerLocation;
    return resolver.fromSource(`${serverUrl}${base}/${asset.name}.${asset.type}?platform=ios&hash=${asset.hash}`);
  }
  resolveAssetSource.addCustomSourceTransformer = (t) => transformers.push(t);
  resolveAssetSource.setCustomSourceTransformer = (t) => transformers.splice(0, transformers.length, t);
  resolveAssetSource.pickScale = () => 1;
  return resolveAssetSource;
}

function runWithImage({ developer, expoAssetLoaded = false }) {
  const g = globalThis;
  class FakeSocket { constructor(url) { this.url = url; } send() {} close() {} }
  const registered = [];
  const registry = { registerAsset(a) { registered.push(a); return registered.length; }, getAssetByID: (id) => registered[id - 1] };
  const expoGo = developer ? { debuggerHost: 'abc.rapidnative.dev', developer: { tool: 'rnrun' } } : { debuggerHost: 'abc.rapidnative.dev' };
  const scriptURL = 'https://abc.rapidnative.dev/index.bundle?platform=ios&dev=true&rnrunClient=tok';
  const resolveAssetSource = fakeResolveAssetSource(registry, 'https://abc.rapidnative.dev/');
  g.WebSocket = FakeSocket;
  g.expo = { modules: { ExponentConstants: { manifest: { launchAsset: { key: 'k', url: scriptURL }, extra: { expoGo } } } } };
  const RN = {
    AssetRegistry: registry,
    Image: { resolveAssetSource },
    PixelRatio: { get: () => 3 },
    Platform: { OS: 'ios' },
    NativeModules: { SourceCode: { getConstants: () => ({ scriptURL }) } },
    DevSettings: { reload() {} },
    Alert: { alert() {} },
  };
  try {
    new Function('require', NATIVE_DEV_CLIENT_SOURCE)((m) => (m === 'react-native' ? RN : null));
    const id = registry.registerAsset({ __packager_asset: true, name: 'icon', type: 'png', hash: 'h', httpServerLocation: '/assets/assets/images', scales: [1], width: 10, height: 10 });
    // expo-asset, when an app loads it, replaces every transformer with its own (Asset.fx.js).
    if (expoAssetLoaded) resolveAssetSource.setCustomSourceTransformer((r) => r.fromSource('expo-asset:' + r.asset.httpServerLocation));
    return resolveAssetSource(id);
  } finally {
    for (const k of ['__rnrunDevClient', 'expo', 'WebSocket']) delete g[k];
  }
}

test('anonymous mode: React Native resolves a bundled image to one URL on the preview origin (no expo-asset)', () => {
  const src = runWithImage({ developer: false });
  assert.equal(src.uri, 'https://abc.rapidnative.dev/assets/assets/images/icon.png?platform=ios&hash=h');
});

test('anonymous mode: once expo-asset loads, its transformer takes over as before', () => {
  const src = runWithImage({ developer: false, expoAssetLoaded: true });
  assert.equal(src.uri, 'expo-asset:https://abc.rapidnative.dev/assets/assets/images');
});

test('dev-server mode: React Native resolves as it always did (no transformer added)', () => {
  const src = runWithImage({ developer: true });
  assert.equal(src.uri, 'https://abc.rapidnative.dev/assets/assets/images/icon.png?platform=ios&hash=h');
});
