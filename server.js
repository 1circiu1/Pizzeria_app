// Pizzeria IoT ordering server — zero dependencies (Node 18+)
// Customer: scan table QR -> build pizza -> order goes live to kitchen.
// Admin: login-protected kitchen display, menu, tables/QR, stats.
// IoT: kitchen device (ESP32 etc.) polls /api/device/summary with a device key.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const ORDER_STATUSES = ['new', 'preparing', 'ready', 'served', 'cancelled'];

// ---------- helpers ----------
const rid = (bytes = 16) => crypto.randomBytes(bytes).toString('hex');
const hashPassword = (password, salt = rid(16)) => ({
  salt,
  hash: crypto.scryptSync(password, salt, 64).toString('hex'),
});
const verifyPassword = (password, { salt, hash }) => {
  const test = crypto.scryptSync(password, salt, 64);
  const real = Buffer.from(hash, 'hex');
  return test.length === real.length && crypto.timingSafeEqual(test, real);
};
const safeEqual = (a, b) => {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};
const money = (n) => Math.round(Number(n) * 100) / 100;
const cleanText = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) return i.address;
    }
  }
  return 'localhost';
}

// ---------- storage (JSON file, atomic writes) ----------
function defaultDb() {
  const initialPassword = process.env.ADMIN_PASSWORD || 'pizza123';
  const ing = (name, price, category) => ({ id: rid(6), name, price, category, available: true });
  return {
    settings: {
      restaurantName: 'Pizzeria Bella',
      baseName: 'Classic base',
      baseDescription: 'Dough, tomato sauce and mozzarella',
      basePrice: 10,
      currency: 'lei',
      publicBaseUrl: '', // e.g. http://192.168.1.50:3000 — used for QR codes
    },
    ingredients: [
      ing('Pepperoni', 5, 'Meat'), ing('Ham', 5, 'Meat'), ing('Salami', 5, 'Meat'),
      ing('Bacon', 6, 'Meat'), ing('Chicken', 6, 'Meat'),
      ing('Onions', 3, 'Vegetables'), ing('Mushrooms', 3, 'Vegetables'), ing('Bell peppers', 3, 'Vegetables'),
      ing('Olives', 3, 'Vegetables'), ing('Corn', 3, 'Vegetables'), ing('Cherry tomatoes', 3, 'Vegetables'),
      ing('Jalapeños', 3, 'Vegetables'), ing('Pineapple', 3, 'Vegetables'),
      ing('Extra mozzarella', 4, 'Cheese'), ing('Gorgonzola', 5, 'Cheese'), ing('Parmesan', 4, 'Cheese'),
      ing('Egg', 2, 'Extras'), ing('Fresh basil', 2, 'Extras'), ing('Chili oil', 2, 'Extras'),
    ],
    tables: Array.from({ length: 6 }, (_, i) => ({ id: i + 1, name: `Table ${i + 1}`, token: rid(8) })),
    orders: [],
    nextOrderId: 1,
    admin: { username: process.env.ADMIN_USER || 'admin', ...hashPassword(initialPassword), mustChange: !process.env.ADMIN_PASSWORD },
    deviceKey: rid(12),
  };
}

let db;
function loadDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DATA_FILE)) {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } else {
    db = defaultDb();
    saveDb();
    console.log(`\n  Created ${DATA_FILE}`);
    console.log(`  Admin login: ${db.admin.username} / ${process.env.ADMIN_PASSWORD ? '(from ADMIN_PASSWORD)' : 'pizza123'}  — change it in Admin > Settings\n`);
  }
}
let saveTimer = null;
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  }, 50);
}

// ---------- sessions & rate limits ----------
const sessions = new Map(); // token -> expiresAt
const loginFailures = new Map(); // ip -> {count, until}
const tableOrderTimes = new Map(); // tableId -> [timestamps]

function getCookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}
function isAdmin(req) {
  const tok = getCookie(req, 'sid');
  if (!tok) return false;
  const exp = sessions.get(tok);
  if (!exp || exp < Date.now()) { sessions.delete(tok); return false; }
  return true;
}
function clientIp(req) { return req.socket.remoteAddress || 'unknown'; }

// ---------- live updates (Server-Sent Events) ----------
const kitchenClients = new Set();
const orderClients = new Map(); // orderId -> Set(res)

function sseOpen(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => clearInterval(ping));
}
const sseSend = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function broadcastOrder(order, event) {
  for (const res of kitchenClients) sseSend(res, event, order);
  for (const res of orderClients.get(order.id) || []) sseSend(res, 'status', publicOrder(order));
}

// ---------- domain ----------
function findTable(id, token) {
  const t = db.tables.find((x) => x.id === Number(id));
  return t && token && safeEqual(t.token, token) ? t : null;
}
function publicOrder(o) {
  return { id: o.id, tableName: o.tableName, status: o.status, total: o.total, pizzas: o.pizzas, note: o.note, createdAt: o.createdAt, updatedAt: o.updatedAt };
}
function menuPayload() {
  const s = db.settings;
  return {
    restaurantName: s.restaurantName, baseName: s.baseName, baseDescription: s.baseDescription,
    basePrice: s.basePrice, currency: s.currency,
    ingredients: db.ingredients.filter((i) => i.available).map(({ id, name, price, category }) => ({ id, name, price, category })),
  };
}

function createOrder(table, body) {
  if (!Array.isArray(body.pizzas) || body.pizzas.length === 0) throw httpError(400, 'Your order is empty.');
  if (body.pizzas.length > 20) throw httpError(400, 'Too many pizzas in one order (max 20).');

  const now = Date.now();
  const recent = (tableOrderTimes.get(table.id) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (recent.length >= 8) throw httpError(429, 'Too many orders from this table. Please ask the staff.');

  const byId = new Map(db.ingredients.filter((i) => i.available).map((i) => [i.id, i]));
  const base = money(db.settings.basePrice);
  const pizzas = body.pizzas.map((p) => {
    const qty = Math.trunc(Number(p.qty));
    if (!(qty >= 1 && qty <= 10)) throw httpError(400, 'Quantity must be between 1 and 10.');
    const ids = [...new Set(Array.isArray(p.extras) ? p.extras : [])];
    if (ids.length > 25) throw httpError(400, 'Too many extras on one pizza.');
    const extras = ids.map((id) => {
      const ing = byId.get(id);
      if (!ing) throw httpError(409, 'An ingredient you picked is no longer available. Please refresh the menu.');
      return { name: ing.name, price: money(ing.price) };
    });
    const unitPrice = money(base + extras.reduce((s, e) => s + e.price, 0));
    return { qty, extras, unitPrice, lineTotal: money(unitPrice * qty), note: cleanText(p.note, 200) };
  });

  const order = {
    id: db.nextOrderId++,
    key: rid(12), // lets the customer follow their own order
    tableId: table.id,
    tableName: table.name,
    pizzas,
    note: cleanText(body.note, 300),
    total: money(pizzas.reduce((s, p) => s + p.lineTotal, 0)),
    status: 'new',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  db.orders.push(order);
  recent.push(now);
  tableOrderTimes.set(table.id, recent);
  saveDb();
  broadcastOrder(order, 'order-new');
  return order;
}

// ---------- HTTP plumbing ----------
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 100 * 1024) { reject(httpError(413, 'Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(httpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const PAGES = { '/': 'login.html', '/login': 'login.html', '/order': 'order.html', '/kitchen': 'kitchen.html', '/admin': 'admin.html' };
const ADMIN_PAGES = new Set(['/kitchen', '/admin']);

function serveStatic(req, res, pathname) {
  let file = PAGES[pathname] || pathname.slice(1);
  if (ADMIN_PAGES.has(pathname) && !isAdmin(req)) {
    res.writeHead(302, { Location: '/login?next=' + encodeURIComponent(pathname) });
    return res.end();
  }
  const full = path.normalize(path.join(PUBLIC_DIR, file));
  if (!full.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  });
}

// ---------- routes ----------
async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  let match;

  // ----- public (customer) -----
  if (p === '/api/menu' && m === 'GET') {
    const table = findTable(url.searchParams.get('table'), url.searchParams.get('t'));
    if (!table) throw httpError(404, 'Unknown table. Please scan the QR code on your table again.');
    return sendJson(res, 200, { table: { id: table.id, name: table.name }, ...menuPayload() });
  }
  if (p === '/api/orders' && m === 'POST') {
    const body = await readBody(req);
    const table = findTable(body.table, body.t);
    if (!table) throw httpError(404, 'Unknown table. Please scan the QR code on your table again.');
    const order = createOrder(table, body);
    return sendJson(res, 201, { id: order.id, key: order.key, order: publicOrder(order) });
  }
  if ((match = p.match(/^\/api\/orders\/(\d+)\/stream$/)) && m === 'GET') {
    const order = db.orders.find((o) => o.id === Number(match[1]));
    if (!order || !safeEqual(order.key, url.searchParams.get('key') || '')) throw httpError(404, 'Order not found');
    sseOpen(req, res);
    sseSend(res, 'status', publicOrder(order));
    if (!orderClients.has(order.id)) orderClients.set(order.id, new Set());
    orderClients.get(order.id).add(res);
    req.on('close', () => orderClients.get(order.id)?.delete(res));
    return;
  }

  // ----- IoT kitchen device -----
  if (p === '/api/device/summary' && m === 'GET') {
    if (!safeEqual(req.headers['x-device-key'] || url.searchParams.get('key') || '', db.deviceKey)) throw httpError(401, 'Bad device key');
    const active = db.orders.filter((o) => o.status === 'new' || o.status === 'preparing');
    return sendJson(res, 200, {
      newCount: active.filter((o) => o.status === 'new').length,
      preparingCount: active.filter((o) => o.status === 'preparing').length,
      latestOrderId: db.orders.length ? db.orders[db.orders.length - 1].id : 0,
      oldestNewTable: active.find((o) => o.status === 'new')?.tableName || '',
    });
  }

  // ----- auth -----
  if (p === '/api/login' && m === 'POST') {
    const ip = clientIp(req);
    const f = loginFailures.get(ip);
    if (f && f.count >= 5 && f.until > Date.now()) throw httpError(429, 'Too many failed attempts. Try again in a few minutes.');
    const { username, password } = await readBody(req);
    const ok = typeof username === 'string' && typeof password === 'string' &&
      safeEqual(username, db.admin.username) && verifyPassword(password, db.admin);
    if (!ok) {
      const n = (f && f.until > Date.now() ? f.count : 0) + 1;
      loginFailures.set(ip, { count: n, until: Date.now() + 15 * 60 * 1000 });
      throw httpError(401, 'Wrong username or password.');
    }
    loginFailures.delete(ip);
    const tok = rid(32);
    sessions.set(tok, Date.now() + SESSION_TTL_MS);
    return sendJson(res, 200, { ok: true, mustChange: !!db.admin.mustChange }, {
      'Set-Cookie': `sid=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`,
    });
  }
  if (p === '/api/logout' && m === 'POST') {
    sessions.delete(getCookie(req, 'sid'));
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }

  // ----- admin only below -----
  if (!p.startsWith('/api/admin/')) throw httpError(404, 'Not found');
  if (!isAdmin(req)) throw httpError(401, 'Please log in.');

  if (p === '/api/admin/me' && m === 'GET') {
    return sendJson(res, 200, { username: db.admin.username, mustChange: !!db.admin.mustChange });
  }
  if (p === '/api/admin/stream' && m === 'GET') {
    sseOpen(req, res);
    kitchenClients.add(res);
    req.on('close', () => kitchenClients.delete(res));
    return;
  }
  if (p === '/api/admin/orders' && m === 'GET') {
    const scope = url.searchParams.get('scope') || 'active';
    let list = db.orders;
    if (scope === 'active') list = list.filter((o) => o.status === 'new' || o.status === 'preparing' || o.status === 'ready');
    else list = list.slice(-300);
    return sendJson(res, 200, list.map((o) => ({ ...publicOrder(o), tableId: o.tableId })).reverse());
  }
  if ((match = p.match(/^\/api\/admin\/orders\/(\d+)$/)) && m === 'PATCH') {
    const order = db.orders.find((o) => o.id === Number(match[1]));
    if (!order) throw httpError(404, 'Order not found');
    const { status } = await readBody(req);
    if (!ORDER_STATUSES.includes(status)) throw httpError(400, 'Invalid status');
    order.status = status;
    order.updatedAt = new Date().toISOString();
    saveDb();
    broadcastOrder(order, 'order-update');
    return sendJson(res, 200, publicOrder(order));
  }
  if (p === '/api/admin/stats' && m === 'GET') {
    const today = new Date().toDateString();
    const todays = db.orders.filter((o) => new Date(o.createdAt).toDateString() === today && o.status !== 'cancelled');
    const counts = {};
    for (const o of todays) for (const pz of o.pizzas) for (const e of pz.extras) counts[e.name] = (counts[e.name] || 0) + pz.qty;
    return sendJson(res, 200, {
      ordersToday: todays.length,
      pizzasToday: todays.reduce((s, o) => s + o.pizzas.reduce((a, pz) => a + pz.qty, 0), 0),
      revenueToday: money(todays.reduce((s, o) => s + o.total, 0)),
      topExtras: Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count })),
    });
  }

  // menu
  if (p === '/api/admin/menu' && m === 'GET') {
    return sendJson(res, 200, { settings: db.settings, ingredients: db.ingredients });
  }
  if (p === '/api/admin/settings' && m === 'PUT') {
    const b = await readBody(req);
    const s = db.settings;
    if (b.restaurantName !== undefined) s.restaurantName = cleanText(b.restaurantName, 60) || s.restaurantName;
    if (b.baseName !== undefined) s.baseName = cleanText(b.baseName, 60) || s.baseName;
    if (b.baseDescription !== undefined) s.baseDescription = cleanText(b.baseDescription, 160);
    if (b.currency !== undefined) s.currency = cleanText(b.currency, 8) || s.currency;
    if (b.basePrice !== undefined) {
      const v = Number(b.basePrice);
      if (!(v >= 0 && v <= 10000)) throw httpError(400, 'Invalid base price');
      s.basePrice = money(v);
    }
    if (b.publicBaseUrl !== undefined) {
      const u = cleanText(b.publicBaseUrl, 200).replace(/\/+$/, '');
      if (u && !/^https?:\/\/[^\s/]+/.test(u)) throw httpError(400, 'Public URL must start with http:// or https://');
      s.publicBaseUrl = u;
    }
    saveDb();
    return sendJson(res, 200, s);
  }
  if (p === '/api/admin/ingredients' && m === 'POST') {
    const b = await readBody(req);
    const ing = validateIngredient({ id: rid(6), available: true }, b);
    db.ingredients.push(ing);
    saveDb();
    return sendJson(res, 201, ing);
  }
  if ((match = p.match(/^\/api\/admin\/ingredients\/([a-f0-9]+)$/))) {
    const idx = db.ingredients.findIndex((i) => i.id === match[1]);
    if (idx < 0) throw httpError(404, 'Ingredient not found');
    if (m === 'PUT') {
      const b = await readBody(req);
      db.ingredients[idx] = validateIngredient(db.ingredients[idx], b);
      saveDb();
      return sendJson(res, 200, db.ingredients[idx]);
    }
    if (m === 'DELETE') {
      db.ingredients.splice(idx, 1);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
  }

  // tables & QR
  if (p === '/api/admin/tables' && m === 'GET') {
    return sendJson(res, 200, { tables: db.tables, baseUrl: db.settings.publicBaseUrl || `http://${lanAddress()}:${PORT}` });
  }
  if (p === '/api/admin/tables' && m === 'POST') {
    const b = await readBody(req);
    const id = db.tables.reduce((mx, t) => Math.max(mx, t.id), 0) + 1;
    const t = { id, name: cleanText(b.name, 40) || `Table ${id}`, token: rid(8) };
    db.tables.push(t);
    saveDb();
    return sendJson(res, 201, t);
  }
  if ((match = p.match(/^\/api\/admin\/tables\/(\d+)(\/rotate)?$/))) {
    const t = db.tables.find((x) => x.id === Number(match[1]));
    if (!t) throw httpError(404, 'Table not found');
    if (match[2] && m === 'POST') { t.token = rid(8); saveDb(); return sendJson(res, 200, t); }
    if (!match[2] && m === 'PUT') {
      const b = await readBody(req);
      t.name = cleanText(b.name, 40) || t.name;
      saveDb();
      return sendJson(res, 200, t);
    }
    if (!match[2] && m === 'DELETE') {
      db.tables = db.tables.filter((x) => x !== t);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
  }

  // security
  if (p === '/api/admin/password' && m === 'POST') {
    const { current, next } = await readBody(req);
    if (typeof current !== 'string' || !verifyPassword(current, db.admin)) throw httpError(400, 'Current password is wrong.');
    if (typeof next !== 'string' || next.length < 8) throw httpError(400, 'New password must be at least 8 characters.');
    Object.assign(db.admin, hashPassword(next), { mustChange: false });
    // log out every other session
    const mine = getCookie(req, 'sid');
    for (const tok of sessions.keys()) if (tok !== mine) sessions.delete(tok);
    saveDb();
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/admin/device' && m === 'GET') {
    return sendJson(res, 200, { deviceKey: db.deviceKey, summaryUrl: `http://${lanAddress()}:${PORT}/api/device/summary` });
  }
  if (p === '/api/admin/device/rotate' && m === 'POST') {
    db.deviceKey = rid(12);
    saveDb();
    return sendJson(res, 200, { deviceKey: db.deviceKey });
  }

  throw httpError(404, 'Not found');
}

function validateIngredient(target, b) {
  const out = { ...target };
  if (b.name !== undefined || !out.name) {
    out.name = cleanText(b.name, 40);
    if (!out.name) throw httpError(400, 'Name is required');
  }
  if (b.price !== undefined || out.price === undefined) {
    const v = Number(b.price);
    if (!(v >= 0 && v <= 1000)) throw httpError(400, 'Invalid price');
    out.price = money(v);
  }
  if (b.category !== undefined || !out.category) out.category = cleanText(b.category, 30) || 'Extras';
  if (b.available !== undefined) out.available = !!b.available;
  return out;
}

// ---------- server ----------
loadDb();
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  try {
    if (url.pathname.startsWith('/api/')) {
      // basic CSRF guard: state-changing admin calls must be same-origin JSON
      if (req.method !== 'GET' && url.pathname.startsWith('/api/admin/') && !String(req.headers['content-type'] || '').includes('application/json')) {
        throw httpError(415, 'Expected JSON');
      }
      await handleApi(req, res, url);
    } else if (req.method === 'GET') {
      serveStatic(req, res, url.pathname);
    } else {
      throw httpError(405, 'Method not allowed');
    }
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Server error' : err.message });
    else res.end();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const ip = lanAddress();
  console.log(`Pizzeria server running`);
  console.log(`  Admin / login : http://localhost:${PORT}/login`);
  console.log(`  Kitchen       : http://localhost:${PORT}/kitchen`);
  console.log(`  On your LAN   : http://${ip}:${PORT}  (phones must use this address)`);
});
