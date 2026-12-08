import {promises as fs} from 'node:fs';
import {parseArgs} from 'node:util';
import {auditMarket} from './release/audit.js';
import {auditRevisits} from './release/revisit.js';
import {buildMarket, buildSummary} from './build/artifacts.js';
import {serveBuild} from './lab/server.js';
import {defaultScenarios, defaultRevisitScenarios, validateScenario} from './lab/scenarios.js';
import {formatReport} from './release/report.js';
import {readReport, reevaluateReport} from './release/replay.js';

const {positionals, values} = parseArgs({
  allowPositionals: true,
  options: {
    variant: {type: 'string'},
    output: {type: 'string'},
    config: {type: 'string'},
    build: {type: 'string'},
    report: {type: 'string'},
  },
});

async function run() {
  const [command] = positionals;
  if (positionals.length !== 1) {
    throw new Error('expected build, serve, audit, revisit-audit or review');
  }
  if (command === 'build') {
    const variant = values.variant ?? 'split';
    const manifest = await buildMarket(values.output ?? 'dist/' + variant, variant);
    console.log(JSON.stringify(buildSummary(manifest), null, 2));
  } else if (command === 'serve') {
    const root = values.build ?? 'dist/split';
    const server = await serveBuild(root, validateScenario(defaultScenarios[0]));
    console.log(server.origin);
    const shutdown = async () => { await server.close(); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } else if (command === 'audit') {
    const config = values.config ? JSON.parse(await fs.readFile(values.config, 'utf8')) : {};
    const {report, location} = await auditMarket({
      scenarios: config.scenarios ?? defaultScenarios,
      budgets: config.budgets,
      variants: values.variant ? [values.variant] : undefined,
      output: values.output ?? 'reports',
    });
    console.log(formatReport(report));
    console.log('Report saved to ' + location);
    if (!report.passed) process.exitCode = 2;
  } else if (command === 'revisit-audit') {
    const config = values.config ? JSON.parse(await fs.readFile(values.config, 'utf8')) : {};
    const {report, location} = await auditRevisits({
      scenarios: config.scenarios ?? defaultRevisitScenarios,
      budgets: config.budgets,
      variants: values.variant ? [values.variant] : undefined,
      output: values.output ?? 'reports',
    });
    console.log(formatReport(report));
    console.log('Report saved to ' + location);
    if (!report.passed) process.exitCode = 2;
  } else if (command === 'review') {
    if (!values.report) throw new Error('report path required');
    const stored = await readReport(values.report);
    const config = values.config ? JSON.parse(await fs.readFile(values.config, 'utf8')) : null;
    const result = config ? reevaluateReport(stored, config.budgets) : stored;
    console.log(formatReport(result));
    if (!result.passed) process.exitCode = 2;
  } else {
    throw new Error('unknown command ' + command);
  }
}

run().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
