import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateOrders, normalizeQuery, selectOrders, summarizeOrders,
  validateOrderIndex, orderDetail} from '../src/market/catalog.js';
import {MarketState} from '../src/market/state.js';
import {describeDetail, compareOrders} from '../src/market/detail.js';

test('deterministic bounded catalog has distinct IDs and all business sectors', () => {
  const records = generateOrders(240);
  assert.equal(records.length, 240);
  assert.deepEqual(records, generateOrders(240));
  assert.equal(new Set(records.map(order => order.id)).size, 240);
  assert.equal(new Set(records.map(order => order.sector)).size, 4);
  assert.equal(records.filter(order => !order.available).length, 22);
  assert.equal(records[0].id, 'OP-00001');
  assert.equal(records.at(-1).id, 'OP-00240');
  assert.throws(() => generateOrders(7), /order count/);
  assert.throws(() => generateOrders(12001), /order count/);
  assert.throws(() => generateOrders(10.5), /order count/);
});

test('all filters combine with stable descending budget order and exact summary', () => {
  const records = generateOrders(360);
  const query = {
    sector: 'industry',
    skill: 'data',
    sort: 'amount',
    maxDuration: 19,
    text: '企业',
  };
  const selected = selectOrders(records, query);
  const expected = records.filter(order => order.available && order.sector === 'industry' &&
    order.skills.includes('data') && order.duration <= 19);
  assert.ok(selected.length > 5);
  assert.deepEqual(new Set(selected), new Set(expected));
  for (let i = 1; i < selected.length; i++) {
    assert.ok(selected[i - 1].amount >= selected[i].amount);
  }
  const summary = summarizeOrders(selected);
  assert.equal(summary.count, expected.length);
  assert.equal(summary.totalAmount, expected.reduce((sum, order) => sum + order.amount, 0));
  assert.deepEqual(summary.sectors, {industry: expected.length});
  assert.equal(records[0].id, 'OP-00001');
});

test('closed orders require explicit inclusion, and text matches IDs case-insensitively', () => {
  const records = generateOrders(40);
  assert.equal(selectOrders(records, {text: ' op-00001 '}).length, 0);
  const all = selectOrders(records, {text: ' op-00001 ', availableOnly: false});
  assert.equal(all.length, 1);
  assert.equal(all[0].available, false);
  assert.deepEqual(summarizeOrders([]), {count: 0, totalAmount: 0, sectors: {}});
  assert.equal(normalizeQuery().maxDuration, Infinity);
  assert.throws(() => normalizeQuery({maxDuration: 0}), /工期/);
  assert.throws(() => normalizeQuery({sector: 'wrong'}), /行业/);
  assert.throws(() => normalizeQuery({skill: 'wrong'}), /技能/);
  assert.throws(() => normalizeQuery({sort: 'wrong'}), /排序/);
});

test('sort ties use order identity without changing source index', () => {
  const records = generateOrders(16).filter(order => order.available);
  const tied = records.map(order => ({...order, amount: 9000, duration: 4, updated: 1000})).reverse();
  for (const sort of ['recent', 'duration', 'amount']) {
    const sorted = selectOrders(tied, {sort});
    assert.deepEqual(sorted.map(order => order.id), records.map(order => order.id));
  }
  assert.equal(tied[0].id, records.at(-1).id);
});

test('invalid catalog updates do not replace previous valid state', () => {
  const state = new MarketState();
  const records = generateOrders(40);
  state.replaceOrders(records);
  const initial = state.view();
  assert.throws(() => state.replaceOrders([records[1], records[1]]), /重复/);
  assert.deepEqual(state.view(), initial);
  assert.throws(() => validateOrderIndex([{...records[1], skills: ['bad']}]), /类别/);
  assert.throws(() => validateOrderIndex([{...records[1], amount: -1}]), /字段/);
  assert.throws(() => validateOrderIndex([{...records[1], duration: 0}]), /字段/);
  assert.throws(() => validateOrderIndex([{...records[1], available: 1}]), /字段/);
  assert.throws(() => validateOrderIndex(null), /列表/);
});

test('paging clamps both ends and resets on changed filters while preserving comparison', () => {
  const records = generateOrders(96);
  const state = new MarketState(5);
  const initial = state.replaceOrders(records);
  assert.equal(initial.page, 0);
  assert.equal(initial.rows.length, 5);
  assert.equal(initial.pages, Math.ceil(initial.summary.count / 5));
  const selected = initial.rows[0];
  state.toggleSelection(selected.id);
  assert.equal(state.movePage(-5).page, 0);
  const last = state.movePage(100);
  assert.equal(last.page, initial.pages - 1);
  assert.ok(last.rows.length > 0);
  assert.ok(last.rows.length <= 5);
  assert.equal(state.movePage(1).page, last.page);
  const filtered = state.setQuery({sector: 'public'});
  assert.equal(filtered.page, 0);
  assert.ok(filtered.rows.every(order => order.sector === 'public'));
  assert.deepEqual(filtered.selected, [selected.id]);
  const empty = state.setQuery({text: 'no existing order'});
  assert.equal(empty.pages, 0);
  assert.equal(empty.rows.length, 0);
  assert.equal(state.movePage(1).page, 0);
  assert.deepEqual(state.clearSelection().selected, []);
});

test('selection cap and refresh preserve valid orders only', () => {
  const records = generateOrders(50);
  const state = new MarketState(6);
  const choices = state.replaceOrders(records).rows;
  state.toggleSelection(choices[0].id);
  state.toggleSelection(choices[1].id);
  state.toggleSelection(choices[2].id);
  assert.throws(() => state.toggleSelection(choices[3].id), /三个/);
  assert.throws(() => state.toggleSelection(records[0].id), /关闭/);
  assert.throws(() => state.toggleSelection('missing'), /不存在/);
  assert.equal(state.view().selected.length, 3);
  state.openDetail(choices[0].id);
  const replacement = records.filter(order => order.id !== choices[0].id)
    .map(order => order.id === choices[1].id ? {...order, available: false} : order);
  const refreshed = state.replaceOrders(replacement);
  assert.equal(state.detailId, null);
  assert.deepEqual(refreshed.selected, [choices[2].id]);
  assert.equal(refreshed.selectedOrders[0].id, choices[2].id);
  assert.throws(() => state.openDetail(choices[0].id), /不存在/);
  assert.equal(state.openDetail(choices[2].id).id, choices[2].id);
  state.closeDetail();
  assert.equal(state.detailId, null);
  assert.deepEqual(state.toggleSelection(choices[2].id).selected, []);
});

test('details preserve exact settlement and reject mismatched plan', () => {
  const order = generateOrders(20)[7];
  const detail = orderDetail(order);
  const rendered = describeDetail(order, detail);
  assert.equal(rendered.title, order.title);
  assert.equal(rendered.milestones.length, 3);
  assert.equal(rendered.milestones.reduce((sum, item) => sum + item.payment, 0), order.amount);
  assert.equal(rendered.deliverables.length, order.skills.length);
  assert.equal(rendered.milestones.at(-1).day, order.duration);
  assert.throws(() => describeDetail(order, {...detail, id: 'other'}), /版本/);
  assert.throws(() => describeDetail(order, {...detail, milestones: [{day: 1, percent: 90}]}), /比例/);
  assert.throws(() => describeDetail(order, {...detail, milestones: [
    {day: 2, percent: 50}, {day: 1, percent: 50},
  ]}), /阶段/);
  assert.throws(() => describeDetail(order, {...detail, milestones: [
    {day: order.duration + 1, percent: 100},
  ]}), /阶段/);
});

test('comparison retains ties, calculates daily rate and intersection', () => {
  const records = generateOrders(60);
  const a = records[1];
  const b = {...records[5], amount: a.amount, duration: a.duration};
  const comparison = compareOrders([a, b]);
  assert.equal(comparison.total, a.amount + b.amount);
  assert.deepEqual(comparison.sharedSkills, a.skills.filter(skill => b.skills.includes(skill)));
  assert.deepEqual(comparison.rows.map(row => row.id), [a.id, b.id]);
  assert.ok(comparison.rows.every(row => row.fastest && row.highest));
  assert.ok(comparison.rows.every(row => row.daily === Math.round(a.amount / a.duration)));
  assert.deepEqual(compareOrders([]), {rows: [], sharedSkills: [], total: 0});
});
