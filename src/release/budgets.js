import {buildSummary} from '../build/artifacts.js';
import {totalTransferBytes, compareVisitTransfers} from '../lab/measurements.js';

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

export function check(key, actual, budgets) {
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

export const checkBudget = check;

export function summarizeMetric(values) {
  return summarize(values);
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

function blockingTotal(measurement) {
  return Object.values(measurement.longTasks).reduce((sum, phase) => sum + phase.blockingMs, 0);
}

// Cold and warm visits each get their own budget conclusion for the actions actually run.
export function aggregateRevisitVisit(scenario, measurements, buildId, budgets, visit, actions) {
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
    const observed = Object.keys(measurement.durations);
    if (JSON.stringify(observed) !== JSON.stringify(['startup', ...actions])) {
      throw new Error('sample actions mismatch');
    }
  }
  if (seen.size !== scenario.samples) throw new Error('incomplete sample population');
  const phases = ['startup', ...actions];
  const metrics = {};
  for (const phase of phases) {
    metrics[phase + 'Ms'] = summarize(measurements.map(item => item.durations[phase]));
  }
  metrics.startupTransferBytes = summarize(measurements.map(item =>
    item.navigation.transferBytes + item.grouped.startup.transferBytes));
  metrics.blockingMs = summarize(measurements.map(blockingTotal));
  // The revisit also reports whole-visit transfer (no budget limit; used for cold/warm delta).
  metrics.totalTransferBytes = summarize(measurements.map(totalTransferBytes));
  const checks = Object.entries(metrics)
    .filter(([key]) => Object.hasOwn(units, key))
    .map(([key, summary]) => check(key, summary.p90, budgets));
  return {visit, actions, browserVersion: version, metrics, checks,
    passed: checks.every(item => item.passed)};
}

export function evaluateRevisitBuild(manifest, scenarios, pairs, input) {
  const budgets = validateBudgets(input);
  const build = buildSummary(manifest);
  const assetChecks = [
    check('initialGzipBytes', build.initialGzipBytes, budgets),
    check('totalScriptBytes', build.totalScriptBytes, budgets),
  ];
  const names = new Set(scenarios.map(scenario => scenario.name));
  if (pairs.some(pair => !names.has(pair.scenario))) throw new Error('unexpected scenario');
  const summaries = scenarios.map(scenario => {
    const scenarioPairs = pairs.filter(pair => pair.scenario === scenario.name);
    if (scenarioPairs.length !== scenario.samples) throw new Error('incomplete revisit population');
    const first = scenarioPairs.map(pair => pair.first);
    const revisit = scenarioPairs.map(pair => pair.revisit);
    const cold = aggregateRevisitVisit(
      scenario, first, manifest.id, budgets, 'cold', scenario.initialActions);
    const warm = aggregateRevisitVisit(
      scenario, revisit, manifest.id, budgets, 'warm', scenario.revisitActions);
    const transferDeltas = scenarioPairs.map(pair => compareVisitTransfers(pair.first, pair.revisit));
    const saved = summarize(transferDeltas.map(item => item.savedTransferBytes));
    const warmTransfer = summarize(transferDeltas.map(item => item.revisitTotalTransferBytes));
    const cacheReuse = summarize(transferDeltas.map(item => item.revisitCacheReuseBytes));
    return {
      scenario,
      cold,
      warm,
      transferDelta: {
        savedTransferBytes: saved,
        revisitTotalTransferBytes: warmTransfer,
        cacheReuseBytes: cacheReuse,
        byPhase: transferDeltas[0].byPhase,
      },
      passed: cold.passed && warm.passed,
    };
  });
  return {
    kind: 'revisit',
    build,
    budgets,
    assetChecks,
    scenarios: summaries,
    passed: assetChecks.every(item => item.passed) && summaries.every(item => item.passed),
  };
}

export function compareRevisitReleases(left, right) {
  if (left.scenarios.length !== right.scenarios.length) {
    throw new Error('incomparable revisit scenario sets');
  }
  const differences = left.scenarios.map((baseline, index) => {
    const candidate = right.scenarios[index];
    if (JSON.stringify(baseline.scenario) !== JSON.stringify(candidate.scenario) ||
        baseline.cold.browserVersion !== candidate.cold.browserVersion ||
        baseline.warm.browserVersion !== candidate.warm.browserVersion) {
      throw new Error('incomparable revisit scenario or browser');
    }
    const visitDelta = visit => {
      const metrics = {};
      for (const [key, summary] of Object.entries(baseline[visit].metrics)) {
        if (!Object.hasOwn(units, key)) continue;
        metrics[key] = candidate[visit].metrics[key].p90 - summary.p90;
      }
      return metrics;
    };
    return {
      name: baseline.scenario.name,
      coldP90Delta: visitDelta('cold'),
      warmP90Delta: visitDelta('warm'),
      savedTransferDelta:
        candidate.transferDelta.savedTransferBytes.p90 -
        baseline.transferDelta.savedTransferBytes.p90,
    };
  });
  return {
    kind: 'revisit',
    baseline: left.build.id,
    candidate: right.build.id,
    initialGzipDelta: right.build.initialGzipBytes - left.build.initialGzipBytes,
    totalScriptDelta: right.build.totalScriptBytes - left.build.totalScriptBytes,
    differences,
  };
}
