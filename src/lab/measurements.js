import {orderDetail, selectOrders} from '../market/catalog.js';
import {describeDetail} from '../market/detail.js';
import {isDeepStrictEqual} from 'node:util';
import {validateCoverage} from './coverage.js';

const phases = ['startup', 'filter', 'detail', 'compare'];

export function phaseOf(startTime, boundaries) {
  let phase = 'startup';
  for (const item of boundaries) {
    if (startTime < item.at) break;
    phase = item.phase;
  }
  return phase;
}

function nonnegative(value, label) {
  if (!Number.isFinite(value) || value < 0) throw new Error('invalid metric ' + label);
  return value;
}

export function classifyResources(raw, origin, manifest, boundaries) {
  const records = [];
  for (const entry of raw) {
    const url = new URL(entry.name);
    if (url.origin !== origin) throw new Error('ineligible external resource');
    const name = url.pathname.replace(/^\//, '');
    const asset = manifest.assets[name];
    const kind = asset?.type ?? (name.startsWith('api/orders') ? 'data' : 'other');
    const record = {
      name,
      kind,
      phase: phaseOf(nonnegative(entry.startTime, 'startTime'), boundaries),
      startMs: entry.startTime,
      durationMs: nonnegative(entry.duration, 'duration'),
      transferBytes: nonnegative(entry.transferSize, 'transferSize'),
      encodedBytes: nonnegative(entry.encodedBodySize, 'encodedBodySize'),
      decodedBytes: nonnegative(entry.decodedBodySize, 'decodedBodySize'),
      cached: entry.transferSize === 0 && entry.encodedBodySize > 0,
    };
    if (asset && record.decodedBytes !== asset.bytes) {
      throw new Error('browser asset length mismatch: ' + name);
    }
    records.push(record);
  }
  return records.sort((a, b) => a.startMs - b.startMs);
}

export function summarizeResources(resources) {
  const result = Object.fromEntries(phases.map(phase => [phase, {
    requests: 0,
    scriptDecodedBytes: 0,
    scriptTransferBytes: 0,
    transferBytes: 0,
    dataTransferBytes: 0,
    cacheHits: 0,
    scripts: [],
  }]));
  for (const resource of resources) {
    const group = result[resource.phase];
    if (!group) throw new Error('unknown resource phase');
    ++group.requests;
    group.transferBytes += resource.transferBytes;
    if (resource.cached) ++group.cacheHits;
    if (resource.kind === 'script') {
      group.scriptTransferBytes += resource.transferBytes;
      group.scriptDecodedBytes += resource.decodedBytes;
      group.scripts.push(resource.name);
    } else if (resource.kind === 'data') {
      group.dataTransferBytes += resource.transferBytes;
    }
  }
  return result;
}

export function marksToDurations(entries, actions) {
  const get = name => {
    const entry = entries.find(item => item.name === name);
    if (!entry) throw new Error('missing browser mark ' + name);
    return nonnegative(entry.startTime, name);
  };
  const ready = get('market-ready');
  const durations = {startup: ready};
  const boundaries = [];
  let previous = ready;
  for (const action of actions) {
    const start = get(action + '-start');
    const finish = get(action + '-ready');
    if (finish < start || start < previous) {
      throw new Error('nonsequential browser action ' + action);
    }
    durations[action] = finish - start;
    boundaries.push({phase: action, at: start});
    previous = finish;
  }
  return {durations, boundaries};
}

export function summarizeLongTasks(entries, boundaries) {
  const result = Object.fromEntries(phases.map(phase => [phase, {count: 0, blockingMs: 0, maxMs: 0}]));
  for (const entry of entries) {
    const phase = phaseOf(entry.startTime, boundaries);
    const duration = nonnegative(entry.duration, 'longTask.duration');
    const group = result[phase];
    group.count++;
    group.blockingMs += Math.max(0, duration - 50);
    group.maxMs = Math.max(group.maxMs, duration);
  }
  return result;
}

export function validateObservedScripts(manifest, summary, actions) {
  const startup = new Set(summary.startup.scripts);
  if (!startup.has(manifest.entry)) throw new Error('entry script absent from browser trace');
  const visited = new Set();
  const queue = [manifest.entry];
  while (queue.length) {
    const name = queue.shift();
    if (visited.has(name)) continue;
    visited.add(name);
    if (!startup.has(name)) throw new Error('initial dependency absent: ' + name);
    const asset = manifest.assets[name];
    for (const edge of asset.imports) {
      if (edge.kind !== 'dynamic-import') queue.push(edge.name);
    }
  }
  const lazy = Object.keys(manifest.assets).filter(name =>
    manifest.assets[name].type === 'script' && !visited.has(name));
  if (lazy.some(name => startup.has(name))) throw new Error('unexpected lazy script at startup');
  if (manifest.variant === 'split' && lazy.length > 0 &&
      actions.some(action => action === 'detail' || action === 'compare')) {
    const later = [...summary.detail.scripts, ...summary.compare.scripts];
    if (!lazy.some(name => later.includes(name))) {
      throw new Error('no deferred chunk observed during detail or comparison');
    }
  }
}

export function buildMeasurement({raw, manifest, origin, scenario, sample, browserVersion, history, observed, coverage,
  actions = scenario.actions, visit = 'cold'}) {
  const {durations, boundaries} = marksToDurations(raw.marks, actions);
  const resources = classifyResources(raw.resources, origin, manifest, boundaries);
  const grouped = summarizeResources(resources);
  validateObservedScripts(manifest, grouped, actions);
  const measurement = {
    schema: 1,
    buildId: manifest.id,
    variant: manifest.variant,
    scenario: scenario.name,
    sample,
    browserVersion,
    durations,
    resources,
    grouped,
    longTasks: summarizeLongTasks(raw.longTasks, boundaries),
    observed,
    coverage,
    navigation: {
      domContentLoaded: nonnegative(raw.navigation.domContentLoadedEventEnd, 'DOMContentLoaded'),
      responseEnd: nonnegative(raw.navigation.responseEnd, 'responseEnd'),
      transferBytes: nonnegative(raw.navigation.transferSize, 'navigation transferSize'),
    },
    history: history.map(record => ({
      path: record.path,
      method: record.method,
      status: record.status,
      bytes: record.bytes,
      elapsedMs: record.finishedMs === null ? null : record.finishedMs - record.startedMs,
    })),
  };
  if (visit !== 'cold') measurement.visit = visit;
  return measurement;
}

export function totalTransferBytes(measurement) {
  return measurement.navigation.transferBytes +
    Object.values(measurement.grouped).reduce((sum, group) => sum + group.transferBytes, 0);
}

// Compares the real network transfer of the same page across the two navigations.
// Saved bytes come from resources the browser served from its cache on the revisit.
export function compareVisitTransfers(first, revisit) {
  const byPhase = {};
  for (const phase of phases) {
    const a = first.grouped[phase];
    const b = revisit.grouped[phase];
    if (!a || !b) throw new Error('missing resource phase in visit pair');
    byPhase[phase] = {
      firstTransferBytes: a.transferBytes,
      revisitTransferBytes: b.transferBytes,
      savedBytes: a.transferBytes - b.transferBytes,
      revisitCacheHits: b.cacheHits,
      revisitRequests: b.requests,
    };
  }
  const firstTotal = totalTransferBytes(first);
  const revisitTotal = totalTransferBytes(revisit);
  return {
    firstTotalTransferBytes: firstTotal,
    revisitTotalTransferBytes: revisitTotal,
    savedTransferBytes: firstTotal - revisitTotal,
    revisitCacheReuseBytes: revisit.resources
      .filter(resource => resource.cached)
      .reduce((sum, resource) => sum + resource.encodedBytes, 0),
    revisitRetransferBytes: revisit.resources
      .filter(resource => !resource.cached)
      .reduce((sum, resource) => sum + resource.transferBytes, 0),
    byPhase,
  };
}

function assertSameRows(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(message + ': expected ' + JSON.stringify(expected) + ', received ' + JSON.stringify(actual));
  }
}

// Verifies the paired revisit against the revised directory and the first visit's evidence.
export function validateRevisitEvidence({first, revisit, scenario, manifest, initialOrders, revisedOrders, revision}) {
  if (first.visit !== undefined && first.visit !== 'cold') throw new Error('first visit must be cold');
  if (revisit.visit !== 'warm') throw new Error('revisit visit must be marked warm');
  if (first.buildId !== manifest.id || revisit.buildId !== manifest.id) {
    throw new Error('revisit pair build mismatch');
  }
  if (first.scenario !== scenario.name || revisit.scenario !== scenario.name) {
    throw new Error('revisit pair scenario mismatch');
  }
  if (first.sample !== revisit.sample) throw new Error('revisit pair sample mismatch');
  if (first.browserVersion !== revisit.browserVersion) throw new Error('mixed browser in visit pair');
  if (!initialOrders || !revisedOrders || !revision) throw new Error('revisit catalog evidence missing');

  // A cache hit is only legitimate when the same resource was genuinely fetched on the first visit.
  // A lazy chunk first requested on the revisit can never be a first-paint cache hit.
  const coldNames = new Set(first.resources.map(resource => resource.name));
  for (const resource of revisit.resources) {
    if (resource.cached && !coldNames.has(resource.name)) {
      throw new Error('revisit cache hit without first-visit fetch: ' + resource.name);
    }
  }

  // First visit reflects the morning directory; the revisit reflects the revised directory.
  assertSameRows(first.observed.initial.ids,
    selectOrders(initialOrders, {}).slice(0, 30).map(order => order.id), 'first visit initial rows');
  assertSameRows(revisit.observed.initial.ids,
    selectOrders(revisedOrders, {}).slice(0, 30).map(order => order.id), 'revisit initial rows');
  if (scenario.initialActions.includes('filter')) {
    assertSameRows(first.observed.filtered.ids,
      selectOrders(initialOrders, {sector: scenario.sector}).slice(0, 30).map(order => order.id),
      'first visit filtered rows');
  }
  if (scenario.revisitActions.includes('filter')) {
    assertSameRows(revisit.observed.filtered.ids,
      selectOrders(revisedOrders, {sector: scenario.sector}).slice(0, 30).map(order => order.id),
      'revisit filtered rows');
  }
  for (const id of revision.closedIds ?? []) {
    if (!first.observed.initial.ids.includes(id)) {
      // The closed order may be beyond the visible first page; only assert it is gone on revisit.
      if (initialOrders.find(order => order.id === id) &&
          selectOrders(initialOrders, {}).slice(0, 30).some(order => order.id === id)) {
        throw new Error('first visit did not show order later closed: ' + id);
      }
    }
    if (revisit.observed.initial.ids.includes(id) ||
        (revisit.observed.filtered?.ids ?? []).includes(id)) {
      throw new Error('closed order still present on revisit: ' + id);
    }
  }
  if (scenario.revisitActions.includes('detail')) {
    const id = revisit.observed.detailId;
    if (!id) throw new Error('revisit detail missing');
    const order = revisedOrders.find(item => item.id === id);
    if (!order) throw new Error('revisit detail order no longer exists');
    if (!order.available) throw new Error('revisit detail opened a closed order');
    const expectedSettlement = describeDetail(order, orderDetail(order))
      .milestones.map(item => item.payment);
    if (JSON.stringify(expectedSettlement) !== JSON.stringify(revisit.observed.settlement)) {
      throw new Error('revisit settlement does not match current quote for ' + id);
    }
  }
  return true;
}

// Re-validates a stored measurement against the build manifest without a browser.
export function checkMeasurementEvidence(measurement, scenario, manifest, actions) {
  validateCoverage(measurement.coverage, manifest, actions);
  const data = measurement.observed;
  if (!data || !data.initial || !Array.isArray(data.initial.ids)) {
    throw new Error('incomplete browser observations');
  }
  if (!Number.isInteger(data.initial.count) || data.initial.count < data.initial.ids.length ||
      data.initial.ids.length !== Math.min(data.initial.count, 30) ||
      data.initial.count > scenario.orderCount ||
      new Set(data.initial.ids).size !== data.initial.ids.length) {
    throw new Error('inconsistent browser order count');
  }
  if (actions.includes('filter')) {
    if (!data.filtered || !Array.isArray(data.filtered.ids)) {
      throw new Error('incomplete browser observations');
    }
    if (!Number.isInteger(data.filtered.count) || data.filtered.count < data.filtered.ids.length ||
        data.filtered.ids.length !== Math.min(data.filtered.count, 30) ||
        data.filtered.count > scenario.orderCount ||
        new Set(data.filtered.ids).size !== data.filtered.ids.length) {
      throw new Error('inconsistent browser order count');
    }
  }
  if (actions.includes('detail')) {
    if (!data.detailId) throw new Error('detail observation mismatch');
    // Detail runs against the current grid, which is the filtered grid when filtering
    // happened in this visit, otherwise the initial grid.
    const grid = actions.includes('filter') ? data.filtered.ids : data.initial.ids;
    if (data.detailId !== grid[0]) throw new Error('detail observation mismatch');
  }
  if (actions.includes('compare')) {
    if (!isDeepStrictEqual(data.comparisonIds, data.filtered.ids.slice(0, 2))) {
      throw new Error('comparison observation mismatch');
    }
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
  if (!isDeepStrictEqual(measurement.grouped, summary)) {
    throw new Error('resource totals do not match evidence');
  }
  validateObservedScripts(manifest, summary, actions);
  for (const request of measurement.history) {
    if (request.status !== 200 && request.status !== 204) {
      throw new Error('unsuccessful HTTP request in measurement');
    }
  }
}
