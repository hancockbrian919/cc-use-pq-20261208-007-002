import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {gunzipSync} from 'node:zlib';
import {buildMarket, readBuild, buildSummary, validateManifest, entryClosure,
  lazyAssets, hash} from '../src/build/artifacts.js';
import {serveBuild} from '../src/lab/server.js';
import {validateScenario, validateScenarios} from '../src/lab/scenarios.js';

let root;
let split;
let single;
const scenario = validateScenario({
  name: 'server-check',
  orderCount: 64,
  actions: ['filter', 'detail'],
  detailDelayMs: 30,
});

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'build-test-'));
  split = await buildMarket(path.join(root, 'split'));
  single = await buildMarket(path.join(root, 'single'), 'single');
});

after(async () => {
  await fs.rm(root, {recursive: true, force: true});
});

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }));
      response.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

test('real split manifest accurately accounts for static and dynamic emitted resources', async () => {
  const initial = entryClosure(split);
  const lazy = lazyAssets(split);
  assert.ok(initial.has(split.entry));
  assert.ok(lazy.length > 0);
  for (const name of lazy) {
    assert.ok(!initial.has(name));
    assert.equal(split.assets[name].type, 'script');
  }
  assert.equal(lazyAssets(single).length, 0);
  const a = buildSummary(split);
  const b = buildSummary(single);
  assert.ok(a.initialBytes < b.initialBytes);
  assert.equal(a.initialBytes + a.lazyBytes, a.totalScriptBytes);
  assert.equal(b.initialBytes, b.totalScriptBytes);
  assert.notEqual(a.id, b.id);
  const checked = await readBuild(path.join(root, 'split'));
  assert.deepEqual(checked, split);
  const html = await fs.readFile(path.join(root, 'split', 'index.html'), 'utf8');
  assert.ok(html.includes('/' + split.entry));
  assert.ok(!html.includes('{{ENTRY}}'));
  for (const name of Object.keys(split.assets)) {
    const bytes = await fs.readFile(path.join(root, 'split', name));
    assert.equal(bytes.length, split.assets[name].bytes);
    assert.equal(hash(bytes), split.assets[name].sha256);
  }
});

test('build directory reuse is idempotent but rejects another release', async () => {
  const same = await buildMarket(path.join(root, 'split'));
  assert.equal(same.id, split.id);
  await assert.rejects(buildMarket(path.join(root, 'split'), 'single'), /different release/);
  assert.equal((await readBuild(path.join(root, 'split'))).id, split.id);
  await assert.rejects(buildMarket(path.join(root, 'unknown'), 'bad'), /unknown build/);
});

test('manifest tampering and artifact tampering are detected', async () => {
  const bad = structuredClone(split);
  bad.assets[bad.entry].bytes++;
  assert.throws(() => validateManifest(bad), /identity/);
  const missing = structuredClone(split);
  missing.assets[missing.entry].imports = [{name: 'missing.js', kind: 'import-statement'}];
  assert.throws(() => validateManifest(missing), /unresolved/);
  const copy = path.join(root, 'broken');
  await fs.cp(path.join(root, 'split'), copy, {recursive: true});
  await fs.appendFile(path.join(copy, split.entry), '\n// mutated');
  await assert.rejects(readBuild(copy), /integrity mismatch/);
  await assert.rejects(serveBuild(copy, scenario), /integrity mismatch/);
});

test('loopback server serves compressed and uncompressed build assets and exact API data', async () => {
  const server = await serveBuild(path.join(root, 'split'), scenario);
  try {
    const doc = await request(server.origin);
    assert.equal(doc.status, 200);
    assert.equal(doc.headers['x-build-id'], split.id);
    assert.equal(doc.headers['cache-control'], 'no-store');
    assert.equal(doc.body.length, split.assets['index.html'].bytes);
    const url = server.origin + '/' + split.entry;
    const js = await request(url, {headers: {'accept-encoding': 'gzip'}});
    assert.equal(js.status, 200);
    assert.equal(js.headers['content-encoding'], 'gzip');
    assert.equal(js.headers.vary, 'Accept-Encoding');
    assert.match(js.headers['cache-control'], /immutable/);
    assert.equal(js.body.length, split.assets[split.entry].gzipBytes);
    assert.equal(hash(gunzipSync(js.body)), split.assets[split.entry].sha256);
    const identity = await request(url, {headers: {'accept-encoding': 'gzip;q=0'}});
    assert.equal(identity.headers['content-encoding'], undefined);
    assert.equal(hash(identity.body), split.assets[split.entry].sha256);
    const orders = await request(server.origin + '/api/orders');
    const catalog = JSON.parse(orders.body);
    assert.deepEqual(catalog, server.orders);
    assert.equal(orders.headers['cache-control'], 'no-store');
    const record = catalog[5];
    const detail = await request(server.origin + '/api/orders/' + record.id);
    assert.equal(detail.status, 200);
    assert.equal(JSON.parse(detail.body).id, record.id);
    const detailRequest = server.history.find(item => item.path.endsWith(record.id));
    assert.ok(detailRequest.finishedMs - detailRequest.startedMs >= 20);
    assert.equal(detailRequest.status, 200);
    assert.equal(detailRequest.bytes, detail.body.length);
  } finally {
    await server.close();
  }
});

test('unknown routes and invalid method return explicit errors and record status', async () => {
  const server = await serveBuild(path.join(root, 'split'), scenario);
  try {
    const unknown = await request(server.origin + '/api/orders/not-an-order');
    assert.equal(unknown.status, 404);
    assert.deepEqual(JSON.parse(unknown.body), {error: 'order not found'});
    const malformed = await request(server.origin + '/api/orders/%FF');
    assert.equal(malformed.status, 400);
    const method = await request(server.origin + '/api/orders', {method: 'POST'});
    assert.equal(method.status, 405);
    assert.equal(method.headers.allow, 'GET');
    const asset = await request(server.origin + '/not-present.js');
    assert.equal(asset.status, 404);
    const favicon = await request(server.origin + '/favicon.ico');
    assert.equal(favicon.status, 204);
    assert.deepEqual(server.history.map(item => item.status), [404, 400, 405, 404, 204]);
  } finally {
    await server.close();
  }
});

test('scenario normalization disallows ambiguous action sets and out-of-range workloads', () => {
  const value = {name: 'cold', orderCount: 24, actions: ['filter']};
  const valid = validateScenario(value);
  assert.equal(valid.samples, 1);
  assert.deepEqual(valid.viewport, {width: 1024, height: 768});
  assert.equal(valid.cpuRate, 1);
  assert.equal(valid.latencyMs, 0);
  assert.deepEqual(valid.actions, ['filter']);
  assert.throws(() => validateScenario({...value, actions: ['detail']}), /filter phase/);
  assert.throws(() => validateScenario({...value, actions: ['filter', 'filter']}), /actions/);
  assert.throws(() => validateScenario({...value, sector: 'unknown'}), /sector/);
  assert.throws(() => validateScenario({...value, name: 'CAPS'}), /name/);
  assert.throws(() => validateScenario({...value, orderCount: 1}), /orderCount/);
  assert.throws(() => validateScenario({...value, cpuRate: 9}), /cpuRate/);
  assert.throws(() => validateScenario({...value, samples: 0}), /samples/);
  assert.throws(() => validateScenario({...value, bandwidthKbps: 0}), /bandwidthKbps/);
  assert.throws(() => validateScenario({...value, viewport: {width: 12}}), /width/);
  assert.throws(() => validateScenarios([value, value]), /duplicate/);
  assert.throws(() => validateScenarios([]), /one to twelve/);
});
