import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateOrders, reviseCatalogOrders, selectOrders} from '../src/market/catalog.js';
import {
  validateRevisitScenario,
  validateRevisitScenarios,
  defaultRevisitScenarios,
} from '../src/lab/scenarios.js';
import {
  compareVisitTransfers,
  validateRevisitEvidence,
  totalTransferBytes,
} from '../src/lab/measurements.js';

test('catalog revision closes and reprices orders without mutating the source directory', () => {
  const orders = generateOrders(40);
  const snapshot = structuredClone(orders);
  const result = reviseCatalogOrders(orders, {
    closeOrderIndexes: [8],
    amountOverrides: [{index: 12, amount: 88888}],
  });
  assert.deepEqual(orders, snapshot);
  assert.deepEqual(result.closedIds, ['OP-00009']);
  assert.deepEqual(result.repriced, [{id: 'OP-00013', amount: 88888}]);
  assert.equal(result.orders[8].available, false);
  assert.equal(orders[8].available, true);
  assert.equal(result.orders[12].amount, 88888);
  assert.equal(result.orders[12].id, orders[12].id);
  // Closed orders drop out of the available-only directory used by the page.
  const before = selectOrders(orders, {});
  const after = selectOrders(result.orders, {});
  assert.ok(before.some(order => order.id === 'OP-00009'));
  assert.ok(!after.some(order => order.id === 'OP-00009'));
  assert.equal(after.length, before.length - 1);
});

test('catalog revision rejects overlapping, out-of-range and invalid changes', () => {
  const orders = generateOrders(20);
  assert.throws(() => reviseCatalogOrders(orders, {closeOrderIndexes: [40]}), /out of range/);
  assert.throws(() => reviseCatalogOrders(orders, {closeOrderIndexes: [1, 1]}), /duplicate/);
  assert.throws(() => reviseCatalogOrders(orders,
    {closeOrderIndexes: [1], amountOverrides: [{index: 1, amount: 100}]}), /closed and repriced/);
  assert.throws(() => reviseCatalogOrders(orders,
    {amountOverrides: [{index: 2, amount: 0}]}), /invalid revision amount/);
  assert.throws(() => reviseCatalogOrders(orders, {}), /at least one order/);
  // An already closed order cannot be closed again.
  const once = reviseCatalogOrders(orders, {closeOrderIndexes: [10]}).orders;
  assert.throws(() => reviseCatalogOrders(once, {closeOrderIndexes: [10]}), /already closed/);
});

test('revisit scenarios distinguish the two initial-visit work profiles', () => {
  const filterOnly = validateRevisitScenario({
    name: 'warm-filter', orderCount: 80, sector: 'industry',
    initialActions: ['filter'],
    revisitActions: ['filter', 'detail'],
    revision: {closeOrderIndexes: [9]},
  });
  assert.deepEqual(filterOnly.initialActions, ['filter']);
  assert.deepEqual(filterOnly.revisitActions, ['filter', 'detail']);
  const detailSeen = validateRevisitScenario({
    name: 'warm-detail', orderCount: 80, sector: 'culture',
    initialActions: ['filter', 'detail'],
    revisitActions: ['filter', 'detail'],
    revision: {amountOverrides: [{index: 12, amount: 9000}]},
  });
  assert.deepEqual(detailSeen.initialActions, ['filter', 'detail']);
  assert.throws(() => validateRevisitScenario({
    name: 'bad-first', orderCount: 80,
    initialActions: ['detail'],
    revisitActions: ['filter'],
  }), /filter phase first/);
  assert.throws(() => validateRevisitScenario({
    name: 'no-revision', orderCount: 80,
    initialActions: ['filter'], revisitActions: ['filter'],
  }), /catalog revision/);
  assert.throws(() => validateRevisitScenario({
    name: 'bad-revision', orderCount: 80,
    initialActions: ['filter'], revisitActions: ['filter'],
    revision: {closeOrderIndexes: [99]},
  }), /out of range/);
  assert.throws(() => validateRevisitScenarios([filterOnly, filterOnly]), /duplicate/);
});

test('default revisit scenarios cover both filter-only and detail-seen initial visits', () => {
  const scenarios = validateRevisitScenarios(defaultRevisitScenarios);
  const profiles = scenarios.map(item => item.initialActions.includes('detail') ? 'detail' : 'filter');
  assert.deepEqual(profiles.sort(), ['detail', 'filter']);
  for (const scenario of scenarios) {
    assert.ok(scenario.revision.closeOrderIndexes?.length ||
      scenario.revision.amountOverrides?.length);
  }
});

function measurement(visit, resources, extra = {}) {
  return {
    buildId: 'b', variant: 'split', scenario: 's', sample: 1, browserVersion: '141',
    visit,
    navigation: {transferBytes: 100},
    resources,
    grouped: {
      startup: {requests: 0, transferBytes: 0, cacheHits: 0, scripts: [],
        scriptDecodedBytes: 0, scriptTransferBytes: 0, dataTransferBytes: 0},
      filter: {requests: 0, transferBytes: 0, cacheHits: 0, scripts: [],
        scriptDecodedBytes: 0, scriptTransferBytes: 0, dataTransferBytes: 0},
      detail: {requests: 0, transferBytes: 0, cacheHits: 0, scripts: [],
        scriptDecodedBytes: 0, scriptTransferBytes: 0, dataTransferBytes: 0},
      compare: {requests: 0, transferBytes: 0, cacheHits: 0, scripts: [],
        scriptDecodedBytes: 0, scriptTransferBytes: 0, dataTransferBytes: 0},
    },
    ...extra,
  };
}

function resource(name, transfer, encoded) {
  return {name, kind: 'script', phase: 'startup', startMs: 1, durationMs: 1,
    transferBytes: transfer, encodedBytes: encoded, decodedBytes: encoded,
    cached: transfer === 0 && encoded > 0};
}

test('transfer comparison reports saved bytes and separates cache reuse from retransfer', () => {
  const first = measurement('cold', [
    resource('entry.js', 1000, 4000),
    resource('lazy.js', 500, 2000),
  ]);
  first.grouped.startup.transferBytes = 1000;
  first.grouped.detail.transferBytes = 500;
  first.grouped.detail.requests = 1;
  const revisit = measurement('warm', [
    resource('entry.js', 0, 4000),
    resource('lazy.js', 300, 2000),
  ]);
  revisit.grouped.startup.transferBytes = 0;
  revisit.grouped.startup.cacheHits = 1;
  revisit.grouped.startup.requests = 1;
  revisit.grouped.detail.transferBytes = 300;
  revisit.grouped.detail.requests = 1;
  const delta = compareVisitTransfers(first, revisit);
  assert.equal(delta.firstTotalTransferBytes, 100 + 1500);
  assert.equal(delta.revisitTotalTransferBytes, 100 + 300);
  assert.equal(delta.savedTransferBytes, 1200);
  assert.equal(delta.revisitCacheReuseBytes, 4000);
  assert.equal(delta.revisitRetransferBytes, 300);
  assert.equal(delta.byPhase.startup.savedBytes, 1000);
  assert.equal(delta.byPhase.detail.savedBytes, 200);
  assert.ok(totalTransferBytes(first) > totalTransferBytes(revisit));
});

test('revisit evidence rejects a cache hit for a resource never fetched on the first visit', () => {
  const orders = generateOrders(40);
  const revised = reviseCatalogOrders(orders, {closeOrderIndexes: [8]});
  const scenario = validateRevisitScenario({
    name: 'ev', orderCount: 40, sector: 'culture',
    initialActions: ['filter'], revisitActions: ['filter', 'detail'],
    revision: {closeOrderIndexes: [8]},
  });
  const manifest = {id: 'b', entry: 'entry.js', assets: {}, variant: 'split'};
  const base = {
    buildId: 'b', variant: 'split', scenario: 'ev', sample: 1, browserVersion: '141',
    navigation: {transferBytes: 100},
    grouped: {startup: {}, filter: {}, detail: {}, compare: {}},
  };
  const first = {...base, resources: [resource('entry.js', 1000, 4000)],
    observed: {initial: {ids: []}, filtered: {ids: []}}};
  const revisit = {...base, visit: 'warm',
    resources: [resource('entry.js', 0, 4000), resource('lazy.js', 0, 1000)],
    observed: {initial: {ids: []}, filtered: {ids: []}}};
  assert.throws(() => validateRevisitEvidence({
    first, revisit, scenario, manifest,
    initialOrders: orders, revisedOrders: revised.orders,
    revision: {sequence: 1, closedIds: revised.closedIds, repriced: revised.repriced},
  }), /without first-visit fetch/);
});
