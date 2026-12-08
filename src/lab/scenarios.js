const allowedSectors = new Set(['culture', 'industry', 'commerce', 'public']);
const allowedActions = new Set(['filter', 'detail', 'compare']);

function number(value, min, max, field, integer = true) {
  if (!(typeof value === 'number' && Number.isFinite(value) &&
      value >= min && value <= max && (!integer || Number.isInteger(value)))) {
    throw new RangeError('invalid scenario ' + field);
  }
  return value;
}

export function validateScenario(value) {
  if (!value || typeof value !== 'object' ||
      !/^[a-z][a-z0-9-]{0,49}$/.test(value.name)) {
    throw new Error('invalid scenario name');
  }
  const sector = value.sector ?? '';
  if (sector && !allowedSectors.has(sector)) throw new Error('unknown sector');
  if (!Array.isArray(value.actions) || value.actions.length === 0 ||
      new Set(value.actions).size !== value.actions.length ||
      value.actions.some(action => !allowedActions.has(action))) {
    throw new Error('invalid scenario actions');
  }
  if (value.actions[0] !== 'filter') {
    throw new Error('scenario needs a filter phase first');
  }
  return Object.freeze({
    name: value.name,
    orderCount: number(value.orderCount, 8, 12000, 'orderCount'),
    sector,
    actions: [...value.actions],
    latencyMs: number(value.latencyMs ?? 0, 0, 3000, 'latencyMs'),
    bandwidthKbps: number(value.bandwidthKbps ?? 10000, 32, 1000000, 'bandwidthKbps'),
    cpuRate: number(value.cpuRate ?? 1, 1, 8, 'cpuRate', false),
    viewport: {
      width: number(value.viewport?.width ?? 1024, 320, 1920, 'width'),
      height: number(value.viewport?.height ?? 768, 400, 1440, 'height'),
    },
    samples: number(value.samples ?? 1, 1, 5, 'samples'),
    detailDelayMs: number(value.detailDelayMs ?? 0, 0, 3000, 'detailDelayMs'),
  });
}

export function validateScenarios(values) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 12) {
    throw new Error('provide one to twelve scenarios');
  }
  const names = new Set();
  return values.map(value => {
    const result = validateScenario(value);
    if (names.has(result.name)) throw new Error('duplicate scenario name');
    names.add(result.name);
    return result;
  });
}

export const defaultScenarios = [
  {
    name: 'desk-browse',
    orderCount: 240,
    sector: 'culture',
    actions: ['filter', 'detail', 'compare'],
    latencyMs: 20,
    bandwidthKbps: 10000,
    cpuRate: 1,
    samples: 2,
  },
  {
    name: 'mobile-filter',
    orderCount: 1200,
    sector: 'industry',
    actions: ['filter'],
    latencyMs: 90,
    bandwidthKbps: 1800,
    cpuRate: 3,
    viewport: {width: 390, height: 844},
    samples: 2,
  },
];
