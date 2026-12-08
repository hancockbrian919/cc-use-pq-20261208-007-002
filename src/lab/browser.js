import {chromium} from 'playwright-core';
import {access} from 'node:fs/promises';
import {selectOrders} from '../market/catalog.js';
import {serveBuild} from './server.js';
import {CoverageRecorder, validateCoverage} from './coverage.js';
import {buildMeasurement} from './measurements.js';

export const chromiumPath = '/ms-playwright/chromium-1194/chrome-linux/chrome';

function mustEqual(actual, expected, description) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(description + ': expected ' + JSON.stringify(expected) + ', received ' + JSON.stringify(actual));
  }
}

async function observeRows(page) {
  const grid = page.locator('#results');
  return {
    count: Number(await grid.getAttribute('data-count')),
    ids: await grid.locator('article').evaluateAll(rows => rows.map(row => row.dataset.order)),
  };
}

async function runFilter(page, scenario, orders) {
  await page.locator('#sector').selectOption(scenario.sector);
  await page.locator('#filter').click();
  await page.waitForFunction(() => performance.getEntriesByName('filter-ready').length > 0);
  const expected = selectOrders(orders, {sector: scenario.sector});
  const actual = await observeRows(page);
  mustEqual(actual.count, expected.length, 'filtered count');
  mustEqual(actual.ids, expected.slice(0, 30).map(order => order.id), 'filtered identities');
  return actual;
}

async function runDetail(page, filtered) {
  const id = filtered.ids[0];
  if (!id) throw new Error('detail scenario returned no orders');
  await page.locator('[data-detail="' + id + '"]').click();
  await page.waitForFunction(id => document.getElementById('panel').dataset.detailId === id, id);
  const panel = page.locator('#panel');
  mustEqual(await panel.locator('table tr').count(), 3, 'milestones');
  const heading = await panel.locator('h2').textContent();
  mustEqual(Boolean(heading), true, 'detail heading');
  return id;
}

async function runComparison(page, filtered) {
  const ids = filtered.ids.slice(0, 2);
  if (!ids.length) throw new Error('comparison requires orders');
  for (const id of ids) {
    await page.locator('[data-select="' + id + '"]').click();
  }
  await page.locator('#compare').click();
  await page.waitForFunction(count => document.getElementById('panel').dataset.comparisonCount === String(count), ids.length);
  mustEqual(await page.locator('#selection-count').textContent(), String(ids.length), 'selection count');
  mustEqual(await page.locator('#panel table tr').count(), ids.length + 1, 'comparison rows');
  return ids;
}

async function configurePage(context, page, scenario) {
  const session = await context.newCDPSession(page);
  await session.send('Network.enable');
  await session.send('Network.setCacheDisabled', {cacheDisabled: true});
  await session.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: scenario.latencyMs,
    downloadThroughput: scenario.bandwidthKbps * 1000 / 8,
    uploadThroughput: scenario.bandwidthKbps * 1000 / 8,
  });
  await session.send('Emulation.setCPUThrottlingRate', {rate: scenario.cpuRate});
  await page.addInitScript(() => {
    performance.setResourceTimingBufferSize(5000);
    window.marketLongTasks = [];
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        window.marketLongTasks.push({startTime: entry.startTime, duration: entry.duration});
      }
    }).observe({type: 'longtask', buffered: true});
  });
  return session;
}

async function collect(page) {
  // Allow observer delivery and painting after the last committed interaction.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return page.evaluate(() => ({
    marks: performance.getEntriesByType('mark').map(entry => ({
      name: entry.name,
      startTime: entry.startTime,
    })),
    resources: performance.getEntriesByType('resource').map(entry => entry.toJSON()),
    navigation: performance.getEntriesByType('navigation')[0].toJSON(),
    longTasks: window.marketLongTasks,
  }));
}

export async function launchBrowser() {
  await access(chromiumPath);
  return chromium.launch({
    executablePath: chromiumPath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'],
    timeout: 15000,
  });
}

export async function executeSample(browser, root, scenario, sample) {
  const server = await serveBuild(root, scenario);
  let context;
  try {
    context = await browser.newContext({viewport: scenario.viewport, serviceWorkers: 'block'});
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      return url.origin === server.origin ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('requestfailed', request => errors.push(request.url() + ': ' + request.failure()?.errorText));
    const session = await configurePage(context, page, scenario);
    const recorder = new CoverageRecorder(session, server.origin, server.manifest);
    await recorder.start();
    const response = await page.goto(server.origin, {waitUntil: 'domcontentloaded'});
    mustEqual(response.status(), 200, 'navigation status');
    mustEqual(await response.headerValue('x-build-id'), server.manifest.id, 'navigation build');
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    const expected = selectOrders(server.orders, {});
    const first = await observeRows(page);
    mustEqual(first.count, expected.length, 'initial count');
    mustEqual(first.ids, expected.slice(0, 30).map(order => order.id), 'initial visible order IDs');
    const observed = {initial: first};
    const coverage = [await recorder.capture('startup')];
    for (const action of scenario.actions) {
      if (action === 'filter') observed.filtered = await runFilter(page, scenario, server.orders);
      if (action === 'detail') observed.detailId = await runDetail(page, observed.filtered);
      if (action === 'compare') observed.comparisonIds = await runComparison(page, observed.filtered);
      coverage.push(await recorder.capture(action));
    }
    const raw = await collect(page);
    await recorder.stop();
    validateCoverage(coverage, server.manifest, scenario.actions);
    if (errors.length) throw new Error('browser failures: ' + errors.join('; '));
    return buildMeasurement({
      raw,
      manifest: server.manifest,
      origin: server.origin,
      scenario,
      sample,
      browserVersion: browser.version(),
      history: server.history,
      observed,
      coverage,
    });
  } finally {
    try {
      if (context) await context.close();
    } finally {
      await server.close();
    }
  }
}
