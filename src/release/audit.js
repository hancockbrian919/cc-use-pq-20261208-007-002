import os from 'node:os';
import path from 'node:path';
import {promises as fs} from 'node:fs';
import {buildMarket} from '../build/artifacts.js';
import {launchBrowser, executeSample} from '../lab/browser.js';
import {validateScenarios} from '../lab/scenarios.js';
import {validateBudgets, evaluateBuild, compareReleases} from './budgets.js';
import {saveReport} from './report.js';

export async function auditMarket({scenarios, budgets, variants = ['single', 'split'], output}) {
  scenarios = validateScenarios(scenarios);
  budgets = validateBudgets(budgets);
  if (!variants.length || variants.length > 2 ||
      new Set(variants).size !== variants.length ||
      variants.some(variant => !['single', 'split'].includes(variant))) {
    throw new Error('invalid audit variants');
  }
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'market-audit-'));
  let browser;
  try {
    const builds = [];
    for (const variant of variants) {
      const root = path.join(temp, variant);
      builds.push({root, manifest: await buildMarket(root, variant), measurements: []});
    }
    browser = await launchBrowser();
    // Interleave variants using the same scenario ordering and a fresh context per sample.
    for (const scenario of scenarios) {
      for (let sample = 1; sample <= scenario.samples; sample++) {
        for (const build of builds) {
          build.measurements.push(await executeSample(browser, build.root, scenario, sample));
        }
      }
    }
    const results = builds.map(build => evaluateBuild(build.manifest, scenarios, build.measurements, budgets));
    const report = {
      schema: 1,
      createdAt: new Date().toISOString(),
      results,
      evidence: builds.map(build => ({manifest: build.manifest, measurements: build.measurements})),
      comparison: results.length === 2 ? compareReleases(...results) : null,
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
