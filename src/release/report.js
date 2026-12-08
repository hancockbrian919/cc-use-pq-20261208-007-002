import {promises as fs} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

export async function saveReport(directory, report) {
  await fs.mkdir(directory, {recursive: true});
  const id = randomUUID();
  const stage = await fs.mkdtemp(path.join(directory, '.report-'));
  const destination = path.join(directory, id);
  try {
    await fs.writeFile(path.join(stage, 'report.json'), JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
    await fs.writeFile(path.join(stage, 'summary.txt'), formatReport(report), {flag: 'wx'});
    await fs.rename(stage, destination);
    return destination;
  } finally {
    await fs.rm(stage, {recursive: true, force: true});
  }
}

export function formatReport(report) {
  if (report.kind === 'revisit') return formatRevisitReport(report);
  const lines = ['Opportunity pool browser performance audit', ''];
  for (const result of report.results) {
    lines.push(result.build.variant + ' ' + result.build.id, result.passed ? 'PASS' : 'FAIL');
    for (const check of result.assetChecks) {
      lines.push(formatCheck(check));
    }
    for (const sample of result.scenarios) {
      lines.push('Scenario ' + sample.scenario.name + ' (Chromium ' + sample.browserVersion + ')');
      for (const check of sample.checks) {
        lines.push(formatCheck(check));
      }
    }
    lines.push('');
  }
  if (report.comparison) {
    lines.push('Candidate minus baseline',
      'Initial gzip bytes: ' + report.comparison.initialGzipDelta,
      'Total script bytes: ' + report.comparison.totalScriptDelta);
    for (const difference of report.comparison.differences) {
      lines.push(difference.name);
      for (const [metric, delta] of Object.entries(difference.p90Delta)) {
        lines.push('  ' + metric + ' ' + delta.toFixed(2));
      }
    }
  }
  return lines.join('\n') + '\n';
}

function formatCheck(check) {
  return '  ' + (check.passed ? 'PASS' : 'FAIL') + ' ' + check.metric + ' ' +
    check.actual.toFixed(2) + ' / ' + check.limit + ' ' + check.unit;
}

function formatVisit(visit) {
  const lines = [
    ' ' + visit.visit.toUpperCase() + ' visit (' + visit.actions.join(', ') + ')',
  ];
  for (const check of visit.checks) lines.push(formatCheck(check));
  const transfer = visit.metrics.totalTransferBytes;
  lines.push('  INFO totalTransferBytes p90 ' + transfer.p90.toFixed(2) + ' bytes (no budget limit)');
  return lines;
}

export function formatRevisitReport(report) {
  const lines = ['Opportunity pool cold/warm revisit audit', ''];
  for (const result of report.results) {
    lines.push(result.build.variant + ' ' + result.build.id, result.passed ? 'PASS' : 'FAIL');
    for (const check of result.assetChecks) lines.push(formatCheck(check));
    for (const sample of result.scenarios) {
      lines.push('Scenario ' + sample.scenario.name +
        ' (Chromium ' + sample.cold.browserVersion + ')');
      lines.push(...formatVisit(sample.cold));
      lines.push(...formatVisit(sample.warm));
      const delta = sample.transferDelta;
      lines.push(' Transfer delta (first minus revisit), p90');
      lines.push('  savedTransferBytes ' + delta.savedTransferBytes.p90.toFixed(2) +
        ' / median ' + delta.savedTransferBytes.median.toFixed(2));
      lines.push('  revisitTotalTransferBytes ' +
        delta.revisitTotalTransferBytes.p90.toFixed(2));
      lines.push('  revisitCacheReuseBytes ' + delta.cacheReuseBytes.p90.toFixed(2));
      for (const [phase, row] of Object.entries(delta.byPhase)) {
        lines.push('  ' + phase + ': first ' + row.firstTransferBytes +
          ' -> revisit ' + row.revisitTransferBytes +
          ' (saved ' + row.savedBytes + ', cacheHits ' + row.revisitCacheHits +
          '/' + row.revisitRequests + ')');
      }
    }
    lines.push('');
  }
  if (report.comparison) {
    lines.push('Candidate minus baseline',
      'Initial gzip bytes: ' + report.comparison.initialGzipDelta,
      'Total script bytes: ' + report.comparison.totalScriptDelta);
    for (const difference of report.comparison.differences) {
      lines.push(difference.name);
      lines.push('  cold p90 deltas');
      for (const [metric, delta] of Object.entries(difference.coldP90Delta)) {
        lines.push('    ' + metric + ' ' + delta.toFixed(2));
      }
      lines.push('  warm p90 deltas');
      for (const [metric, delta] of Object.entries(difference.warmP90Delta)) {
        lines.push('    ' + metric + ' ' + delta.toFixed(2));
      }
      lines.push('  savedTransferDelta ' + difference.savedTransferDelta.toFixed(2));
    }
  }
  return lines.join('\n') + '\n';
}
