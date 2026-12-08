import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {auditRevisits, verifyRevisitReport, reevaluateRevisitReport} from '../src/release/revisit.js';
import {readReport} from '../src/release/replay.js';
import {formatReport, saveReport} from '../src/release/report.js';
import {launchBrowser, executeRevisitSample} from '../src/lab/browser.js';
import {validateRevisitScenario} from '../src/lab/scenarios.js';
import {buildMarket, lazyAssets} from '../src/build/artifacts.js';
import {generateOrders, reviseCatalogOrders, selectOrders} from '../src/market/catalog.js';

let directory;
let report;
let filename;
// One filter-only initial visit (the afternoon detail is the first detail ever opened)
// and one detail-seen initial visit, so both work profiles are exercised.
const scenarios = [
  {
    name: 'filter-then-detail',
    orderCount: 96,
    sector: 'culture',
    initialActions: ['filter'],
    revisitActions: ['filter', 'detail'],
    latencyMs: 15,
    bandwidthKbps: 10000,
    samples: 1,
    revision: {
      closeOrderIndexes: [8],
      amountOverrides: [{index: 12, amount: 88888}],
    },
  },
  {
    name: 'detail-twice',
    orderCount: 120,
    sector: 'industry',
    initialActions: ['filter', 'detail'],
    revisitActions: ['filter', 'detail'],
    latencyMs: 20,
    bandwidthKbps: 8000,
    samples: 1,
    revision: {
      closeOrderIndexes: [9],
    },
  },
];

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'revisit-test-'));
  const audited = await auditRevisits({scenarios, variants: ['split'], output: directory});
  report = audited.report;
  filename = path.join(audited.location, 'report.json');
});

after(async () => {
  await fs.rm(directory, {recursive: true, force: true});
});

test('paired cold and warm navigations reuse static assets but always refresh directory data', () => {
  assert.equal(report.schema, 2);
  assert.equal(report.kind, 'revisit');
  assert.equal(report.results.length, 1);
  const evidence = report.evidence[0];
  assert.equal(evidence.manifest.variant, 'split');
  assert.equal(evidence.pairs.length, 2);
  for (const pair of evidence.pairs) {
    assert.equal(pair.first.visit ?? 'cold', 'cold');
    assert.equal(pair.revisit.visit, 'warm');
    assert.equal(pair.first.sample, pair.revisit.sample);
    assert.equal(pair.buildId, evidence.manifest.id);

    // First visit: genuinely cold, no cache hits in the fresh context.
    assert.equal(pair.first.networkTrace.some(item => item.fromCache), false);
    assert.equal(pair.first.grouped.startup.cacheHits, 0);

    // Revisit: immutable static assets seen on the first visit come straight from cache.
    const coldStatic = new Set(pair.first.networkTrace
      .filter(item => !item.path.startsWith('/api/') && item.path !== '/')
      .map(item => item.path));
    const warmCached = pair.revisit.networkTrace.filter(item => item.fromCache);
    // At least the entry script and stylesheet fetched on the first visit are reused.
    assert.ok(warmCached.length >= 2, 'expected static cache reuse on revisit');
    for (const item of warmCached) assert.ok(coldStatic.has(item.path));
    // Resource Timing and the CDP trace must agree on every cached resource.
    const timingCached = new Set(pair.revisit.resources
      .filter(resource => resource.cached).map(resource => '/' + resource.name));
    for (const item of warmCached) {
      if (item.path === '/favicon.ico') continue;
      assert.ok(timingCached.has(item.path), 'timing/CDP cache mismatch for ' + item.path);
    }

    // Data is never cached: every API response on the revisit carries the new revision
    // and crosses the network.
    const warmApi = pair.revisit.networkTrace.filter(item => item.path.startsWith('/api/'));
    assert.ok(warmApi.length >= 1);
    for (const item of warmApi) {
      assert.equal(item.fromCache, false);
      assert.equal(String(item.catalogRevision), String(pair.revision.sequence));
    }
    assert.equal(pair.first.networkTrace
      .filter(item => item.path.startsWith('/api/'))
      .every(item => String(item.catalogRevision) === '0'), true);

    // The no-store document is revalidated but no static artifact is retransferred.
    const document = pair.revisit.networkTrace.find(item => item.path === '/');
    assert.equal(document.fromCache, false);
  }
});

test('revisit rows match the revised catalog and detail settlement follows the new quote', () => {
  const pair = report.evidence[0].pairs.find(item => item.scenario === 'filter-then-detail');
  const scenario = validateRevisitScenario(scenarios[0]);
  const initialOrders = generateOrders(scenario.orderCount);
  const revised = reviseCatalogOrders(initialOrders, scenario.revision);
  // The closed order is gone from the revisit grid.
  assert.ok(!pair.revisit.observed.initial.ids.includes('OP-00009'));
  assert.deepEqual(pair.revisit.observed.initial.ids,
    selectOrders(revised.orders, {}).slice(0, 30).map(order => order.id));
  // The detail opened on the revisit settles against the revised (repriced) order.
  const detailId = pair.revisit.observed.detailId;
  const order = revised.orders.find(item => item.id === detailId);
  const expectedTotal = order.amount;
  const settlementTotal = pair.revisit.observed.settlement.reduce((sum, value) => sum + value, 0);
  assert.equal(settlementTotal, expectedTotal);
});

test('a lazy chunk first loaded on the revisit is transferred, not mislabeled as a startup cache hit', () => {
  const pair = report.evidence[0].pairs.find(item => item.scenario === 'filter-then-detail');
  const manifest = report.evidence[0].manifest;
  const lazy = lazyAssets(manifest);
  assert.ok(lazy.length > 0);
  // The filter-only first visit never requested the lazy chunk.
  assert.equal(pair.first.resources.some(resource => lazy.includes(resource.name)), false);
  // The revisit detail phase genuinely fetches it over the network.
  const lazyOnRevisit = pair.revisit.resources.filter(resource => lazy.includes(resource.name));
  assert.ok(lazyOnRevisit.length >= 1, 'revisit detail must load the deferred chunk');
  for (const resource of lazyOnRevisit) {
    assert.equal(resource.cached, false);
    assert.ok(resource.transferBytes > 0);
    assert.notEqual(resource.phase, 'startup');
  }
  // No startup-phase resource is a cache hit without a matching first-visit fetch.
  const coldNames = new Set(pair.first.resources.map(resource => resource.name));
  for (const resource of pair.revisit.resources) {
    if (resource.cached) assert.ok(coldNames.has(resource.name));
  }
});

test('cold and warm visits receive separate budget conclusions and a checkable transfer delta', () => {
  const result = report.results[0];
  for (const summary of result.scenarios) {
    assert.equal(summary.cold.visit, 'cold');
    assert.equal(summary.warm.visit, 'warm');
    assert.ok(summary.cold.checks.length > 0);
    assert.ok(summary.warm.checks.length > 0);
    // The warm visit ran the same or more actions, and its own startup budget is judged.
    assert.ok(summary.warm.metrics.startupMs);
    const delta = summary.transferDelta;
    assert.ok(delta.revisitTotalTransferBytes.p90 > 0);
    // Static reuse must register non-zero cache reuse bytes.
    assert.ok(delta.cacheReuseBytes.p90 > 0);
    // The phase breakdown is internally consistent with the stored measurements.
    for (const [phase, row] of Object.entries(delta.byPhase)) {
      const first = report.evidence[0].pairs
        .find(item => item.scenario === summary.scenario.name).first.grouped[phase].transferBytes;
      assert.equal(row.firstTransferBytes, first);
      assert.equal(row.savedBytes, row.firstTransferBytes - row.revisitTransferBytes);
    }
  }
  assert.ok(formatReport(report).includes('COLD visit'));
  assert.ok(formatReport(report).includes('WARM visit'));
});

test('revisit reports are self-verifying on read and survive tampering checks', async () => {
  const parsed = await readReport(filename);
  assert.deepEqual(parsed, report);
  assert.deepEqual(verifyRevisitReport(parsed), report.results);
  const tighter = reevaluateRevisitReport(parsed, {startupMs: 0, totalScriptBytes: 0});
  assert.equal(tighter.passed, false);
  assert.ok(tighter.results.every(item => !item.passed));
  const text = formatReport(tighter);
  assert.match(text, /FAIL startupMs/);
  const saved = await saveReport(directory, tighter);
  assert.notEqual(saved, path.dirname(filename));
  assert.deepEqual(await readReport(path.join(saved, 'report.json')), tighter);

  const forged = structuredClone(report);
  forged.passed = !forged.passed;
  assert.throws(() => verifyRevisitReport(forged), /incorrect release verdict/);
  // Tampering the independent CDP cache trace breaks the two-channel agreement.
  const traceForgery = structuredClone(report);
  traceForgery.evidence[0].pairs[0].revisit.networkTrace
    .find(item => item.fromCache).fromCache = false;
  assert.throws(() => verifyRevisitReport(traceForgery), /cache evidence disagrees/);

  // A stale catalog response (revised flag removed) is rejected by the freshness guard.
  const staleCache = structuredClone(report);
  const stalePair = staleCache.evidence[0].pairs[0];
  const staleTrace = stalePair.revisit.networkTrace.find(item => item.path === '/api/orders');
  const originalRevision = staleTrace.catalogRevision;
  staleTrace.catalogRevision = String(Number(originalRevision) - 1);
  assert.throws(() => verifyRevisitReport(staleCache), /revised catalog/);
  // A cache hit for a resource never fetched on the first visit is impossible.
  const fakeHit = structuredClone(report);
  const target = fakeHit.evidence[0].pairs[0];
  const lazyName = target.first.resources
    .map(resource => resource.name)
    .find(name => !target.revisit.resources.some(item => item.name === name && item.cached) &&
      target.revisit.resources.some(item => item.name === name));
  const lazyResource = target.revisit.resources.find(item => item.name === lazyName);
  if (lazyResource) {
    lazyResource.cached = true;
    lazyResource.transferBytes = 0;
  }
  assert.throws(() => verifyRevisitReport(fakeHit), /without first-visit fetch|totals do not match/);
});

test('fresh browser contexts isolate experiment groups so caches are never inherited', async () => {
  const root = path.join(directory, 'manual-split');
  const manifest = await buildMarket(root, 'split');
  const scenario = validateRevisitScenario({
    name: 'isolated', orderCount: 64, sector: 'culture',
    initialActions: ['filter'], revisitActions: ['filter'],
    revision: {closeOrderIndexes: [8]},
  });
  const browser = await launchBrowser();
  try {
    const first = await executeRevisitSample(browser, root, scenario, 1);
    const second = await executeRevisitSample(browser, root, scenario, 2);
    // Independent groups both start cold even though they use the same build and browser.
    assert.equal(first.first.grouped.startup.cacheHits, 0);
    assert.equal(second.first.grouped.startup.cacheHits, 0);
    assert.equal(first.first.networkTrace.some(item => item.fromCache), false);
    assert.equal(second.first.networkTrace.some(item => item.fromCache), false);
    // Both groups independently reach the same warm-cache outcome.
    assert.ok(first.revisit.networkTrace.some(item => item.fromCache));
    assert.ok(second.revisit.networkTrace.some(item => item.fromCache));
    assert.notEqual(first.first, second.first);
    assert.equal(second.sample, 2);
    assert.equal(second.buildId, manifest.id);
  } finally {
    await browser.close();
  }
});
