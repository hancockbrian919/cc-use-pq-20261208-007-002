import {promises as fs} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {validateManifest} from '../build/artifacts.js';
import {validateScenarios} from '../lab/scenarios.js';
import {checkMeasurementEvidence} from '../lab/measurements.js';
import {evaluateBuild, compareReleases, validateBudgets} from './budgets.js';
import {verifyRevisitReport, reevaluateRevisitReport} from './revisit.js';

function assertEqual(actual, expected, message) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(message);
  }
}

function checkMeasurement(measurement, scenario, manifest) {
  checkMeasurementEvidence(measurement, scenario, manifest, scenario.actions);
}

export async function readReport(filename) {
  const report = JSON.parse(await fs.readFile(filename, 'utf8'));
  verifyReport(report);
  return report;
}

export function verifyReport(report) {
  if (report.kind === 'revisit') return verifyRevisitReport(report);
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
  if (report.kind === 'revisit') return reevaluateRevisitReport(report, budgets);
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
