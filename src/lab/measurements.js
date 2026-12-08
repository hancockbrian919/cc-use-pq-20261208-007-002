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

export function buildMeasurement({raw, manifest, origin, scenario, sample, browserVersion, history, observed, coverage}) {
  const {durations, boundaries} = marksToDurations(raw.marks, scenario.actions);
  const resources = classifyResources(raw.resources, origin, manifest, boundaries);
  const grouped = summarizeResources(resources);
  validateObservedScripts(manifest, grouped, scenario.actions);
  return {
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
}
