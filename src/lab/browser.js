import {chromium} from 'playwright-core';
import {access} from 'node:fs/promises';
import {selectOrders} from '../market/catalog.js';
import {serveBuild} from './server.js';
import {CoverageRecorder, validateCoverage} from './coverage.js';
import {buildMeasurement, validateRevisitEvidence} from './measurements.js';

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

async function runDetail(page, filtered, captureSettlement = false) {
  const id = filtered.ids[0];
  if (!id) throw new Error('detail scenario returned no orders');
  await page.locator('[data-detail="' + id + '"]').click();
  await page.waitForFunction(id => document.getElementById('panel').dataset.detailId === id, id);
  const panel = page.locator('#panel');
  mustEqual(await panel.locator('table tr').count(), 3, 'milestones');
  const heading = await panel.locator('h2').textContent();
  mustEqual(Boolean(heading), true, 'detail heading');
  const result = {id};
  if (captureSettlement) {
    result.settlement = await panel.locator('table tr td:last-child').evaluateAll(
      cells => cells.map(cell => Number(String(cell.textContent).replace(/[^\d-]/g, ''))),
    );
  }
  return result;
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

async function configurePage(context, page, scenario, cacheDisabled = true) {
  const session = await context.newCDPSession(page);
  await session.send('Network.enable');
  // Cold audit samples disable the cache; revisit pairs keep it enabled so warm
  // navigations can reuse the entries written by the first navigation.
  await session.send('Network.setCacheDisabled', {cacheDisabled});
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

// Blocks every non-loopback request without touching same-origin traffic. Playwright's
// context.route() interception would bypass the HTTP cache, so revisit experiments use
// this selective CDP Fetch interception instead (loopback requests are never paused).
async function blockExternalRequests(session) {
  await session.send('Fetch.enable', {
    patterns: [
      {urlPattern: 'https://*', requestStage: 'Request'},
      {urlPattern: 'http://*', requestStage: 'Request'},
    ],
  });
  session.on('Fetch.requestPaused', async event => {
    const url = new URL(event.request.url);
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    try {
      if (loopback) {
        await session.send('Fetch.continueRequest', {requestId: event.requestId});
      } else {
        await session.send('Fetch.failRequest', {requestId: event.requestId, errorReason: 'Aborted'});
      }
    } catch {
      // The request may already have been cancelled when the page navigated away.
    }
  });
}

// Independent evidence of cache reuse. Resource Timing reports transferSize=0 for
// cache hits; this CDP trace is a separate channel. In this Chromium build the
// response cache flags stay false, but Network.loadingFinished reports
// encodedDataLength=0 when bytes were served from cache without network transfer.
function attachNetworkTrace(session, origin) {
  const pending = new Map();
  const responses = [];
  const onRequest = event => {
    const url = new URL(event.request.url);
    if (url.origin !== origin) return;
    pending.set(event.requestId, {path: url.pathname});
  };
  const onResponse = event => {
    const entry = pending.get(event.requestId);
    if (!entry) return;
    entry.status = event.response.status;
    entry.fromServiceWorker = Boolean(event.response.fromServiceWorker);
    const headers = event.response.headers ?? {};
    entry.catalogRevision = headers['x-catalog-revision'] ?? headers['X-Catalog-Revision'] ?? null;
    entry.fromResponseCacheFlag =
      Boolean(event.response.fromDiskCache || event.response.fromMemoryCache);
  };
  const onFinished = event => {
    const entry = pending.get(event.requestId);
    if (!entry) return;
    pending.delete(event.requestId);
    responses.push({
      path: entry.path,
      status: entry.status ?? 0,
      // Zero encoded wire bytes means the response body came straight from the cache.
      fromCache: entry.fromResponseCacheFlag || event.encodedDataLength === 0,
      fromServiceWorker: entry.fromServiceWorker ?? false,
      catalogRevision: entry.catalogRevision ?? null,
      encodedDataLength: event.encodedDataLength,
    });
  };
  session.on('Network.requestWillBeSent', onRequest);
  session.on('Network.responseReceived', onResponse);
  session.on('Network.loadingFinished', onFinished);
  return {
    responses,
    snapshot() {
      return responses.splice(0, responses.length);
    },
  };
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
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('requestfailed', request => errors.push(request.url() + ': ' + request.failure()?.errorText));
    const session = await configurePage(context, page, scenario);
    await blockExternalRequests(session);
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
      if (action === 'detail') observed.detailId = (await runDetail(page, observed.filtered)).id;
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

export async function executeRevisitSample(browser, root, scenario, sample) {
  const server = await serveBuild(root, scenario);
  let context;
  try {
    // Cache enabled: the first navigation is genuinely cold for this group because the
    // context (and therefore its HTTP cache) is brand new.
    context = await browser.newContext({viewport: scenario.viewport, serviceWorkers: 'block'});
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('requestfailed', request => errors.push(request.url() + ': ' + request.failure()?.errorText));
    const session = await configurePage(context, page, scenario, false);
    await blockExternalRequests(session);
    const trace = attachNetworkTrace(session, server.origin);
    const initialOrders = server.orders;

    // First visit (morning): cold cache for a fresh experiment group.
    const firstHistoryStart = server.history.length;
    const firstRecorder = new CoverageRecorder(session, server.origin, server.manifest);
    await firstRecorder.start();
    let response = await page.goto(server.origin, {waitUntil: 'domcontentloaded'});
    mustEqual(response.status(), 200, 'first navigation status');
    mustEqual(await response.headerValue('x-build-id'), server.manifest.id, 'first visit build');
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    let expected = selectOrders(initialOrders, {});
    let observed = {initial: await observeRows(page)};
    mustEqual(observed.initial.count, expected.length, 'first initial count');
    mustEqual(observed.initial.ids, expected.slice(0, 30).map(order => order.id), 'first initial rows');
    const firstCoverage = [await firstRecorder.capture('startup')];
    for (const action of scenario.initialActions) {
      if (action === 'filter') observed.filtered = await runFilter(page, scenario, initialOrders);
      if (action === 'detail') observed.detailId = (await runDetail(page, observed.filtered)).id;
      if (action === 'compare') observed.comparisonIds = await runComparison(page, observed.filtered);
      firstCoverage.push(await firstRecorder.capture(action));
    }
    const firstRaw = await collect(page);
    const firstNetwork = trace.snapshot();
    const firstHistory = server.history.slice(firstHistoryStart);
    await firstRecorder.stop();
    validateCoverage(firstCoverage, server.manifest, scenario.initialActions);

    // The directory changes between visits while the immutable static build stays identical.
    const revisionResult = server.reviseCatalog(scenario.revision);
    const revisedOrders = revisionResult.orders;
    const revision = {
      sequence: revisionResult.sequence,
      closedIds: revisionResult.closedIds,
      repriced: revisionResult.repriced,
    };

    // Second visit (afternoon): same address, cache now warm, but data must be re-fetched.
    const revisitHistoryStart = server.history.length;
    const revisitRecorder = new CoverageRecorder(session, server.origin, server.manifest);
    await revisitRecorder.start();
    response = await page.goto(server.origin, {waitUntil: 'domcontentloaded'});
    mustEqual(response.status(), 200, 'revisit navigation status');
    mustEqual(await response.headerValue('x-build-id'), server.manifest.id, 'revisit build');
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    expected = selectOrders(revisedOrders, {});
    const revisitObserved = {initial: await observeRows(page)};
    mustEqual(revisitObserved.initial.count, expected.length, 'revisit initial count');
    mustEqual(revisitObserved.initial.ids, expected.slice(0, 30).map(order => order.id),
      'revisit initial rows');
    const revisitCoverage = [await revisitRecorder.capture('startup')];
    for (const action of scenario.revisitActions) {
      if (action === 'filter') revisitObserved.filtered = await runFilter(page, scenario, revisedOrders);
      if (action === 'detail') {
        const detail = await runDetail(page, revisitObserved.filtered, true);
        revisitObserved.detailId = detail.id;
        revisitObserved.settlement = detail.settlement;
      }
      if (action === 'compare') {
        revisitObserved.comparisonIds = await runComparison(page, revisitObserved.filtered);
      }
      revisitCoverage.push(await revisitRecorder.capture(action));
    }
    const revisitRaw = await collect(page);
    const revisitNetwork = trace.snapshot();
    const revisitHistory = server.history.slice(revisitHistoryStart);
    await revisitRecorder.stop();
    validateCoverage(revisitCoverage, server.manifest, scenario.revisitActions);
    if (errors.length) throw new Error('browser failures: ' + errors.join('; '));

    const first = buildMeasurement({
      raw: firstRaw,
      manifest: server.manifest,
      origin: server.origin,
      scenario,
      sample,
      browserVersion: browser.version(),
      history: firstHistory,
      observed,
      coverage: firstCoverage,
      actions: scenario.initialActions,
      visit: 'cold',
    });
    const revisit = buildMeasurement({
      raw: revisitRaw,
      manifest: server.manifest,
      origin: server.origin,
      scenario,
      sample,
      browserVersion: browser.version(),
      history: revisitHistory,
      observed: revisitObserved,
      coverage: revisitCoverage,
      actions: scenario.revisitActions,
      visit: 'warm',
    });
    first.networkTrace = firstNetwork;
    revisit.networkTrace = revisitNetwork;

    validateRevisitEvidence({
      first,
      revisit,
      scenario,
      manifest: server.manifest,
      initialOrders,
      revisedOrders,
      revision,
    });
    return {
      scenario: scenario.name,
      sample,
      buildId: server.manifest.id,
      variant: server.manifest.variant,
      first,
      revisit,
      revision,
    };
  } finally {
    try {
      if (context) await context.close();
    } finally {
      await server.close();
    }
  }
}
