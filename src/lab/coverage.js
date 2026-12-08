// V8 reports nested function ranges. Inner ranges override their enclosing range.
export function rangeUsage(functions, length) {
  if (!Number.isInteger(length) || length < 0) throw new Error('invalid source length');
  const ranges = [];
  for (const fn of functions) {
    for (const range of fn.ranges) {
      const {startOffset: start, endOffset: end, count} = range;
      if (!Number.isInteger(start) || !Number.isInteger(end) ||
          start < 0 || end > length || start > end || !Number.isInteger(count) || count < 0) {
        throw new Error('invalid coverage range');
      }
      if (start !== end) ranges.push({start, end, count});
    }
  }
  const points = [...new Set([0, length, ...ranges.flatMap(range => [range.start, range.end])])]
    .sort((a, b) => a - b);
  const used = [];
  for (let index = 0; index < points.length - 1; index++) {
    const start = points[index];
    const end = points[index + 1];
    const enclosing = ranges.filter(range => range.start <= start && range.end >= end);
    enclosing.sort((a, b) => (a.end - a.start) - (b.end - b.start) || a.count - b.count);
    if (enclosing[0]?.count > 0) {
      if (used.at(-1)?.end === start) used.at(-1).end = end;
      else used.push({start, end});
    }
  }
  return used;
}

export function mergeRanges(left, right) {
  const sorted = [...left, ...right].sort((a, b) => a.start - b.start || a.end - b.end);
  const result = [];
  for (const range of sorted) {
    if (result.length && range.start <= result.at(-1).end) {
      result.at(-1).end = Math.max(range.end, result.at(-1).end);
    } else {
      result.push({...range});
    }
  }
  return result;
}

export function countRanges(ranges) {
  return ranges.reduce((sum, range) => sum + range.end - range.start, 0);
}

export class CoverageRecorder {
  constructor(session, origin, manifest) {
    this.session = session;
    this.origin = origin;
    this.manifest = manifest;
    this.scripts = new Map();
  }

  async start() {
    await this.session.send('Debugger.enable');
    await this.session.send('Profiler.enable');
    await this.session.send('Profiler.startPreciseCoverage', {callCount: true, detailed: true});
  }

  async capture(phase) {
    const {result} = await this.session.send('Profiler.takePreciseCoverage');
    const phaseScripts = new Map();
    for (const entry of result) {
      if (!entry.url.startsWith(this.origin + '/')) continue;
      const name = new URL(entry.url).pathname.slice(1);
      if (this.manifest.assets[name]?.type !== 'script') continue;
      const {scriptSource} = await this.session.send('Debugger.getScriptSource', {scriptId: entry.scriptId});
      const length = scriptSource.length;
      const previous = this.scripts.get(name) ?? {length, used: []};
      if (previous.length !== length) throw new Error('source length changed during sample');
      const used = rangeUsage(entry.functions, length);
      const union = mergeRanges(previous.used, used);
      const total = countRanges(union);
      const before = countRanges(previous.used);
      this.scripts.set(name, {length, used: union});
      phaseScripts.set(name, {
        name,
        sourceCodeUnits: length,
        cumulativeUsed: total,
        newlyUsed: total - before,
      });
    }
    return {
      phase,
      scripts: [...phaseScripts.values()].sort((a, b) => a.name.localeCompare(b.name)),
      cumulative: [...this.scripts].sort(([a], [b]) => a.localeCompare(b))
        .map(([name, data]) => ({
          name,
          sourceCodeUnits: data.length,
          used: countRanges(data.used),
        })),
    };
  }

  async stop() {
    await this.session.send('Profiler.stopPreciseCoverage');
    await this.session.send('Profiler.disable');
    await this.session.send('Debugger.disable');
  }
}

export function validateCoverage(coverage, manifest, actions) {
  if (!Array.isArray(coverage) || coverage.length !== actions.length + 1) {
    throw new Error('missing coverage phase');
  }
  const expected = ['startup', ...actions];
  const totals = new Map();
  for (let index = 0; index < coverage.length; index++) {
    const item = coverage[index];
    if (item.phase !== expected[index] || !Array.isArray(item.cumulative) || !Array.isArray(item.scripts)) {
      throw new Error('invalid coverage phase');
    }
    const names = new Set();
    for (const script of item.cumulative) {
      if (names.has(script.name) || manifest.assets[script.name]?.type !== 'script' ||
          !Number.isInteger(script.sourceCodeUnits) || script.sourceCodeUnits < 0 ||
          !Number.isInteger(script.used) || script.used < 0 || script.used > script.sourceCodeUnits) {
        throw new Error('invalid script coverage');
      }
      names.add(script.name);
      const previous = totals.get(script.name);
      if (previous && (previous.sourceCodeUnits !== script.sourceCodeUnits || previous.used > script.used)) {
        throw new Error('coverage decreased');
      }
      totals.set(script.name, script);
    }
    if ([...totals.keys()].some(name => !names.has(name))) {
      throw new Error('coverage lost previous script');
    }
  }
  if (!totals.has(manifest.entry)) throw new Error('coverage missing entrypoint');
}
