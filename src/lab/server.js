import http from 'node:http';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {gzipSync} from 'node:zlib';
import {setTimeout as delay} from 'node:timers/promises';
import {generateOrders, orderDetail, reviseCatalogOrders} from '../market/catalog.js';
import {readBuild} from '../build/artifacts.js';

const mimeTypes = {
  document: 'text/html; charset=utf-8',
  script: 'text/javascript; charset=utf-8',
  style: 'text/css; charset=utf-8',
};

function acceptsGzip(request) {
  return String(request.headers['accept-encoding'] ?? '').split(',')
    .some(value => {
      const [name, ...params] = value.trim().split(';');
      return name === 'gzip' && !params.some(param => /^\s*q=0(?:\.0*)?\s*$/.test(param));
    });
}

function send(response, status, type, body, cache = 'no-store', extra = {}) {
  const headers = {
    'Content-Type': type,
    'Content-Length': body.length,
    'Cache-Control': cache,
    ...extra,
  };
  for (const [key, value] of Object.entries(headers)) {
    response.setHeader(key, value);
  }
  response.writeHead(status);
  response.end(body);
}

function json(response, status, value) {
  send(response, status, 'application/json; charset=utf-8',
    Buffer.from(JSON.stringify(value)));
}

export async function serveBuild(root, scenario) {
  const manifest = await readBuild(root);
  let orders = generateOrders(scenario.orderCount);
  let byId = new Map(orders.map(order => [order.id, order]));
  let revisionSequence = 0;
  const assets = new Map();
  for (const [name, info] of Object.entries(manifest.assets)) {
    const body = await fs.readFile(path.join(root, name));
    assets.set('/' + name, {
      info,
      body,
      gzip: gzipSync(body, {level: 6}),
    });
  }
  const history = [];
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    const start = performance.now();
    let pathname;
    try {
      pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    } catch {
      send(response, 400, 'text/plain', Buffer.from('Invalid URL'));
      return;
    }
    const record = {
      method: request.method,
      path: pathname,
      status: null,
      startedMs: start,
      finishedMs: null,
      bytes: null,
    };
    history.push(record);
    response.once('finish', () => {
      record.finishedMs = performance.now();
      record.status = response.statusCode;
      record.bytes = Number(response.getHeader('content-length') ?? 0);
    });
    response.once('close', () => {
      if (record.status === null) {
        record.status = 'aborted';
        record.finishedMs = performance.now();
      }
    });
    try {
      if (request.method !== 'GET') {
        send(response, 405, 'text/plain', Buffer.from('Method not allowed'), 'no-store', {Allow: 'GET'});
        return;
      }
      if (pathname === '/api/orders') {
        response.setHeader('X-Catalog-Revision', String(revisionSequence));
        json(response, 200, orders);
        return;
      }
      if (pathname.startsWith('/api/orders/')) {
        const id = decodeURIComponent(pathname.slice('/api/orders/'.length));
        const order = byId.get(id);
        if (!order) {
          json(response, 404, {error: 'order not found'});
          return;
        }
        if (scenario.detailDelayMs) await delay(scenario.detailDelayMs);
        response.setHeader('X-Catalog-Revision', String(revisionSequence));
        json(response, 200, orderDetail(order));
        return;
      }
      if (pathname === '/favicon.ico') {
        response.writeHead(204, {'Cache-Control': 'no-store'});
        response.end();
        return;
      }
      const asset = assets.get(pathname === '/' ? '/index.html' : pathname);
      if (!asset) {
        send(response, 404, 'text/plain', Buffer.from('Not found'));
        return;
      }
      const compressed = acceptsGzip(request);
      const cache = asset.info.type === 'document' ? 'no-store' : 'public, max-age=31536000, immutable';
      const headers = {
        Vary: 'Accept-Encoding',
        ETag: '"' + asset.info.sha256 + '"',
        'X-Build-Id': manifest.id,
      };
      if (compressed) headers['Content-Encoding'] = 'gzip';
      send(response, 200, mimeTypes[asset.info.type], compressed ? asset.gzip : asset.body, cache, headers);
    } catch (error) {
      if (!response.headersSent) {
        json(response, 400, {error: 'request could not be processed'});
      } else {
        response.destroy(error);
      }
    }
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    manifest,
    history,
    get orders() {
      return orders;
    },
    get catalogRevision() {
      return revisionSequence;
    },
    // Revise the live directory between visits. Static build artifacts remain untouched.
    reviseCatalog(revision) {
      const result = reviseCatalogOrders(orders, revision);
      orders = result.orders;
      byId = new Map(orders.map(order => [order.id, order]));
      revisionSequence += 1;
      return {orders, sequence: revisionSequence, ...result};
    },
    async close() {
      const closed = new Promise(resolve => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}
