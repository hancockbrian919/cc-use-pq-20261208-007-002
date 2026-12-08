import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {auditMarket} from '../src/release/audit.js';
import {readReport, verifyReport, reevaluateReport} from '../src/release/replay.js';
import {formatReport, saveReport} from '../src/release/report.js';
import {buildMarket, lazyAssets, entryClosure} from '../src/build/artifacts.js';
import {validateScenario} from '../src/lab/scenarios.js';
import {launchBrowser, executeSample} from '../src/lab/browser.js';
import {serveBuild} from '../src/lab/server.js';
import {selectOrders} from '../src/market/catalog.js';

let directory;
let report;
let filename;
const scenarios = [
  {
    name: 'small-detail',
    orderCount: 96,
    sector: 'culture',
    actions: ['filter', 'detail', 'compare'],
    latencyMs: 15,
    bandwidthKbps: 10000,
    samples: 1,
  },
  {
    name: 'mobile-filter-only',
    orderCount: 240,
    sector: 'industry',
    actions: ['filter'],
    viewport: {width: 390, height: 844},
    latencyMs: 30,
    bandwidthKbps: 4000,
    cpuRate: 2,
    samples: 1,
  },
];

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'release-test-'));
  const audited = await auditMarket({scenarios, output: directory});
  report = audited.report;
  filename = path.join(audited.location, 'report.json');
});

after(async () => {
  await fs.rm(directory, {recursive: true, force: true});
});

test('real Chromium compares equivalent workflows in actual single bundle and split assets', () => {
  assert.equal(report.results.length, 2);
  const [single, split] = report.evidence;
  assert.equal(single.manifest.variant, 'single');
  assert.equal(split.manifest.variant, 'split');
  assert.notEqual(single.manifest.id, split.manifest.id);
  assert.equal(single.measurements.length, 2);
  assert.equal(split.measurements.length, 2);
  assert.ok(report.comparison.initialGzipDelta < 0);
  for (const [index, candidate] of split.measurements.entries()) {
    const baseline = single.measurements[index];
    assert.equal(candidate.browserVersion, baseline.browserVersion);
    assert.equal(candidate.buildId, split.manifest.id);
    assert.deepEqual(candidate.observed, baseline.observed);
    const scriptNames = new Set(candidate.grouped.startup.scripts);
    assert.deepEqual(scriptNames, entryClosure(split.manifest));
    assert.equal(candidate.navigation.transferBytes > 0, true);
    assert.ok(candidate.grouped.startup.dataTransferBytes > 0);
    assert.equal(candidate.grouped.startup.cacheHits, 0);
    assert.ok(candidate.durations.startup > 0);
    assert.ok(candidate.durations.filter >= 0);
    assert.ok(candidate.history.some(item => item.path === '/api/orders' && item.status === 200));
    assert.ok(candidate.coverage[0].cumulative.some(item => item.name === split.manifest.entry && item.used > 0));
  }
  const detailed = split.measurements[0];
  const lazy = lazyAssets(split.manifest);
  assert.ok(detailed.grouped.detail.scripts.some(name => lazy.includes(name)));
  assert.equal(detailed.observed.comparisonIds.length, 2);
  assert.equal(detailed.observed.detailId, detailed.observed.filtered.ids[0]);
  assert.ok(detailed.history.some(item => item.path === '/api/orders/' + detailed.observed.detailId));
  assert.ok(detailed.coverage[2].cumulative.some(item => lazy.includes(item.name) && item.used > 0));
  assert.equal(split.measurements[1].grouped.detail.requests, 0);
  assert.ok(lazy.every(name => !split.measurements[1].resources.some(item => item.name === name)));
  assert.equal(split.measurements[1].durations.detail, undefined);
});

test('report persists original evidence and may be reevaluated against tighter budgets', async () => {
  const parsed = await readReport(filename);
  assert.deepEqual(parsed, report);
  const confirmed = verifyReport(parsed);
  assert.deepEqual(confirmed, report.results);
  const tighter = reevaluateReport(parsed, {startupMs: 0, totalScriptBytes: 0});
  assert.equal(tighter.passed, false);
  assert.deepEqual(tighter.evidence, parsed.evidence);
  assert.equal(tighter.comparison.initialGzipDelta, parsed.comparison.initialGzipDelta);
  assert.ok(tighter.results.every(item => !item.passed));
  const text = formatReport(tighter);
  assert.match(text, /FAIL startupMs/);
  assert.match(text, /Candidate minus baseline/);
  const saved = await saveReport(directory, tighter);
  assert.notEqual(saved, path.dirname(filename));
  const written = await readReport(path.join(saved, 'report.json'));
  assert.deepEqual(written, tighter);
  assert.deepEqual(await readReport(filename), report);
  const subdirs = await fs.readdir(directory);
  assert.ok(subdirs.every(name => !name.startsWith('.report-')));
});

test('report consistency rejects forged verdict, altered sample counts and mismatched browser evidence', () => {
  const incorrect = structuredClone(report);
  incorrect.passed = !incorrect.passed;
  assert.throws(() => verifyReport(incorrect), /incorrect release verdict/);
  const altered = structuredClone(report);
  altered.evidence[0].measurements[0].grouped.startup.transferBytes++;
  assert.throws(() => verifyReport(altered), /resource totals/);
  const incomplete = structuredClone(report);
  incomplete.evidence[0].measurements.pop();
  assert.throws(() => verifyReport(incomplete), /incomplete/);
  const wrongDetails = structuredClone(report);
  wrongDetails.evidence[1].measurements[0].observed.detailId = 'OP-99999';
  assert.throws(() => verifyReport(wrongDetails), /detail observation/);
  const wrongAsset = structuredClone(report);
  wrongAsset.evidence[1].measurements[0].resources.find(resource => resource.kind === 'script').decodedBytes++;
  assert.throws(() => verifyReport(wrongAsset), /does not match build/);
  const changedComparison = structuredClone(report);
  changedComparison.comparison.initialGzipDelta++;
  assert.throws(() => verifyReport(changedComparison), /comparison does not match/);
  const badStatus = structuredClone(report);
  badStatus.evidence[0].measurements[0].history[0].status = 500;
  assert.throws(() => verifyReport(badStatus), /unsuccessful HTTP/);
});

test('actual browser filtering, paging, and comparison persist across navigation within the market', async () => {
  const root = path.join(directory, 'manual');
  await buildMarket(root);
  const scenario = validateScenario({name: 'manual', orderCount: 120, actions: ['filter']});
  const server = await serveBuild(root, scenario);
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(server.origin);
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    const expected = selectOrders(server.orders, {});
    const first = expected[0].id;
    await page.locator('[data-select="' + first + '"]').click();
    assert.equal(await page.locator('#selection-count').textContent(), '1');
    await page.locator('#next').click();
    assert.match(await page.locator('#page-number').textContent(), /^2 /);
    const ids = await page.locator('article').evaluateAll(items => items.map(item => item.dataset.order));
    assert.deepEqual(ids, expected.slice(30, 60).map(item => item.id));
    await page.locator('#sector').selectOption('public');
    await page.locator('#filter').click();
    assert.equal(await page.locator('#selection-count').textContent(), '1');
    const filtered = selectOrders(server.orders, {sector: 'public'});
    assert.equal(await page.locator('#results').getAttribute('data-count'), String(filtered.length));
    await page.locator('#compare').click();
    await page.waitForFunction(() => document.getElementById('panel').dataset.comparisonCount === '1');
    assert.equal(await page.locator('#panel table tr').count(), 2);
    assert.match(await page.locator('#panel').textContent(), new RegExp(expected[0].title));
    await page.locator('#close').click();
    assert.equal(await page.locator('#panel').isVisible(), false);
    await page.locator('input[name=text]').fill('no-match');
    await page.locator('#filter').click();
    assert.equal(await page.locator('#results').getAttribute('data-count'), '0');
    assert.equal(await page.locator('#previous').isDisabled(), true);
    assert.equal(await page.locator('#next').isDisabled(), true);
    assert.equal(await page.locator('#selection-count').textContent(), '1');
    await page.close();
  } finally {
    await browser.close();
    await server.close();
  }
});

test('real detail response delay is included in detail phase and samples retain separate identity', async () => {
  const root = path.join(directory, 'delayed');
  const manifest = await buildMarket(root);
  const scenario = validateScenario({
    name: 'delayed-detail',
    orderCount: 80,
    sector: 'culture',
    actions: ['filter', 'detail'],
    detailDelayMs: 180,
  });
  const browser = await launchBrowser();
  try {
    const result = await executeSample(browser, root, scenario, 1);
    assert.equal(result.buildId, manifest.id);
    const request = result.history.find(item => item.path === '/api/orders/' + result.observed.detailId);
    assert.ok(request.elapsedMs >= 170);
    assert.ok(result.durations.detail >= 170);
    assert.ok(result.grouped.detail.dataTransferBytes > 0);
    assert.equal(result.grouped.compare.requests, 0);
    assert.equal(result.sample, 1);
  } finally {
    await browser.close();
  }
});
