// Regression test: modules picked up by a rebuild that then FAILED must still reach open previews.
//
// rebuild() walks new imports into the module map and the dependency graph before it can fail (a
// later file in the same batch has a syntax error mid-edit, or a package fetch drops). The update
// for that rebuild is never sent. The next rebuild only looked at its own changes, and a module
// already in the graph is not walked again, so an open preview never received those files and threw
//   Module not found: /src/lib/purchases.ts
// for a file that had been saved minutes earlier, until the page was reloaded.
//
// Run: npm test  (builds with tsc, then `node --test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IncrementalBundler } from '../dist/incremental-bundler.js';
import { VirtualFS } from '../dist/fs.js';
import { typescriptTransformer } from '../dist/transforms/typescript.js';

const CONFIG = {
  resolver: { sourceExts: ['js', 'ts', 'tsx', 'jsx', 'mjs'] },
  transformer: typescriptTransformer,
  server: { packageServerUrl: 'http://127.0.0.1:0' },
  hmr: { enabled: true },
};

/** What an open preview holds: the first bundle's modules plus every update it was sent. */
function makeClient(bundler) {
  const has = new Set(Object.keys(bundler.moduleMap));
  return {
    has,
    apply(result) {
      assert.equal(result.type, 'incremental');
      for (const id of Object.keys(result.hmrUpdate?.updatedModules ?? {})) has.add(id);
    },
  };
}

function makeBundler() {
  const fs = new VirtualFS({});
  fs.write('/package.json', JSON.stringify({ name: 'app', dependencies: {} }));
  fs.write('/index.tsx', `import './bookings';\nimport './other';\n`);
  fs.write('/bookings.tsx', `export const bookings = 'v1';\n`);
  fs.write('/other.tsx', `export const other = 'v1';\n`);
  return { fs, bundler: new IncrementalBundler(fs, CONFIG) };
}

test('files walked by a failed rebuild are sent with the next one that succeeds', async () => {
  const { fs, bundler } = makeBundler();
  await bundler.build('/index.tsx');
  const client = makeClient(bundler);

  // One batch: a screen starts importing two new files, and another file is saved half-edited.
  fs.write('/src/lib/purchases.ts', `export const purchasesSupported = false;\n`);
  fs.write('/pay.tsx', `import { purchasesSupported } from './src/lib/purchases';\nexport const pay = purchasesSupported;\n`);
  fs.write('/bookings.tsx', `import { pay } from './pay';\nexport const bookings = pay;\n`);
  fs.write('/other.tsx', `export const other = <View><Text>unclosed</View>;\n`);
  await assert.rejects(
    bundler.rebuild([
      { type: 'create', path: '/src/lib/purchases.ts' },
      { type: 'create', path: '/pay.tsx' },
      { type: 'update', path: '/bookings.tsx' },
      { type: 'update', path: '/other.tsx' },
    ]),
  );

  // The half-edited file is finished. Nothing else changed.
  fs.write('/other.tsx', `export const other = 'v2';\n`);
  client.apply(await bundler.rebuild([{ type: 'update', path: '/other.tsx' }]));

  for (const id of ['/bookings.tsx', '/pay.tsx', '/src/lib/purchases.ts']) {
    assert.ok(client.has.has(id), `${id} reached the open preview`);
  }
});

test('a changed screen whose rebuild failed on another file is sent with its new code', async () => {
  const { fs, bundler } = makeBundler();
  await bundler.build('/index.tsx');

  fs.write('/bookings.tsx', `export const bookings = 'v2 with pay button';\n`);
  fs.write('/other.tsx', `export const other = <View><Text>unclosed</View>;\n`);
  await assert.rejects(
    bundler.rebuild([
      { type: 'update', path: '/other.tsx' },
      { type: 'update', path: '/bookings.tsx' },
    ]),
  );

  fs.write('/other.tsx', `export const other = 'v2';\n`);
  const result = await bundler.rebuild([{ type: 'update', path: '/other.tsx' }]);
  assert.match(result.hmrUpdate.updatedModules['/bookings.tsx'] ?? '', /v2 with pay button/);
});

test('a broken file that nothing imports any more does not fail every later rebuild', async () => {
  const { fs, bundler } = makeBundler();
  await bundler.build('/index.tsx');

  fs.write('/other.tsx', `export const other = <View><Text>unclosed</View>;\n`);
  await assert.rejects(bundler.rebuild([{ type: 'update', path: '/other.tsx' }]));

  // The app stops importing it; the file itself stays broken on disk.
  fs.write('/index.tsx', `import './bookings';\n`);
  const result = await bundler.rebuild([{ type: 'update', path: '/index.tsx' }]);
  assert.ok(!result.bundle.includes('unclosed'));
  fs.write('/bookings.tsx', `export const bookings = 'v3';\n`);
  const next = await bundler.rebuild([{ type: 'update', path: '/bookings.tsx' }]);
  assert.ok(next.bundle.includes('v3'));
});

test('after a full build that failed, the next rebuild starts over instead of using a partial map', async () => {
  let failFetch = false;
  const fakeFetch = async () => {
    if (failFetch) throw new TypeError('Failed to fetch');
    return new Response('// Bundled\nmodule.exports = {};', { status: 200, headers: { 'content-type': 'application/javascript' } });
  };
  const fs = new VirtualFS({});
  fs.write('/package.json', JSON.stringify({ name: 'app', dependencies: { 'lib-a': '1.0.0' } }));
  fs.write('/index.tsx', `import 'lib-a';\nimport './bookings';\n`);
  fs.write('/bookings.tsx', `export const bookings = 'v1';\n`);
  const bundler = new IncrementalBundler(fs, { ...CONFIG, server: { packageServerUrl: 'http://fake.test', fetch: fakeFetch } });
  await bundler.build('/index.tsx');

  // A new dependency forces a full build, and the package server drops out during it.
  fs.write('/package.json', JSON.stringify({ name: 'app', dependencies: { 'lib-a': '1.0.0', 'lib-b': '1.0.0' } }));
  fs.write('/bookings.tsx', `import 'lib-b';\nexport const bookings = 'v2';\n`);
  failFetch = true;
  await assert.rejects(
    bundler.rebuild([{ type: 'update', path: '/package.json' }, { type: 'update', path: '/bookings.tsx' }]),
  );

  failFetch = false;
  fs.write('/bookings.tsx', `import 'lib-b';\nexport const bookings = 'v3';\n`);
  const result = await bundler.rebuild([{ type: 'update', path: '/bookings.tsx' }]);
  assert.equal(result.type, 'full');
  for (const id of ['/index.tsx', '/bookings.tsx', 'lib-a', 'lib-b']) {
    assert.ok(Object.keys(bundler.moduleMap).includes(id), `${id} is in the bundle`);
  }
});

test('a broken carried file whose only importer is cut off too does not fail every later rebuild', async () => {
  const fs = new VirtualFS({});
  fs.write('/package.json', JSON.stringify({ name: 'app', dependencies: {} }));
  fs.write('/index.tsx', `import './screen';\nimport './bookings';\n`);
  fs.write('/screen.tsx', `import { row } from './row';\nexport const screen = row;\n`);
  fs.write('/row.tsx', `export const row = 'v1';\n`);
  fs.write('/bookings.tsx', `export const bookings = 'v1';\n`);
  const bundler = new IncrementalBundler(fs, CONFIG);
  await bundler.build('/index.tsx');

  // One batch edits the screen and leaves its row half-edited.
  fs.write('/screen.tsx', `import { row } from './row';\nexport const screen = row + '!';\n`);
  fs.write('/row.tsx', `export const row = <View><Text>unclosed</View>;\n`);
  await assert.rejects(
    bundler.rebuild([
      { type: 'update', path: '/screen.tsx' },
      { type: 'update', path: '/row.tsx' },
    ]),
  );

  // The app drops the screen; row.tsx stays broken on disk, still imported by the dropped screen.
  fs.write('/index.tsx', `import './bookings';\n`);
  const result = await bundler.rebuild([{ type: 'update', path: '/index.tsx' }]);
  assert.ok(!Object.keys(bundler.moduleMap).includes('/row.tsx'));
  assert.ok(result.removedModules.includes('/screen.tsx'));
  fs.write('/bookings.tsx', `export const bookings = 'v2';\n`);
  const next = await bundler.rebuild([{ type: 'update', path: '/bookings.tsx' }]);
  assert.ok(next.bundle.includes('v2'));
});

test('a rebuild that succeeds does not drop what an overlapping rebuild failed to send', async () => {
  let gate = Promise.resolve();
  const fakeFetch = async () => {
    await gate;
    return new Response('// Bundled\nmodule.exports = {};', { status: 200, headers: { 'content-type': 'application/javascript' } });
  };
  const fs = new VirtualFS({});
  fs.write('/package.json', JSON.stringify({ name: 'app', dependencies: { 'lib-a': '1.0.0' } }));
  fs.write('/index.tsx', `import './bookings';\nimport './other';\nimport './styles';\n`);
  fs.write('/bookings.tsx', `export const bookings = 'v1';\n`);
  fs.write('/other.tsx', `export const other = 'v1';\n`);
  fs.write('/styles.tsx', `export const styles = 'v1';\n`);
  const bundler = new IncrementalBundler(fs, { ...CONFIG, server: { packageServerUrl: 'http://fake.test', fetch: fakeFetch } });
  await bundler.build('/index.tsx');

  // Rebuild 1 starts using a package for the first time and waits on the package server.
  let releaseSecond;
  gate = new Promise((r) => { releaseSecond = r; });
  fs.write('/styles.tsx', `import 'lib-a';\nexport const styles = 'v2';\n`);
  const first = bundler.rebuild([{ type: 'update', path: '/styles.tsx' }]);

  // Meanwhile rebuild 2 changes a screen and fails on a half-edited file.
  fs.write('/bookings.tsx', `export const bookings = 'v2 with pay button';\n`);
  fs.write('/other.tsx', `export const other = <View><Text>unclosed</View>;\n`);
  await assert.rejects(
    bundler.rebuild([
      { type: 'update', path: '/bookings.tsx' },
      { type: 'update', path: '/other.tsx' },
    ]),
  );

  releaseSecond();
  await first;

  fs.write('/other.tsx', `export const other = 'v2';\n`);
  const result = await bundler.rebuild([{ type: 'update', path: '/other.tsx' }]);
  assert.match(result.hmrUpdate.updatedModules['/bookings.tsx'] ?? '', /v2 with pay button/);
});
