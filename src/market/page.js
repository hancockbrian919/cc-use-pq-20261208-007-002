import {sectorLabels, skillLabels} from './catalog.js';
import {MarketState} from './state.js';

const state = new MarketState();
const grid = document.getElementById('results');
const summary = document.getElementById('summary');
const status = document.getElementById('status');
const panel = document.getElementById('panel');
const form = document.querySelector('form');
const prev = document.getElementById('previous');
const next = document.getElementById('next');
const compare = document.getElementById('compare');
const close = document.getElementById('close');
const numberFormat = new Intl.NumberFormat('zh-CN');
let pending = false;

function mark(name) {
  performance.mark(name);
}

function setStatus(message, kind = 'ready') {
  status.textContent = message;
  status.dataset.kind = kind;
}

function setBusy(value) {
  pending = value;
  panel.setAttribute('aria-busy', String(value));
  compare.disabled = value || !state.selected.size;
  for (const button of grid.querySelectorAll('[data-detail]')) {
    button.disabled = value;
  }
}

function node(tag, content, attributes = {}) {
  const element = document.createElement(tag);
  element.textContent = content;
  for (const [key, value] of Object.entries(attributes)) {
    element.setAttribute(key, value);
  }
  return element;
}

function card(order, selection) {
  const el = node('article', '', {'data-order': order.id});
  el.append(node('span', sectorLabels[order.sector], {class: 'tag'}));
  el.append(node('h2', order.title));
  el.append(node('p', order.id + ' · ' + order.district, {class: 'muted'}));
  el.append(node('p', '¥' + numberFormat.format(order.amount) + ' · ' + order.duration + ' 天'));
  el.append(node('p', order.skills.map(skill => skillLabels[skill]).join(' / ')));
  const actions = node('div', '', {class: 'actions'});
  const detail = node('button', '查看详情', {'data-detail': order.id});
  detail.disabled = pending;
  actions.append(detail);
  const selected = selection.includes(order.id);
  const button = node('button', selected ? '取消比选' : '加入比选', {
    'data-select': order.id,
    'aria-pressed': String(selected),
  });
  button.disabled = !order.available;
  actions.append(button);
  el.append(actions);
  return el;
}

function draw(view) {
  const fragment = document.createDocumentFragment();
  for (const order of view.rows) {
    fragment.append(card(order, view.selected));
  }
  if (!view.rows.length) fragment.append(node('p', '没有符合条件的订单'));
  grid.replaceChildren(fragment);
  grid.dataset.count = String(view.summary.count);
  summary.textContent = view.summary.count + ' 个可查订单 · ¥' +
    numberFormat.format(view.summary.totalAmount);
  document.getElementById('page-number').textContent =
    view.pages ? (view.page + 1) + ' / ' + view.pages : '0 / 0';
  document.getElementById('selection-count').textContent = String(view.selected.length);
  prev.disabled = view.page === 0;
  next.disabled = view.page + 1 >= view.pages;
  compare.disabled = pending || !view.selected.length;
}

function fillSelect(id, entries) {
  const select = document.getElementById(id);
  for (const [value, text] of Object.entries(entries)) {
    select.append(node('option', text, {value}));
  }
}

async function json(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error('请求失败 ' + response.status);
  return response.json();
}

async function showDetail(id) {
  if (pending) return;
  const order = state.openDetail(id);
  setBusy(true);
  panel.hidden = false;
  panel.replaceChildren(node('p', '正在加载订单详情…'));
  delete panel.dataset.detailId;
  delete panel.dataset.comparisonCount;
  mark('detail-start');
  try {
    const [module, data] = await Promise.all([
      import('./detail.js'),
      json('/api/orders/' + encodeURIComponent(id)),
    ]);
    if (state.detailId === id) {
      module.renderDetail(panel, order, data);
      mark('detail-ready');
    }
  } catch (error) {
    panel.replaceChildren(node('p', error.message));
    setStatus('详情加载失败', 'error');
    mark('detail-error');
  } finally {
    setBusy(false);
  }
}

async function showComparison() {
  if (pending || !state.selected.size) return;
  state.closeDetail();
  setBusy(true);
  panel.hidden = false;
  delete panel.dataset.detailId;
  delete panel.dataset.comparisonCount;
  mark('compare-start');
  try {
    const module = await import('./detail.js');
    module.renderComparison(panel, state.view().selectedOrders);
    mark('compare-ready');
  } catch (error) {
    setStatus(error.message, 'error');
    mark('compare-error');
  } finally {
    setBusy(false);
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  mark('filter-start');
  try {
    const values = Object.fromEntries(new FormData(form));
    values.availableOnly = form.elements.availableOnly.checked;
    draw(state.setQuery(values));
    mark('filter-ready');
    setStatus('筛选完成');
  } catch (error) {
    setStatus(error.message, 'error');
  }
});

grid.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.detail) {
    void showDetail(button.dataset.detail);
  } else if (button.dataset.select) {
    try {
      draw(state.toggleSelection(button.dataset.select));
      setStatus('比选已更新');
    } catch (error) {
      setStatus(error.message, 'error');
    }
  }
});

prev.addEventListener('click', () => draw(state.movePage(-1)));
next.addEventListener('click', () => draw(state.movePage(1)));
compare.addEventListener('click', showComparison);
close.addEventListener('click', () => {
  state.closeDetail();
  panel.hidden = true;
  panel.replaceChildren();
  delete panel.dataset.detailId;
  delete panel.dataset.comparisonCount;
});

async function start() {
  fillSelect('sector', sectorLabels);
  fillSelect('skill', skillLabels);
  mark('market-start');
  try {
    const orders = await json('/api/orders');
    draw(state.replaceOrders(orders));
    setStatus('订单已加载');
    document.body.dataset.ready = 'true';
    mark('market-ready');
  } catch (error) {
    setStatus(error.message, 'error');
    document.body.dataset.ready = 'error';
  }
}
void start();
