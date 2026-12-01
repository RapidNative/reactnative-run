// Expo's metro-runtime sets `window.location` on a phone only when the bundle itself was loaded
// over HTTP. In anonymous mode (iOS hosted previews) Expo Go runs the bundle from a file in its
// cache, so `window.location` stayed undefined and anything that reads it crashed: expo-router's
// sitemap screen does `window.location.origin` ("Cannot read property 'origin' of undefined").
// The dev client knows the server the bundle came from and sets it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NATIVE_DEV_CLIENT_SOURCE } from '../dist/bundler/native-dev-client.js';

const SERVER = 'https://abc.rapidnative.dev';
const BUNDLE = SERVER + '/index.bundle?platform=ios&dev=true&rnrunClient=tok';

function run({ scriptURL, location, routerOrigin } = {}) {
  const g = globalThis;
  class FakeSocket {
    send() {}
    close() {}
  }
  const hadLocation = Object.getOwnPropertyDescriptor(g, 'location');
  if (hadLocation) delete g.location;
  if (location) g.location = location;
  g.WebSocket = FakeSocket;
  const extra = { expoGo: { debuggerHost: 'abc.rapidnative.dev' } };
  if (routerOrigin !== undefined) extra.expoClient = { extra: { router: { origin: routerOrigin } } };
  g.expo = { modules: { ExponentConstants: { manifest: { launchAsset: { key: 'k', url: BUNDLE }, extra } } } };
  const RN = {
    AssetRegistry: { registerAsset() {} },
    Platform: { OS: 'ios' },
    NativeModules: { SourceCode: { getConstants: () => ({ scriptURL }) } },
    DevSettings: { reload() {} },
    Alert: { alert() {} },
  };
  try {
    new Function('require', NATIVE_DEV_CLIENT_SOURCE)((m) => (m === 'react-native' ? RN : null));
    return g.location;
  } finally {
    for (const k of ['__rnrunDevClient', '__rnrunDevServerOrigin', 'expo', 'WebSocket', 'location']) delete g[k];
    if (hadLocation) Object.defineProperty(g, 'location', hadLocation);
  }
}

test('bundle run from a file in Expo Go: window.location is the server the bundle came from', () => {
  const location = run({ scriptURL: '/var/mobile/Containers/Data/Application/X/Library/Caches/bundle-k' });
  assert.ok(location, 'window.location is set');
  // What expo-router's sitemap reads.
  assert.equal(location.origin, SERVER);
  assert.equal(location.href, SERVER + '/');
  assert.equal(location.protocol, 'https:');
  assert.equal(location.host, 'abc.rapidnative.dev');
  assert.equal(location.hostname, 'abc.rapidnative.dev');
  assert.equal(location.port, '');
  assert.equal(location.pathname, '/');
  assert.equal(location.search, '');
  assert.equal(location.hash, '');
  assert.equal(String(location), SERVER + '/');
});

test('a port in the server address is kept', () => {
  const g = globalThis;
  // Same run, a LAN server: the manifest's launch URL carries the port.
  const had = Object.getOwnPropertyDescriptor(g, 'location');
  if (had) delete g.location;
  g.WebSocket = class { send() {} close() {} };
  const url = 'http://192.168.1.7:8081/index.bundle?platform=ios&rnrunClient=tok';
  g.expo = { modules: { ExponentConstants: { manifest: { launchAsset: { key: 'k', url }, extra: { expoGo: {} } } } } };
  const RN = { Platform: { OS: 'ios' }, NativeModules: { SourceCode: { getConstants: () => ({ scriptURL: 'file:///cache/bundle-k' }) } }, DevSettings: { reload() {} }, Alert: { alert() {} } };
  try {
    new Function('require', NATIVE_DEV_CLIENT_SOURCE)((m) => (m === 'react-native' ? RN : null));
    assert.equal(g.location.origin, 'http://192.168.1.7:8081');
    assert.equal(g.location.port, '8081');
    assert.equal(g.location.hostname, '192.168.1.7');
  } finally {
    for (const k of ['__rnrunDevClient', '__rnrunDevServerOrigin', 'expo', 'WebSocket', 'location']) delete g[k];
    if (had) Object.defineProperty(g, 'location', had);
  }
});

test('bundle loaded over HTTP: left to Expo, which sets it from the bundle URL', () => {
  assert.equal(run({ scriptURL: BUNDLE }), undefined);
});

test('an existing window.location is not replaced', () => {
  const mine = { origin: 'https://example.test' };
  assert.equal(run({ scriptURL: '/cache/bundle-k', location: mine }), mine);
});

test('an app that turned the polyfill off (router.origin: false) keeps it off', () => {
  assert.equal(run({ scriptURL: '/cache/bundle-k', routerOrigin: false }), undefined);
});
