import os from 'node:os';
import path from 'node:path';
import {promises as fs} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {buildMarket} from '../build/artifacts.js';
import {launchBrowser, executeRevisitSample} from '../lab/browser.js';
import {validateRevisitScenarios} from '../lab/scenarios.js';
import {generateOrders, reviseCatalogOrders} from '../market/catalog.js';
import {
  checkMeasurementEvidence,
  compareVisitTransfers,
  validateRevisitEvidence,
} from '../lab/measurements.js';
import {
  evaluateRevisitBuild,
  compareRevisitReleases,
  validateBudgets,
} from './budgets.js';
import {saveReport} from './report.js';

function assertEqual(actual, expected, message) {
  if (!isDeepStrictEqual(actual, expected)) throw new Error(message);
}

// Cross-checks the two independent cache signals: Resource Timing and Playwright/CDP.
function checkNetworkTrace(measurement, visit) {
  const trace = measurement.networkTrace;
  if (!Array.isArray(trace) || !trace.length) throw new Error(visit + ' network trace missing');
  const byPath = new Map(trace.map(item => [item.path, item]));
  for (const resource of measurement.resources) {
    if (resource.name === 'favicon.ico') continue;
    const item = byPath.get('/' + resource.name);
    if (!item) throw new Error(visit + ' trace missing response for ' + resource.name);
    if (resource.cached !== item.fromCache) {
      throw new Error(visit + ' cache evidence disagrees for ' + resource.name);
    }
  }
  for (const item of trace) {
    if (item.fromServiceWorker) throw new Error('service worker served a response');
    if (item.status !== 200 && item.status !== 204) throw new Error('unsuccessful traced response');
  }
}

// The revisit must hit the network for its directory, while immutable static
// artifacts are reused. The HTML document is no-store and is always revalidated.
function checkDataFreshness(pair, manifest) {
  const warmTrace = pair.revisit.networkTrace;
  const dataResponses = warmTrace.filter(item => item.path.startsWith('/api/'));
  if (!dataResponses.length) throw new Error('revisit fetched no directory data');
  for (const item of dataResponses) {
    if (item.fromCache) throw new Error('revisit served stale catalog from cache: ' + item.path);
    if (String(item.catalogRevision) !== String(pair.revision.sequence)) {
      throw new Error('revisit data did not come from the revised catalog: ' + item.path);
    }
  }
  const staticNames = new Set(Object.keys(manifest.assets)
    .filter(name => manifest.assets[name].type !== 'document'));
  const coldStatic = new Set(pair.first.networkTrace
    .filter(item => staticNames.has(item.path.replace(/^\//, '')))
    .map(item => item.path));
  const warmStatic = warmTrace.filter(item => staticNames.has(item.path.replace(/^\//, '')));
  if (!warmStatic.length) throw new Error('revisit trace recorded no static asset responses');
  // Only artifacts already fetched on the first visit must be cache-reused. A lazy chunk
  // first requested during the revisit is legitimately transferred (and never counted as
  // a startup cache hit; validateRevisitEvidence enforces that separately).
  const retransferred = warmStatic.find(item => coldStatic.has(item.path) && !item.fromCache);
  if (retransferred) {
    throw new Error('revisit retransferred an immutable static asset: ' + retransferred.path);
  }
  const document = warmTrace.find(item => item.path === '/');
  if (!document || document.fromCache) {
    throw new Error('revisit document must be revalidated over the network');
  }
  const coldTrace = pair.first.networkTrace;
  if (coldTrace.some(item => item.fromCache)) {
    throw new Error('first visit recorded a cache hit in an empty cache');
  }
}

function checkPair(pair, scenario, manifest) {
  if (pair.buildId !== manifest.id || pair.variant !== manifest.variant ||
      pair.scenario !== scenario.name) {
    throw new Error('revisit pair identity mismatch');
  }
  checkMeasurementEvidence(pair.first, scenario, manifest, scenario.initialActions);
  checkMeasurementEvidence(pair.revisit, scenario, manifest, scenario.revisitActions);
  if ((pair.first.visit ?? 'cold') !== 'cold' || pair.revisit.visit !== 'warm') {
    throw new Error('revisit pair visit labels missing');
  }
  checkNetworkTrace(pair.first, 'first visit');
  checkNetworkTrace(pair.revisit, 'revisit');
  checkDataFreshness(pair, manifest);
  // Reconstruct both directory generations deterministically from the stored revision.
  const initialOrders = generateOrders(scenario.orderCount);
  const revised = reviseCatalogOrders(initialOrders, scenario.revision);
  const expectedRevision = {
    sequence: 1,
    closedIds: revised.closedIds,
    repriced: revised.repriced,
  };
  assertEqual(pair.revision, expectedRevision, 'stored revision does not match scenario');
  validateRevisitEvidence({
    first: pair.first,
    revisit: pair.revisit,
    scenario,
    manifest,
    initialOrders,
    revisedOrders: revised.orders,
    revision: expectedRevision,
  });
  const delta = compareVisitTransfers(pair.first, pair.revisit);
  return {delta, revisedOrders: revised.orders};
}

export async function auditRevisits({scenarios, budgets, variants = ['single', 'split'], output}) {
  scenarios = validateRevisitScenarios(scenarios);
  budgets = validateBudgets(budgets);
  if (!variants.length || variants.length > 2 ||
      new Set(variants).size !== variants.length ||
      variants.some(variant => !['single', 'split'].includes(variant))) {
    throw new Error('invalid audit variants');
  }
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'market-revisit-'));
  let browser;
  try {
    const builds = [];
    for (const variant of variants) {
      const root = path.join(temp, variant);
      builds.push({root, manifest: await buildMarket(root, variant), pairs: []});
    }
    browser = await launchBrowser();
    // Each sample pair runs in its own fresh browser context, so experiment groups
    // never inherit another group's cache. Variants are interleaved per scenario/sample.
    for (const scenario of scenarios) {
      for (let sample = 1; sample <= scenario.samples; sample++) {
        for (const build of builds) {
          build.pairs.push(await executeRevisitSample(browser, build.root, scenario, sample));
        }
      }
    }
    const results = builds.map(build => {
      for (const pair of build.pairs) checkPair(pair,
        scenarios.find(item => item.name === pair.scenario), build.manifest);
      return evaluateRevisitBuild(build.manifest, scenarios, build.pairs, budgets);
    });
    const report = {
      schema: 2,
      kind: 'revisit',
      createdAt: new Date().toISOString(),
      results,
      evidence: builds.map(build => ({manifest: build.manifest, pairs: build.pairs})),
      comparison: results.length === 2 ? compareRevisitReleases(...results) : null,
      passed: results.every(result => result.passed),
    };
    const location = await saveReport(output, report);
    return {report, location};
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      await fs.rm(temp, {recursive: true, force: true});
    }
  }
}

export function verifyRevisitReport(report) {
  if (report.schema !== 2 || report.kind !== 'revisit' || !Array.isArray(report.results) ||
      !Array.isArray(report.evidence) || report.results.length !== report.evidence.length ||
      report.results.length < 1 || report.results.length > 2) {
    throw new Error('invalid revisit report');
  }
  const results = [];
  const variants = new Set();
  for (let index = 0; index < report.results.length; index++) {
    const stored = report.results[index];
    const evidence = report.evidence[index];
    const manifest = evidence.manifest;
    if (variants.has(manifest.variant)) throw new Error('duplicate build variant');
    variants.add(manifest.variant);
    const scenarios = validateRevisitScenarios(stored.scenarios.map(item => item.scenario));
    const names = new Set(scenarios.map(item => item.name));
    if (evidence.pairs.some(pair => !names.has(pair.scenario))) {
      throw new Error('unknown evidence scenario');
    }
    for (const pair of evidence.pairs) {
      const scenario = scenarios.find(item => item.name === pair.scenario);
      checkPair(pair, scenario, manifest);
    }
    const result = evaluateRevisitBuild(manifest, scenarios, evidence.pairs, stored.budgets);
    assertEqual(result, stored, 'stored revisit results do not match evidence');
    results.push(result);
  }
  const comparison = results.length === 2 ? compareRevisitReleases(...results) : null;
  assertEqual(report.comparison, comparison, 'revisit comparison does not match evidence');
  assertEqual(report.passed, results.every(item => item.passed), 'incorrect release verdict');
  return results;
}

export function reevaluateRevisitReport(report, budgets) {
  verifyRevisitReport(report);
  const limits = validateBudgets(budgets);
  const results = report.results.map((stored, index) => {
    const evidence = report.evidence[index];
    const scenarios = validateRevisitScenarios(stored.scenarios.map(item => item.scenario));
    return evaluateRevisitBuild(evidence.manifest, scenarios, evidence.pairs, limits);
  });
  return {
    ...report,
    results,
    comparison: results.length === 2 ? compareRevisitReleases(...results) : null,
    passed: results.every(result => result.passed),
  };
}
