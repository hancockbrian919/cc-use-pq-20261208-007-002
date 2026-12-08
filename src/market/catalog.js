const sectors = [
  {id: 'culture', label: '文旅', skills: ['animation', 'video', 'design']},
  {id: 'public', label: '公共服务', skills: ['web', 'data', 'design']},
  {id: 'industry', label: '企业数字化', skills: ['web', 'data', 'automation']},
  {id: 'commerce', label: '电商', skills: ['video', 'design', 'automation']},
];

export const skillLabels = Object.freeze({
  animation: '动画', video: '视频', design: '视觉设计',
  web: '网页', data: '数据', automation: '自动化',
});

export const sectorLabels = Object.freeze(
  Object.fromEntries(sectors.map(sector => [sector.id, sector.label])),
);

export function generateOrders(count) {
  if (!Number.isInteger(count) || count < 8 || count > 12000) {
    throw new RangeError('order count must be between 8 and 12000');
  }
  return Array.from({length: count}, (_, index) => {
    const sector = sectors[index % sectors.length];
    const sequence = Math.floor(index / sectors.length);
    const amount = 2000 + (index * 7919 % 48000);
    const duration = 3 + (index * 7 % 30);
    const id = 'OP-' + String(index + 1).padStart(5, '0');
    return {
      id,
      title: sector.label + '项目 ' + String(sequence + 1),
      sector: sector.id,
      skills: [sector.skills[sequence % 3], sector.skills[(sequence + 1) % 3]],
      amount,
      duration,
      available: index % 11 !== 0,
      district: ['东区', '西区', '南区'][index % 3],
      updated: 1700000000000 + index * 3600000,
    };
  });
}

export function orderDetail(order) {
  return {
    id: order.id,
    description: '本地示例：' + order.title + '，需交付可审核的数字产品。',
    deliverables: order.skills.map(skill => ({
      skill,
      label: skillLabels[skill],
      reviewDays: 2 + (order.duration % 4),
    })),
    milestones: [
      {name: '需求确认', day: 1, percent: 20},
      {name: '阶段审阅', day: Math.ceil(order.duration / 2), percent: 40},
      {name: '验收结算', day: order.duration, percent: 40},
    ],
  };
}

// Applies the catalog changes that happen between the morning and afternoon visits.
// The static build never changes; only the order directory is revised deterministically.
export function reviseCatalogOrders(orders, revision = {}) {
  const closes = revision.closeOrderIndexes ?? [];
  const overrides = revision.amountOverrides ?? [];
  if (!Array.isArray(closes) || !Array.isArray(overrides)) {
    throw new Error('invalid catalog revision');
  }
  const closeIndexes = new Set();
  for (const index of closes) {
    if (!Number.isInteger(index) || index < 0 || index >= orders.length) {
      throw new Error('revision close index out of range');
    }
    if (closeIndexes.has(index)) throw new Error('duplicate revision close index');
    if (!orders[index].available) throw new Error('order already closed: ' + orders[index].id);
    closeIndexes.add(index);
  }
  const overrideIndexes = new Set();
  const amounts = new Map();
  for (const item of overrides) {
    if (!item || !Number.isInteger(item.index) || item.index < 0 || item.index >= orders.length) {
      throw new Error('revision amount index out of range');
    }
    if (overrideIndexes.has(item.index)) throw new Error('duplicate revision amount index');
    if (closeIndexes.has(item.index)) throw new Error('revision target cannot be closed and repriced');
    if (!Number.isSafeInteger(item.amount) || item.amount <= 0) {
      throw new Error('invalid revision amount');
    }
    overrideIndexes.add(item.index);
    amounts.set(item.index, item.amount);
  }
  const next = orders.map((order, index) => ({
    ...order,
    available: closeIndexes.has(index) ? false : order.available,
    amount: amounts.has(index) ? amounts.get(index) : order.amount,
  }));
  if (!closeIndexes.size && !overrideIndexes.size) {
    throw new Error('catalog revision must change at least one order');
  }
  return {
    orders: next,
    closedIds: closes.map(index => orders[index].id),
    repriced: overrides.map(item => ({id: orders[item.index].id, amount: item.amount})),
  };
}

export function normalizeQuery(input = {}) {
  const sector = String(input.sector ?? '');
  const skill = String(input.skill ?? '');
  if (sector && !Object.hasOwn(sectorLabels, sector)) {
    throw new Error('未知行业');
  }
  if (skill && !Object.hasOwn(skillLabels, skill)) {
    throw new Error('未知技能');
  }
  const order = input.sort ?? 'recent';
  if (!['recent', 'amount', 'duration'].includes(order)) {
    throw new Error('未知排序');
  }
  const maxDuration = input.maxDuration === '' || input.maxDuration == null
    ? Infinity : Number(input.maxDuration);
  if (!(maxDuration > 0)) {
    throw new Error('工期必须为正数');
  }
  return {
    sector,
    skill,
    text: String(input.text ?? '').trim().toLocaleLowerCase(),
    sort: order,
    maxDuration,
    availableOnly: input.availableOnly !== false,
  };
}

export function selectOrders(orders, rawQuery) {
  const query = normalizeQuery(rawQuery);
  const filtered = orders.filter(order => {
    if (query.availableOnly && !order.available) return false;
    if (query.sector && order.sector !== query.sector) return false;
    if (query.skill && !order.skills.includes(query.skill)) return false;
    if (order.duration > query.maxDuration) return false;
    if (query.text && !(order.id + ' ' + order.title + ' ' + order.district)
      .toLocaleLowerCase().includes(query.text)) return false;
    return true;
  });
  const compare = {
    recent: (a, b) => b.updated - a.updated,
    amount: (a, b) => b.amount - a.amount,
    duration: (a, b) => a.duration - b.duration,
  }[query.sort];
  return filtered.sort((a, b) => compare(a, b) || a.id.localeCompare(b.id));
}

export function summarizeOrders(orders) {
  const summary = {count: orders.length, totalAmount: 0, sectors: {}};
  for (const order of orders) {
    summary.totalAmount += order.amount;
    summary.sectors[order.sector] = (summary.sectors[order.sector] ?? 0) + 1;
  }
  return summary;
}

export function validateOrderIndex(orders) {
  if (!Array.isArray(orders)) throw new Error('缺少订单列表');
  const ids = new Set();
  for (const order of orders) {
    if (typeof order.id !== 'string' || ids.has(order.id)) {
      throw new Error('订单编号重复或无效');
    }
    if (!Object.hasOwn(sectorLabels, order.sector) ||
        !Array.isArray(order.skills) ||
        order.skills.some(skill => !Object.hasOwn(skillLabels, skill))) {
      throw new Error('订单类别无效');
    }
    if (!Number.isSafeInteger(order.amount) || order.amount < 0 ||
        !Number.isSafeInteger(order.duration) || order.duration < 1 ||
        !Number.isFinite(order.updated) || typeof order.available !== 'boolean' ||
        typeof order.title !== 'string' || typeof order.district !== 'string') {
      throw new Error('订单字段无效');
    }
    ids.add(order.id);
  }
  return orders;
}
