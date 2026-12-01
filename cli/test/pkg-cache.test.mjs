import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as http from 'node:http';
import { createHash } from 'node:crypto';

// CACHE_DIR is read when the module loads, so point it at a temp dir first.
const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rnrun-pkg-cache-'));
process.env.RNRUN_PKG_CACHE_DIR = cacheDir;
const { createCachedFetch } = await import('../dist/project/pkg-cache.js');

let server;
let base;
let requests = 0;
// Bodies the fake package server answers for a URL (default: a comment naming the URL).
const bodies = new Map();

before(async () => {
  server = http.createServer((req, res) => {
    requests++;
    res.writeHead(200, { 'content-type': 'application/javascript' });
    if (bodies.has(req.url)) return res.end(bodies.get(req.url));
    res.end(`// ${req.url}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

test('a disk hit serves the stored body without a request', async () => {
  const stats = { hits: 0, misses: 0 };
  const cachedFetch = createCachedFetch(stats);
  const url = `${base}/bundle-deps/0123456789abcdef`;
  assert.equal(await (await cachedFetch(url)).text(), '// /bundle-deps/0123456789abcdef');
  const before = requests;
  assert.equal(await (await cachedFetch(url)).text(), '// /bundle-deps/0123456789abcdef');
  assert.equal(requests, before);
  assert.deepEqual(stats, { hits: 1, misses: 1 });
});

test('a disk hit lets the event loop turn before it resolves', async () => {
  // A build fed entirely from disk must not starve the HTTP server: the Expo Go
  // manifest request waited out both pre-warm builds when hits resolved
  // without a macrotask turn.
  const cachedFetch = createCachedFetch();
  const url = `${base}/pkg/react@19.1.0`;
  await cachedFetch(url);
  let turned = false;
  setImmediate(() => (turned = true));
  await cachedFetch(url);
  assert.equal(turned, true);
});

// A 200 can carry a body that stops part way (a proxy's cut-off cached copy, a
// compressed stream that ends early). Stored as "immutable" it broke one
// project's Android bundle on every rebuild until its cache was cleared by hand.
const LAST_LINE = 'if (typeof __module !== "undefined") { module.exports = __module; }';
const wholePkg = (name) => `// Bundled: ${name}\n// @externals {}\nvar __module = {};\n${LAST_LINE}\n`;
const cutPkg = (name) => `// Bundled: ${name}\n// @externals {}\nvar __module = (() => { path.push(nativeKey`;

test('a cut-off package (200) is answered as an error and never stored', async () => {
  const cachedFetch = createCachedFetch();
  const p = '/pkg/cut-lib@1.0.0?platform=android&nv=11';
  bodies.set(p, cutPkg('cut-lib@1.0.0'));
  const res = await cachedFetch(base + p);
  assert.equal(res.status, 502);
  assert.match(res.headers.get('x-incomplete-response') ?? '', /cut off/);

  // The package server answers properly next time: nothing stale is in the way.
  bodies.set(p, wholePkg('cut-lib@1.0.0'));
  const again = await cachedFetch(base + p);
  assert.equal(again.status, 200);
  assert.equal(await again.text(), wholePkg('cut-lib@1.0.0'));
});

test('a cut-off dependency bundle (200) is answered as an error and never stored', async () => {
  const cachedFetch = createCachedFetch();
  const p = '/bundle-deps/00000000deadbeef';
  bodies.set(p, '// @dep-bundle 00000000deadbeef\n// @dep-count 2\n// @dep-start a\nmodule.exports = {};\n// @dep-end a\n// @dep-start b\nmodule.expo');
  assert.equal((await cachedFetch(base + p)).status, 502);
  const whole = '// @dep-bundle 00000000deadbeef\n// @dep-count 1\n// @dep-start a\nmodule.exports = {};\n// @dep-end a\n';
  bodies.set(p, whole);
  assert.equal(await (await cachedFetch(base + p)).text(), whole);
});

test('a cut-off entry already on disk is ignored and fetched again', async () => {
  const p = '/pkg/old-cut-lib@1.0.0?platform=android&nv=11';
  const url = base + p;
  const key = createHash('sha256').update(url).digest('hex').slice(0, 32);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, key + '.body'), cutPkg('old-cut-lib@1.0.0'));
  fs.writeFileSync(path.join(cacheDir, key + '.meta.json'), JSON.stringify({ url, status: 200, headers: {}, savedAt: Date.now(), cacheClass: 'immutable' }));
  bodies.set(p, wholePkg('old-cut-lib@1.0.0'));
  const before = requests;
  const res = await createCachedFetch()(url);
  assert.equal(await res.text(), wholePkg('old-cut-lib@1.0.0'));
  assert.equal(requests, before + 1);
});
