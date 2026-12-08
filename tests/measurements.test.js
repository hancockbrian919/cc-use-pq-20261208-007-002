import {test} from 'node:test';
import assert from 'node:assert/strict';
import {rangeUsage, countRanges, mergeRanges, validateCoverage} from '../src/lab/coverage.js';
import {marksToDurations, phaseOf, classifyResources, summarizeResources,
  summarizeLongTasks, validateObservedScripts} from '../src/lab/measurements.js';
import {percentile, validateBudgets, aggregateScenario, compareReleases} from '../src/release/budgets.js';

const manifest = {
  id: 'sample',
  variant: 'split',
  entry: 'entry.js',
  assets: {
    'entry.js': {type: 'script', bytes: 100, imports: [
      {name: 'shared.js', kind: 'import-statement'},
      {name: 'lazy.js', kind: 'dynamic-import'},
    ]},
    'shared.js': {type: 'script', bytes: 50, imports: []},
    'lazy.js': {type: 'script', bytes: 90, imports: []},
  },
};
const boundaries = [{phase: 'filter', at: 12}, {phase: 'detail', at: 20}];
const origin = 'http://127.0.0.1:1234';

function resource(name, start, decoded, transfer = 25) {
  return {name: origin + '/' + name, startTime: start, duration: 8,
    transferSize: transfer, encodedBodySize: 20, decodedBodySize: decoded};
}

test('mark durations and phase thresholds use request start rather than completion', () => {
  const marks = [
    {name: 'market-ready', startTime: 10},
    {name: 'filter-start', startTime: 12},
    {name: 'filter-ready', startTime: 19},
    {name: 'detail-start', startTime: 20},
    {name: 'detail-ready', startTime: 30},
  ];
  const calculated = marksToDurations(marks, ['filter', 'detail']);
  assert.deepEqual(calculated.durations, {startup: 10, filter: 7, detail: 10});
  assert.deepEqual(calculated.boundaries, boundaries);
  assert.equal(phaseOf(0, boundaries), 'startup');
  assert.equal(phaseOf(12, boundaries), 'filter');
  assert.equal(phaseOf(19.99, boundaries), 'filter');
  assert.equal(phaseOf(20, boundaries), 'detail');
  assert.throws(() => marksToDurations(marks.slice(0, 4), ['filter', 'detail']), /missing/);
  assert.throws(() => marksToDurations(marks, ['detail', 'filter']), /nonsequential/);
  assert.throws(() => marksToDurations([{name: 'market-ready', startTime: -1}], []), /invalid/);
});

test('resource totals distinguish actual eager and deferred scripts from data and cache', () => {
  const records = classifyResources([
    resource('api/orders', 4, 3000),
    resource('lazy.js', 20, 90),
    resource('entry.js', 2, 100),
    resource('shared.js', 3, 50, 0),
    resource('api/orders/OP-1', 21, 30),
  ], origin, manifest, boundaries);
  assert.deepEqual(records.map(item => item.name), [
    'entry.js', 'shared.js', 'api/orders', 'lazy.js', 'api/orders/OP-1',
  ]);
  assert.equal(records[1].cached, true);
  const groups = summarizeResources(records);
  assert.equal(groups.startup.requests, 3);
  assert.equal(groups.startup.scriptDecodedBytes, 150);
  assert.equal(groups.startup.scriptTransferBytes, 25);
  assert.equal(groups.startup.dataTransferBytes, 25);
  assert.equal(groups.startup.cacheHits, 1);
  assert.deepEqual(groups.detail.scripts, ['lazy.js']);
  assert.equal(groups.detail.transferBytes, 50);
  assert.equal(groups.compare.requests, 0);
  validateObservedScripts(manifest, groups, ['filter', 'detail']);
  assert.throws(() => classifyResources([resource('entry.js', 1, 99)], origin, manifest, boundaries), /length mismatch/);
  assert.throws(() => classifyResources([{...resource('entry.js', 1, 100), transferSize: -1}],
    origin, manifest, boundaries), /invalid metric/);
  assert.throws(() => classifyResources([{...resource('entry.js', 1, 100), name: 'http://other/entry.js'}],
    origin, manifest, boundaries), /external/);
});

test('deferred script validation rejects premature loading and missing static dependencies', () => {
  const base = summarizeResources(classifyResources([
    resource('entry.js', 1, 100), resource('shared.js', 2, 50),
    resource('lazy.js', 3, 90),
  ], origin, manifest, boundaries));
  assert.throws(() => validateObservedScripts(manifest, base, ['filter']), /unexpected lazy/);
  base.startup.scripts = ['entry.js'];
  assert.throws(() => validateObservedScripts(manifest, base, ['filter']), /dependency absent/);
  base.startup.scripts.push('shared.js');
  assert.throws(() => validateObservedScripts(manifest, base, ['filter', 'detail']), /deferred chunk/);
  validateObservedScripts(manifest, base, ['filter']);
  base.startup.scripts = ['shared.js'];
  assert.throws(() => validateObservedScripts(manifest, base, []), /entry script/);
});

test('long task statistics count blocking duration within assigned action', () => {
  const totals = summarizeLongTasks([
    {startTime: 0, duration: 50},
    {startTime: 5, duration: 81},
    {startTime: 13, duration: 120},
    {startTime: 29, duration: 52},
  ], boundaries);
  assert.deepEqual(totals.startup, {count: 2, blockingMs: 31, maxMs: 81});
  assert.deepEqual(totals.filter, {count: 1, blockingMs: 70, maxMs: 120});
  assert.deepEqual(totals.detail, {count: 1, blockingMs: 2, maxMs: 52});
  assert.deepEqual(totals.compare, {count: 0, blockingMs: 0, maxMs: 0});
  assert.throws(() => summarizeLongTasks([{startTime: 1, duration: -1}], boundaries), /invalid/);
});

test('coverage excludes unexecuted inner ranges and counts overlapping phases once', () => {
  const functions = [{ranges: [
    {startOffset: 0, endOffset: 100, count: 1},
    {startOffset: 20, endOffset: 70, count: 0},
    {startOffset: 30, endOffset: 40, count: 1},
  ]}];
  const used = rangeUsage(functions, 100);
  assert.deepEqual(used, [{start: 0, end: 20}, {start: 30, end: 40}, {start: 70, end: 100}]);
  assert.equal(countRanges(used), 60);
  const merged = mergeRanges(used, [{start: 10, end: 80}]);
  assert.deepEqual(merged, [{start: 0, end: 100}]);
  assert.equal(countRanges(merged), 100);
  assert.deepEqual(rangeUsage([], 0), []);
  assert.throws(() => rangeUsage([{ranges: [{startOffset: 0, endOffset: 101, count: 1}]}], 100), /invalid/);
});

test('coverage evidence rejects shrinking and missing cumulative scripts', () => {
  const first = {
    phase: 'startup', scripts: [],
    cumulative: [{name: 'entry.js', sourceCodeUnits: 99, used: 55}],
  };
  const second = {
    phase: 'filter', scripts: [],
    cumulative: [{name: 'entry.js', sourceCodeUnits: 99, used: 80}],
  };
  validateCoverage([first, second], manifest, ['filter']);
  assert.throws(() => validateCoverage([first, {...second, cumulative: []}], manifest, ['filter']), /lost previous/);
  assert.throws(() => validateCoverage([first, {...second, cumulative: [
    {name: 'entry.js', sourceCodeUnits: 99, used: 54},
  ]}], manifest, ['filter']), /decreased/);
  assert.throws(() => validateCoverage([first], manifest, ['filter']), /missing coverage/);
  assert.throws(() => validateCoverage([{...first, cumulative: [
    {name: 'entry.js', sourceCodeUnits: 99, used: 120},
  ]}], manifest, []), /invalid/);
});

function measurement(sample, time) {
  return {
    buildId: 'sample', scenario: 'cold', sample, browserVersion: '140',
    durations: {startup: time, filter: 12},
    navigation: {transferBytes: 300},
    grouped: {startup: {transferBytes: 500}},
    longTasks: {startup: {blockingMs: 20}, filter: {blockingMs: 11}},
  };
}

test('sample aggregation requires exact population, checks p90 and separates action budgets', () => {
  const scenario = {name: 'cold', samples: 3, actions: ['filter']};
  const budgets = validateBudgets({startupMs: 100, blockingMs: 31});
  const samples = [measurement(1, 80), measurement(2, 110), measurement(3, 70)];
  const result = aggregateScenario(scenario, samples, 'sample', budgets);
  assert.equal(result.metrics.startupMs.median, 80);
  assert.equal(result.metrics.startupMs.p90, 110);
  assert.equal(result.metrics.blockingMs.p90, 31);
  assert.equal(result.metrics.startupTransferBytes.p90, 800);
  assert.equal(result.passed, false);
  assert.equal(result.checks.find(item => item.metric === 'startupMs').excess, 10);
  assert.equal(result.checks.find(item => item.metric === 'blockingMs').passed, true);
  assert.equal(result.metrics.detailMs, undefined);
  assert.throws(() => aggregateScenario(scenario, samples.slice(1), 'sample', budgets), /incomplete/);
  assert.throws(() => aggregateScenario(scenario, [samples[0], samples[0], samples[2]], 'sample', budgets), /identity/);
  assert.throws(() => aggregateScenario(scenario, samples, 'other', budgets), /identity/);
  assert.throws(() => aggregateScenario(scenario, [...samples.slice(0, 2), {...samples[2], browserVersion: 'other'}],
    'sample', budgets), /mixed browser/);
  assert.throws(() => validateBudgets({bad: 12}), /invalid budget/);
  assert.throws(() => validateBudgets({startupMs: -1}), /invalid budget/);
  assert.throws(() => percentile([], 0.9), /invalid percentile/);
  assert.throws(() => percentile([2, -1], 0.9), /invalid percentile/);
  assert.equal(percentile([90, 5, 8, 12, 10], 0.5), 10);
});

test('release comparison rejects different workloads and browser versions', () => {
  const scenario = {name: 'cold', samples: 1, actions: ['filter']};
  const budgets = validateBudgets();
  const base = aggregateScenario(scenario, [measurement(1, 100)], 'sample', budgets);
  const candidate = aggregateScenario(scenario, [measurement(1, 90)], 'sample', budgets);
  const left = {build: {id: 'a', initialGzipBytes: 20, totalScriptBytes: 100}, scenarios: [base]};
  const right = {build: {id: 'b', initialGzipBytes: 12, totalScriptBytes: 120}, scenarios: [candidate]};
  const diff = compareReleases(left, right);
  assert.equal(diff.initialGzipDelta, -8);
  assert.equal(diff.totalScriptDelta, 20);
  assert.equal(diff.differences[0].p90Delta.startupMs, -10);
  assert.throws(() => compareReleases(left, {...right, scenarios: []}), /incomparable/);
  assert.throws(() => compareReleases(left, {...right, scenarios: [{...candidate, browserVersion: 'new'}]}), /incomparable/);
});
