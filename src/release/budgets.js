import {buildSummary} from '../build/artifacts.js';

export const defaultBudgets = {
  initialGzipBytes: 16000,
  totalScriptBytes: 60000,
  startupMs: 5500,
  filterMs: 700,
  detailMs: 3000,
  compareMs: 1200,
  startupTransferBytes: 700000,
  blockingMs: 700,
};

const units = {
  initialGzipBytes: 'bytes',
  totalScriptBytes: 'bytes',
  startupMs: 'ms',
  filterMs: 'ms',
  detailMs: 'ms',
  compareMs: 'ms',
  startupTransferBytes: 'bytes',
  blockingMs: 'ms',
};

export function validateBudgets(input = {}) {
  const budgets = {...defaultBudgets, ...input};
  for (const [key, value] of Object.entries(budgets)) {
    if (!Object.hasOwn(units, key) || !Number.isFinite(value) || value < 0) {
      throw new Error('invalid budget ' + key);
    }
  }
  return budgets;
}

export function percentile(values, fraction) {
  if (!values.length || fraction <= 0 || fraction > 1 ||
      values.some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error('invalid percentile input');
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

function summarize(values) {
  return {
    count: values.length,
    min: Math.min(...values),
    median: percentile(values, 0.5),
    p90: percentile(values, 0.9),
    max: Math.max(...values),
  };
}

function check(key, actual, budgets) {
  const limit = budgets[key];
  return {
    metric: key,
    unit: units[key],
    actual,
    limit,
    passed: actual <= limit,
    excess: Math.max(0, actual - limit),
  };
}

export function aggregateScenario(scenario, measurements, buildId, budgets) {
  const seen = new Set();
  let version;
  for (const measurement of measurements) {
    if (measurement.buildId !== buildId || measurement.scenario !== scenario.name ||
        !Number.isInteger(measurement.sample) || measurement.sample < 1 ||
        measurement.sample > scenario.samples || seen.has(measurement.sample)) {
      throw new Error('sample identity mismatch');
    }
    seen.add(measurement.sample);
    if (version && version !== measurement.browserVersion) throw new Error('mixed browser versions');
    version = measurement.browserVersion;
    const actions = Object.keys(measurement.durations);
    if (JSON.stringify(actions) !== JSON.stringify(['startup', ...scenario.actions])) {
      throw new Error('sample actions mismatch');
    }
  }
  if (seen.size !== scenario.samples) throw new Error('incomplete sample population');
  const metrics = {};
  for (const phase of ['startup', ...scenario.actions]) {
    metrics[phase + 'Ms'] = summarize(measurements.map(item => item.durations[phase]));
  }
  metrics.startupTransferBytes = summarize(measurements.map(item =>
    item.navigation.transferBytes + item.grouped.startup.transferBytes));
  metrics.blockingMs = summarize(measurements.map(item => Object.values(item.longTasks)
    .reduce((sum, phase) => sum + phase.blockingMs, 0)));
  const checks = Object.entries(metrics).map(([key, summary]) => check(key, summary.p90, budgets));
  return {
    scenario,
    browserVersion: version,
    metrics,
    checks,
    passed: checks.every(result => result.passed),
  };
}

export function evaluateBuild(manifest, scenarios, measurements, input) {
  const budgets = validateBudgets(input);
  const build = buildSummary(manifest);
  const assetChecks = [
    check('initialGzipBytes', build.initialGzipBytes, budgets),
    check('totalScriptBytes', build.totalScriptBytes, budgets),
  ];
  const names = new Set(scenarios.map(scenario => scenario.name));
  if (measurements.some(item => !names.has(item.scenario))) throw new Error('unexpected scenario');
  const summaries = scenarios.map(scenario => aggregateScenario(
    scenario,
    measurements.filter(item => item.scenario === scenario.name),
    manifest.id,
    budgets,
  ));
  return {
    build,
    budgets,
    assetChecks,
    scenarios: summaries,
    passed: assetChecks.every(item => item.passed) && summaries.every(item => item.passed),
  };
}

export function compareReleases(left, right) {
  if (left.scenarios.length !== right.scenarios.length) {
    throw new Error('incomparable scenario sets');
  }
  const differences = left.scenarios.map((baseline, index) => {
    const candidate = right.scenarios[index];
    if (JSON.stringify(baseline.scenario) !== JSON.stringify(candidate.scenario) ||
        baseline.browserVersion !== candidate.browserVersion) {
      throw new Error('incomparable scenario or browser');
    }
    const metrics = {};
    for (const [key, summary] of Object.entries(baseline.metrics)) {
      metrics[key] = candidate.metrics[key].p90 - summary.p90;
    }
    return {name: baseline.scenario.name, p90Delta: metrics};
  });
  return {
    baseline: left.build.id,
    candidate: right.build.id,
    initialGzipDelta: right.build.initialGzipBytes - left.build.initialGzipBytes,
    totalScriptDelta: right.build.totalScriptBytes - left.build.totalScriptBytes,
    differences,
  };
}
