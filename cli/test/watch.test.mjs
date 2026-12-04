import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { diffPending, watchProject } from '../dist/project/watch.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rnrun-watch-'));
}

test('diffPending classifies create/update/delete against the VFS', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'existing.ts'), 'v2');
  fs.writeFileSync(path.join(dir, 'brand-new.ts'), 'v1');

  const vfs = new Set(['/existing.ts', '/gone.ts']);
  const pending = new Set(['/existing.ts', '/brand-new.ts', '/gone.ts']);
  const result = diffPending(dir, pending, (p) => vfs.has(p));

  const byPath = Object.fromEntries(result.changes.map((c) => [c.path, c]));
  assert.equal(byPath['/existing.ts'].type, 'update');
  assert.equal(byPath['/existing.ts'].content, 'v2');
  assert.equal(byPath['/brand-new.ts'].type, 'create');
  assert.equal(byPath['/gone.ts'].type, 'delete');
  assert.equal(result.needsReinit, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('diffPending flags config files for re-init and routes assets separately', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  fs.writeFileSync(path.join(dir, 'icon.png'), 'x');

  const result = diffPending(dir, new Set(['/package.json', '/icon.png']), () => true);
  assert.equal(result.needsReinit, true);
  assert.deepEqual(result.assetChanges, ['/icon.png']);
  // The asset is NOT in the text-change list.
  assert.equal(result.changes.some((c) => c.path === '/icon.png'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('.env and app.config.js changes also trigger re-init', () => {
  const dir = tempDir();
  for (const f of ['.env', '.env.local', 'app.config.js', 'tsconfig.json']) {
    fs.writeFileSync(path.join(dir, f), 'x');
  }
  const result = diffPending(
    dir,
    new Set(['/.env', '/.env.local', '/app.config.js', '/tsconfig.json']),
    () => true,
  );
  assert.equal(result.needsReinit, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('watchProject delivers a debounced flush for a real disk write', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.ts'), 'v1');

  const flushes = [];
  const watcher = watchProject({
    rootDir: dir,
    vfsHas: (p) => p === '/a.ts',
    debounceMs: 50,
    onFlush: async (result) => {
      flushes.push(result);
    },
  });

  // chokidar needs a beat to arm its watchers before the write.
  await new Promise((r) => setTimeout(r, 300));
  fs.writeFileSync(path.join(dir, 'a.ts'), 'v2');

  // macOS fsevents may replay the pre-watch v1 write as an extra early flush,
  // so wait for the flush that actually carries v2.
  const findV2 = () =>
    flushes.flatMap((f) => f.changes).find((c) => c.path === '/a.ts' && c.content === 'v2');
  const deadline = Date.now() + 4000;
  while (!findV2() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  await watcher.close();

  const change = findV2();
  assert.ok(change, 'expected a flush carrying the v2 update');
  assert.equal(change.type, 'update');
  fs.rmSync(dir, { recursive: true, force: true });
});

// A Max project (2026-11-03): the agent wrote src/i18n/LanguageProvider.tsx into a NEW folder and
// _layout.tsx importing it. The watcher reported the layout first (a new folder is seen late, and
// under gVisor sometimes never), so the build stubbed the import and the phone showed "does not
// exist on the project filesystem" for 30 minutes. The flush now reads the import from disk.
test('diffPending pulls in a file the batch imports that is on disk but not yet in the VFS', () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'app'));
  fs.mkdirSync(path.join(dir, 'src', 'i18n'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', '_layout.tsx'), "import { LanguageProvider } from '@/src/i18n/LanguageProvider';\nimport { t } from '../lib/strings';\nexport default () => null;\n");
  fs.writeFileSync(path.join(dir, 'src', 'i18n', 'LanguageProvider.tsx'), "import dict from './dict';\nexport const LanguageProvider = () => dict;\n");
  fs.writeFileSync(path.join(dir, 'src', 'i18n', 'dict.ts'), "export default {};\n");
  fs.mkdirSync(path.join(dir, 'lib'));
  fs.writeFileSync(path.join(dir, 'lib', 'strings.ts'), "export const t = 1;\n");

  const vfs = new Set(['/app/_layout.tsx', '/lib/strings.ts']);
  const result = diffPending(dir, new Set(['/app/_layout.tsx']), (p) => vfs.has(p));
  const byPath = Object.fromEntries(result.changes.map((c) => [c.path, c.type]));
  assert.deepEqual(byPath, {
    '/app/_layout.tsx': 'update',
    '/src/i18n/LanguageProvider.tsx': 'create',
    '/src/i18n/dict.ts': 'create',
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('diffPending pulls nothing for imports that resolve, packages, or files missing on disk too', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.tsx'), "import React from 'react';\nimport b from './b';\nimport c from './nowhere';\nexport default b;\n");
  fs.writeFileSync(path.join(dir, 'b.ts'), "export default 1;\n");
  const vfs = new Set(['/a.tsx', '/b.ts']);
  const result = diffPending(dir, new Set(['/a.tsx']), (p) => vfs.has(p));
  assert.deepEqual(result.changes.map((c) => c.path), ['/a.tsx']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('diffPending pulls in an image the batch requires from a new folder the watcher never reported', () => {
  // The watcher reports files in a NEW folder late (or, under gVisor, not at all). A screen saved
  // after the images were uploaded into a new assets/photos/ folder required them, the images
  // never reached the VFS, and every require failed with "The asset file is missing from the
  // project" until the server restarted.
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets', 'photos'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'photos', 'calm.jpg'), 'jpg-bytes');
  fs.writeFileSync(path.join(dir, 'assets', 'photos', 'unused.jpg'), 'jpg-bytes');
  fs.writeFileSync(
    path.join(dir, 'app', 'index.tsx'),
    "const a = require('../assets/photos/calm.jpg');\nimport b from '@/assets/photos/missing.png';\nexport default () => a;\n"
  );

  const vfs = new Set(['/app/index.tsx']);
  const result = diffPending(dir, new Set(['/app/index.tsx']), (p) => vfs.has(p));

  // The required image comes in as an asset change (the server gives it a VFS entry and streams
  // its bytes from disk), never as a text change.
  assert.deepEqual(result.assetChanges, ['/assets/photos/calm.jpg']);
  assert.equal(result.changes.some((c) => c.path.startsWith('/assets/')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('diffPending does not re-pull an image the VFS already has', () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'logo.png'), 'png');
  fs.writeFileSync(path.join(dir, 'a.tsx'), "export const l = require('./assets/logo.png');\n");
  const vfs = new Set(['/a.tsx', '/assets/logo.png']);
  const result = diffPending(dir, new Set(['/a.tsx']), (p) => vfs.has(p));
  assert.deepEqual(result.assetChanges, []);
  fs.rmSync(dir, { recursive: true, force: true });
});
