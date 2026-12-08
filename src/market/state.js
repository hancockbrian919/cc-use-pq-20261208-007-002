import {normalizeQuery, selectOrders, summarizeOrders, validateOrderIndex} from './catalog.js';

export class MarketState {
  constructor(pageSize = 30) {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
      throw new TypeError('invalid page size');
    }
    this.pageSize = pageSize;
    this.orders = [];
    this.byId = new Map();
    this.query = normalizeQuery();
    this.page = 0;
    this.selected = new Set();
    this.detailId = null;
    this.status = 'loading';
  }

  replaceOrders(orders) {
    this.orders = validateOrderIndex(orders);
    this.byId = new Map(orders.map(order => [order.id, order]));
    this.selected = new Set([...this.selected].filter(id => this.byId.get(id)?.available));
    if (!this.byId.has(this.detailId)) {
      this.detailId = null;
    }
    this.page = 0;
    this.status = 'ready';
    return this.view();
  }

  setQuery(query) {
    this.query = normalizeQuery({...this.query, ...query});
    this.page = 0;
    return this.view();
  }

  movePage(delta) {
    const total = selectOrders(this.orders, this.query).length;
    const last = Math.max(0, Math.ceil(total / this.pageSize) - 1);
    this.page = Math.min(last, Math.max(0, this.page + delta));
    return this.view();
  }

  toggleSelection(id) {
    if (this.selected.has(id)) {
      this.selected.delete(id);
    } else {
      if (!this.byId.get(id)?.available) {
        throw new Error('订单已关闭或不存在');
      }
      if (this.selected.size >= 3) {
        throw new Error('最多同时比选三个订单');
      }
      this.selected.add(id);
    }
    return this.view();
  }

  openDetail(id) {
    const order = this.byId.get(id);
    if (!order) throw new Error('订单不存在');
    this.detailId = id;
    return order;
  }

  closeDetail() {
    this.detailId = null;
  }

  clearSelection() {
    this.selected.clear();
    return this.view();
  }

  view() {
    const matches = selectOrders(this.orders, this.query);
    const pages = Math.ceil(matches.length / this.pageSize);
    const start = this.page * this.pageSize;
    return {
      rows: matches.slice(start, start + this.pageSize),
      summary: summarizeOrders(matches),
      page: this.page,
      pages,
      selected: [...this.selected],
      selectedOrders: [...this.selected].map(id => this.byId.get(id)),
      status: this.status,
    };
  }
}
