import {promises as fs} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {validateManifest} from '../build/artifacts.js';
import {validateScenarios} from '../lab/scenarios.js';
import {summarizeResources, validateObservedScripts} from '../lab/measurements.js';
import {validateCoverage} from '../lab/coverage.js';
import {evaluateBuild, compareReleases, validateBudgets} from './budgets.js';

function assertEqual(actual, expected, message) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(message);
  }
}

function checkMeasurement(measurement, scenario, manifest) {
  validateCoverage(measurement.coverage, manifest, scenario.actions);
  const data = measurement.observed;
  if (!data || !data.initial || !data.filtered ||
      !Array.isArray(data.initial.ids) || !Array.isArray(data.filtered.ids)) {
    throw new Error('incomplete browser observations');
  }
  for (const list of [data.initial, data.filtered]) {
    if (!Number.isInteger(list.count) || list.count < list.ids.length ||
        list.ids.length !== Math.min(list.count, 30) ||
        list.count > scenario.orderCount || new Set(list.ids).size !== list.ids.length) {
      throw new Error('inconsistent browser order count');
    }
  }
  if (scenario.actions.includes('detail') && data.detailId !== data.filtered.ids[0]) {
    throw new Error('detail observation mismatch');
  }
  if (scenario.actions.includes('compare')) {
    assertEqual(data.comparisonIds, data.filtered.ids.slice(0, 2), 'comparison observation mismatch');
  }
  if (!Array.isArray(measurement.resources) || !Array.isArray(measurement.history)) {
    throw new Error('resource evidence missing');
  }
  for (const resource of measurement.resources) {
    if (resource.kind === 'script') {
      const asset = manifest.assets[resource.name];
      if (asset?.type !== 'script' || asset.bytes !== resource.decodedBytes) {
        throw new Error('resource does not match build asset');
      }
    }
    for (const field of ['transferBytes', 'encodedBytes', 'decodedBytes', 'durationMs', 'startMs']) {
      if (!Number.isFinite(resource[field]) || resource[field] < 0) {
        throw new Error('invalid resource ' + field);
      }
    }
    if (resource.cached !== (resource.transferBytes === 0 && resource.encodedBytes > 0)) {
      throw new Error('inconsistent cached resource');
    }
  }
  const summary = summarizeResources(measurement.resources);
  assertEqual(measurement.grouped, summary, 'resource totals do not match evidence');
  validateObservedScripts(manifest, summary, scenario.actions);
  for (const request of measurement.history) {
    if (request.status !== 200 && request.status !== 204) {
      throw new Error('unsuccessful HTTP request in measurement');
    }
  }
}

export async function readReport(filename) {
  const report = JSON.parse(await fs.readFile(filename, 'utf8'));
  verifyReport(report);
  return report;
}

export function verifyReport(report) {
  if (report.schema !== 1 || !Array.isArray(report.results) ||
      !Array.isArray(report.evidence) || report.results.length !== report.evidence.length ||
      report.results.length < 1 || report.results.length > 2) {
    throw new Error('invalid report');
  }
  const results = [];
  const variants = new Set();
  for (let index = 0; index < report.results.length; index++) {
    const stored = report.results[index];
    const evidence = report.evidence[index];
    const manifest = validateManifest(evidence.manifest);
    if (variants.has(manifest.variant)) throw new Error('duplicate build variant');
    variants.add(manifest.variant);
    const scenarios = validateScenarios(stored.scenarios.map(item => item.scenario));
    for (const measurement of evidence.measurements) {
      const scenario = scenarios.find(item => item.name === measurement.scenario);
      if (!scenario) throw new Error('unknown evidence scenario');
      checkMeasurement(measurement, scenario, manifest);
    }
    const result = evaluateBuild(manifest, scenarios, evidence.measurements, stored.budgets);
    assertEqual(result, stored, 'stored budget results do not match evidence');
    results.push(result);
  }
  const comparison = results.length === 2 ? compareReleases(...results) : null;
  assertEqual(report.comparison, comparison, 'comparison does not match evidence');
  assertEqual(report.passed, results.every(item => item.passed), 'incorrect release verdict');
  return results;
}

export function reevaluateReport(report, budgets) {
  verifyReport(report);
  const limits = validateBudgets(budgets);
  const results = report.results.map((stored, index) => {
    const evidence = report.evidence[index];
    return evaluateBuild(evidence.manifest, stored.scenarios.map(item => item.scenario),
      evidence.measurements, limits);
  });
  return {
    ...report,
    results,
    comparison: results.length === 2 ? compareReleases(...results) : null,
    passed: results.every(result => result.passed),
  };
}
