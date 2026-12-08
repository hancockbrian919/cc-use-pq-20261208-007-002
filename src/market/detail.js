import {skillLabels} from './catalog.js';

export function describeDetail(order, detail) {
  if (detail.id !== order.id || !Array.isArray(detail.deliverables)
      || !Array.isArray(detail.milestones)) {
    throw new Error('详情版本不匹配');
  }
  let previousDay = 0;
  let percent = 0;
  const milestones = detail.milestones.map(item => {
    if (!Number.isInteger(item.day) || item.day < previousDay || item.day > order.duration ||
        !Number.isFinite(item.percent) || item.percent < 0) {
      throw new Error('阶段计划无效');
    }
    previousDay = item.day;
    percent += item.percent;
    return {...item, payment: Math.round(order.amount * item.percent / 100)};
  });
  if (percent !== 100) throw new Error('结算比例无效');
  const assigned = milestones.reduce((sum, row) => sum + row.payment, 0);
  milestones.at(-1).payment += order.amount - assigned;
  return {
    title: order.title,
    description: String(detail.description),
    deliverables: detail.deliverables.map(item => ({
      label: skillLabels[item.skill] ?? item.skill,
      reviewDays: item.reviewDays,
    })),
    milestones,
  };
}

export function compareOrders(orders) {
  if (!orders.length) return {rows: [], sharedSkills: [], total: 0};
  const sharedSkills = orders[0].skills.filter(skill =>
    orders.every(order => order.skills.includes(skill)));
  const quickest = Math.min(...orders.map(order => order.duration));
  const highest = Math.max(...orders.map(order => order.amount));
  return {
    sharedSkills,
    total: orders.reduce((sum, order) => sum + order.amount, 0),
    rows: orders.map(order => ({
      id: order.id,
      title: order.title,
      duration: order.duration,
      amount: order.amount,
      daily: Math.round(order.amount / order.duration),
      fastest: order.duration === quickest,
      highest: order.amount === highest,
      skills: order.skills.map(skill => skillLabels[skill]),
    })),
  };
}

function append(parent, tag, text, className) {
  const child = document.createElement(tag);
  child.textContent = text;
  if (className) child.className = className;
  parent.append(child);
  return child;
}

export function renderDetail(panel, order, data) {
  const detail = describeDetail(order, data);
  panel.replaceChildren();
  append(panel, 'h2', detail.title);
  append(panel, 'p', detail.description);
  append(panel, 'h3', '交付清单');
  const list = append(panel, 'ul', '');
  for (const row of detail.deliverables) {
    append(list, 'li', row.label + '，审阅 ' + row.reviewDays + ' 天');
  }
  append(panel, 'h3', '阶段计划');
  const table = append(panel, 'table', '');
  for (const row of detail.milestones) {
    const tr = append(table, 'tr', '');
    append(tr, 'th', row.name);
    append(tr, 'td', '第 ' + row.day + ' 天');
    append(tr, 'td', '¥' + row.payment);
  }
  panel.dataset.detailId = order.id;
}

export function renderComparison(panel, orders) {
  const comparison = compareOrders(orders);
  panel.replaceChildren();
  append(panel, 'h2', '订单比选');
  append(panel, 'p', '预算合计 ¥' + comparison.total);
  append(panel, 'p', '共同技能：' + comparison.sharedSkills.map(skill => skillLabels[skill]).join('、'));
  const table = append(panel, 'table', '');
  const heading = append(table, 'tr', '');
  for (const label of ['订单', '工期', '金额', '日均预算']) {
    append(heading, 'th', label);
  }
  for (const row of comparison.rows) {
    const tr = append(table, 'tr', '');
    append(tr, 'th', row.title);
    append(tr, 'td', row.duration + ' 天' + (row.fastest ? '（最快）' : ''));
    append(tr, 'td', '¥' + row.amount + (row.highest ? '（最高）' : ''));
    append(tr, 'td', '¥' + row.daily);
  }
  panel.dataset.comparisonCount = String(comparison.rows.length);
}
