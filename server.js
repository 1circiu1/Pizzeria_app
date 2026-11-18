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
// Pizza photos are PNG files in public/img, named after the pizza: "Patrick's Pizza" -> /img/patricks-pizza.png
const photoPath = (name) => '/img/' + name.toLowerCase().normalize('NFD').replace(/[̀-ͯ']/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '.png';

function menuDefaults() {
  const size = (label, extra) => ({ id: rid(4), label, extra });
  const sizes = [size('18"', 0), size('22"', 8), size('26"', 16)];
  const pz = (name, description, price, image) => ({ id: rid(6), name, description, price, image: image || photoPath(name), available: true });
  return {
    sizes,
    menuPizzas: [
      pz("Patrick's Pizza", 'Prosciutto, spicy salami, jalapeños, mozzarella, parmesan', 30, '/img/patrick.png'),
      pz('Margherita', 'Tomato sauce, mozzarella, fresh basil', 18, '/img/margherita.png'),
      pz('Diavolo', 'Tomato sauce, mozzarella, spicy salami, chili', 24, '/img/diavolo.png'),
      pz('Quattro Formaggi', 'Mozzarella, gorgonzola, parmesan, emmental', 26, '/img/quatro_formagi.png'),
      pz('Capricciosa', 'Tomato sauce, mozzarella, ham, mushrooms, artichokes, olives', 25, '/img/Capricciosa.png'),
      pz('Prosciutto e Funghi', 'Tomato sauce, mozzarella, ham, mushrooms', 24, '/img/prsciuto_e_funghi.png'),
      pz('Vegetariana', 'Tomato sauce, mozzarella, peppers, mushrooms, onions, olives, corn', 23, '/img/veggie.png'),
      pz('Hawaii', 'Tomato sauce, mozzarella, ham, pineapple', 24, '/img/hawaii.png'),
    ],
    // Family deal: 2 pizzas in the "normal" size + 1 pizza in the "free" size at no cost
    family: { enabled: true, normalSizeId: sizes[1].id, freeSizeId: sizes[0].id },
    drinks: drinkDefaults(),
  };
}

// A drink with a "joke" can't be ordered: the customer gets the joke as a pop-up instead.
function drinkDefaults() {
  const d = (category, name, price, joke = '') => ({
    id: rid(6), category, name, price, joke, available: true,
    image: photoPath(name).replace('/img/', '/img/drinks/'),
  });
  return [
    d('Coffee', 'Espresso', 9),
    d('Coffee', 'Latte', 14),
    d('Coffee', 'Latte macchiato', 15),
    d('Coffee', 'Matcha', 16, "We don't serve herbivores. 🐄🌿"),
    d('Cold drinks', 'Water', 8),
    d('Cold drinks', 'Cola', 10),
    d('Cold drinks', 'Cola Zero', 10),
    d('Cold drinks', 'Sprite', 10),
    d('Lemonades', 'Classic lemonade', 16),
    d('Lemonades', 'Passion fruit & raspberry lemonade', 18),
    d('Lemonades', 'Charcoal lemonade', 18),
    d('Lemonades', 'Mint & lime lemonade', 17),
    d('Lemonades', 'Strawberry lemonade', 17),
    d('Beers', 'Peroni 0.33', 13),
    d('Beers', 'Peroni 0.33 Zero', 13),
  ];
}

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
    ...menuDefaults(),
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
    migrateDb();
  } else {
    db = defaultDb();
    saveDb();
    console.log(`\n  Created ${DATA_FILE}`);
    console.log(`  Admin login: ${db.admin.username} / ${process.env.ADMIN_PASSWORD ? '(from ADMIN_PASSWORD)' : 'pizza123'}  — change it in Admin > Settings\n`);
  }
}
// Upgrade a db.json created by an older version of the app
function migrateDb() {
  let changed = false;
  if (!db.sizes || !db.menuPizzas || !db.family) {
    const d = menuDefaults();
    db.sizes ||= d.sizes;
    db.menuPizzas ||= d.menuPizzas;
    db.family ||= { enabled: true, normalSizeId: db.sizes[1]?.id || db.sizes[0]?.id, freeSizeId: db.sizes[0]?.id };
    changed = true;
  }
  for (const p of db.menuPizzas) {
    if (!p.image) { p.image = photoPath(p.name); changed = true; }
  }
  if (!db.drinks) { db.drinks = drinkDefaults(); changed = true; }
  for (const o of db.orders) {
    if (o.items) continue;
    o.items = (o.pizzas || []).map((p) => ({
      kind: 'custom', qty: p.qty, title: 'Your choice',
      lines: [p.extras.length ? '+ ' + p.extras.map((e) => e.name).join(', ') : 'no extras'],
      names: ['Your choice'], extras: p.extras, unitPrice: p.unitPrice, lineTotal: p.lineTotal, note: p.note,
    }));
    delete o.pizzas;
    changed = true;
  }
  if (changed) saveDb();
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
  return { id: o.id, tableName: o.tableName, status: o.status, total: o.total, items: o.items, note: o.note, createdAt: o.createdAt, updatedAt: o.updatedAt };
}
const sizeById = (id) => db.sizes.find((s) => s.id === id);
function familyPayload() {
  const normal = sizeById(db.family.normalSizeId), free = sizeById(db.family.freeSizeId);
  return db.family.enabled && normal && free ? { normalSize: normal, freeSize: free } : null;
}
function menuPayload() {
  const s = db.settings;
  return {
    restaurantName: s.restaurantName, baseName: s.baseName, baseDescription: s.baseDescription,
    basePrice: s.basePrice, currency: s.currency,
    ingredients: db.ingredients.filter((i) => i.available).map(({ id, name, price, category }) => ({ id, name, price, category })),
    pizzas: db.menuPizzas.filter((p) => p.available).map(({ id, name, description, price, image }) => ({ id, name, description, price, image })),
    sizes: db.sizes,
    family: familyPayload(),
    drinks: db.drinks.filter((d) => d.available).map(({ id, name, category, price, image, joke }) => ({ id, name, category, price, image, joke })),
  };
}

const STALE = 'Something you picked is no longer available. Please refresh the menu.';
function buildItem(p, ingById, pizzaById) {
  const qty = Math.trunc(Number(p.qty));
  if (!(qty >= 1 && qty <= 10)) throw httpError(400, 'Quantity must be between 1 and 10.');
  const note = cleanText(p.note, 200);
  const pick = (id) => pizzaById.get(id) || (() => { throw httpError(409, STALE); })();

  if (p.kind === 'menu') {
    const pizza = pick(p.pizzaId), size = sizeById(p.sizeId);
    if (!size) throw httpError(409, STALE);
    const unitPrice = money(pizza.price + size.extra);
    return { kind: 'menu', qty, title: `${pizza.name} ${size.label}`, lines: [], names: [pizza.name], unitPrice, lineTotal: money(unitPrice * qty), note };
  }

  if (p.kind === 'drink') {
    const drink = db.drinks.find((d) => d.id === p.drinkId && d.available);
    if (!drink) throw httpError(409, STALE);
    if (drink.joke) throw httpError(409, drink.joke);
    const unitPrice = money(drink.price);
    return { kind: 'drink', qty, title: drink.name, lines: [], names: [], drinks: [drink.name], unitPrice, lineTotal: money(unitPrice * qty), note };
  }

  if (p.kind === 'family') {
    const fam = familyPayload();
    if (!fam) throw httpError(409, 'The family deal is not available right now.');
    if (!Array.isArray(p.pizzaIds) || p.pizzaIds.length !== 3) throw httpError(400, 'The family deal needs 3 pizzas.');
    const [a, b, free] = p.pizzaIds.map(pick);
    const unitPrice = money(a.price + b.price + 2 * fam.normalSize.extra);
    return {
      kind: 'family', qty, title: 'Family deal',
      lines: [`${a.name} ${fam.normalSize.label}`, `${b.name} ${fam.normalSize.label}`, `${free.name} ${fam.freeSize.label} (free)`],
      names: [a.name, b.name, free.name], unitPrice, lineTotal: money(unitPrice * qty), note,
    };
  }

  // "Your choice": base + toppings
  const ids = [...new Set(Array.isArray(p.extras) ? p.extras : [])];
  if (ids.length > 25) throw httpError(400, 'Too many extras on one pizza.');
  const extras = ids.map((id) => {
    const ing = ingById.get(id);
    if (!ing) throw httpError(409, STALE);
    return { name: ing.name, price: money(ing.price) };
  });
  const unitPrice = money(db.settings.basePrice + extras.reduce((s, e) => s + e.price, 0));
  return {
    kind: 'custom', qty, title: 'Your choice',
    lines: [extras.length ? '+ ' + extras.map((e) => e.name).join(', ') : 'no extras'],
    names: ['Your choice'], extras, unitPrice, lineTotal: money(unitPrice * qty), note,
  };
}

function createOrder(table, body) {
  const raw = body.items || body.pizzas;
  if (!Array.isArray(raw) || raw.length === 0) throw httpError(400, 'Your order is empty.');
  if (raw.length > 20) throw httpError(400, 'Too many items in one order (max 20).');

  const now = Date.now();
  const recent = (tableOrderTimes.get(table.id) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (recent.length >= 8) throw httpError(429, 'Too many orders from this table. Please ask the staff.');

  const ingById = new Map(db.ingredients.filter((i) => i.available).map((i) => [i.id, i]));
  const pizzaById = new Map(db.menuPizzas.filter((p) => p.available).map((p) => [p.id, p]));
  const items = raw.map((p) => buildItem(p || {}, ingById, pizzaById));

  const order = {
    id: db.nextOrderId++,
    key: rid(12), // lets the customer follow their own order
    tableId: table.id,
    tableName: table.name,
    items,
    note: cleanText(body.note, 300),
    total: money(items.reduce((s, p) => s + p.lineTotal, 0)),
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
  if ((match = p.match(/^\/api\/orders\/(\d+)$/)) && m === 'GET') {
    const order = db.orders.find((o) => o.id === Number(match[1]));
    if (!order || !safeEqual(order.key, url.searchParams.get('key') || '')) throw httpError(404, 'Order not found');
    return sendJson(res, 200, publicOrder(order));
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
    const extras = {}, pizzas = {};
    let pizzaCount = 0;
    for (const o of todays) for (const it of o.items) {
      for (const n of it.names) { pizzas[n] = (pizzas[n] || 0) + it.qty; pizzaCount += it.qty; }
      for (const e of it.extras || []) extras[e.name] = (extras[e.name] || 0) + it.qty;
    }
    const top = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count }));
    return sendJson(res, 200, {
      ordersToday: todays.length,
      pizzasToday: pizzaCount,
      revenueToday: money(todays.reduce((s, o) => s + o.total, 0)),
      topPizzas: top(pizzas),
      topExtras: top(extras),
    });
  }
  if (p === '/api/admin/orders' && m === 'DELETE') {
    const deleted = db.orders.length;
    db.orders = [];
    db.nextOrderId = 1;
    tableOrderTimes.clear();
    for (const set of orderClients.values()) for (const c of set) c.end();
    orderClients.clear();
    for (const c of kitchenClients) sseSend(c, 'orders-reset', {});
    saveDb();
    return sendJson(res, 200, { deleted });
  }

  // menu
  if (p === '/api/admin/menu' && m === 'GET') {
    return sendJson(res, 200, { settings: db.settings, ingredients: db.ingredients, pizzas: db.menuPizzas, sizes: db.sizes, family: db.family, drinks: db.drinks });
  }
  if (p === '/api/admin/family' && m === 'PUT') {
    const b = await readBody(req);
    if (b.enabled !== undefined) db.family.enabled = !!b.enabled;
    for (const k of ['normalSizeId', 'freeSizeId']) {
      if (b[k] === undefined) continue;
      if (!sizeById(b[k])) throw httpError(400, 'Unknown size');
      db.family[k] = b[k];
    }
    saveDb();
    return sendJson(res, 200, db.family);
  }
  // menu pizzas & sizes: same create / update / delete shape
  for (const [route, list, validate] of [['pizzas', 'menuPizzas', validatePizza], ['sizes', 'sizes', validateSize], ['drinks', 'drinks', validateDrink]]) {
    if (p === `/api/admin/${route}` && m === 'POST') {
      const item = validate({ id: rid(6), available: true }, await readBody(req));
      db[list].push(item);
      saveDb();
      return sendJson(res, 201, item);
    }
    const mm = p.match(new RegExp(`^/api/admin/${route}/([a-f0-9]+)$`));
    if (!mm) continue;
    const idx = db[list].findIndex((x) => x.id === mm[1]);
    if (idx < 0) throw httpError(404, 'Not found');
    if (m === 'PUT') {
      db[list][idx] = validate(db[list][idx], await readBody(req));
      saveDb();
      return sendJson(res, 200, db[list][idx]);
    }
    if (m === 'DELETE') {
      if (list === 'sizes') {
        if (db.sizes.length === 1) throw httpError(400, 'You need at least one size.');
        if ([db.family.normalSizeId, db.family.freeSizeId].includes(mm[1])) throw httpError(400, 'This size is used by the family deal. Change the family deal first.');
      }
      db[list].splice(idx, 1);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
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

function validatePizza(target, b) {
  const out = { ...target };
  if (b.name !== undefined || !out.name) {
    out.name = cleanText(b.name, 40);
    if (!out.name) throw httpError(400, 'Name is required');
  }
  if (b.description !== undefined || out.description === undefined) out.description = cleanText(b.description, 160);
  if (b.price !== undefined || out.price === undefined) {
    const v = Number(b.price);
    if (!(v >= 0 && v <= 1000)) throw httpError(400, 'Invalid price');
    out.price = money(v);
  }
  if (b.image !== undefined || out.image === undefined) {
    const img = cleanText(b.image, 300);
    if (img && !/^(\/|https?:\/\/)/.test(img)) throw httpError(400, 'Photo must be a path like /img/margherita.png or a web address');
    out.image = img || (target.image === undefined ? photoPath(out.name) : '');
  }
  if (b.available !== undefined) out.available = !!b.available;
  return out;
}
function validateDrink(target, b) {
  const out = validatePizza({ ...target, description: '' }, { ...b, description: undefined });
  delete out.description;
  if (!target.image && !b.image) out.image = photoPath(out.name).replace('/img/', '/img/drinks/');
  if (b.category !== undefined || !out.category) out.category = cleanText(b.category, 30) || 'Drinks';
  if (b.joke !== undefined || out.joke === undefined) out.joke = cleanText(b.joke, 160);
  return out;
}
function validateSize(target, b) {
  const out = { id: target.id, label: target.label, extra: target.extra };
  if (b.label !== undefined || !out.label) {
    out.label = cleanText(b.label, 16);
    if (!out.label) throw httpError(400, 'Size label is required');
  }
  if (b.extra !== undefined || out.extra === undefined) {
    const v = Number(b.extra ?? 0);
    if (!(v >= 0 && v <= 1000)) throw httpError(400, 'Invalid size price');
    out.extra = money(v);
  }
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
