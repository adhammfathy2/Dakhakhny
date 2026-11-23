"use strict";

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const root = __dirname;
const envFile = path.join(root, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const port = Number(process.env.PORT || 3000);
const dataDirectory = path.resolve(root, process.env.DATA_DIR || "data");
const databasePath = path.join(dataDirectory, "wasla.sqlite");
const host = process.env.HOST || "127.0.0.1";
const demoDataEnabled = process.env.DEMO_DATA === "true"
  || (process.env.NODE_ENV !== "production" && process.env.DEMO_DATA !== "false");
const sessionDurationMs = 12 * 60 * 60 * 1000;
const maxJsonBytes = 1024 * 1024;
const validOrderStatuses = new Set(["pending", "confirmed", "cancelled", "completed"]);
const validBookingStatuses = new Set(["pending", "confirmed", "cancelled", "completed"]);
const loginAttempts = new Map();
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid TCP port.");
if (!emailPattern.test(process.env.ADMIN_EMAIL || "")) {
  throw new Error("Set a valid ADMIN_EMAIL in .env before starting the server.");
}
if ((process.env.ADMIN_PASSWORD || "").length < 12) {
  throw new Error("Set ADMIN_PASSWORD to a unique password with at least 12 characters.");
}

fs.mkdirSync(dataDirectory, { recursive: true });
const database = new DatabaseSync(databasePath);
database.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
database.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    price INTEGER NOT NULL CHECK (price >= 0),
    stock INTEGER NOT NULL CHECK (stock >= 0),
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    platform_user_id TEXT NOT NULL,
    customer_name TEXT NOT NULL DEFAULT 'عميل جديد',
    last_message TEXT NOT NULL DEFAULT '',
    last_message_at TEXT NOT NULL,
    unread INTEGER NOT NULL DEFAULT 0,
    needs_human INTEGER NOT NULL DEFAULT 0,
    UNIQUE(channel, platform_user_id)
  );
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    platform_message_id TEXT UNIQUE,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    text TEXT NOT NULL,
    delivery_status TEXT NOT NULL DEFAULT 'stored',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    customer_name TEXT NOT NULL,
    phone TEXT NOT NULL DEFAULT '',
    product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
    product_name TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price INTEGER NOT NULL CHECK (unit_price >= 0),
    status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'cancelled', 'completed')),
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bookings (
    id TEXT PRIMARY KEY,
    customer_name TEXT NOT NULL,
    phone TEXT NOT NULL DEFAULT '',
    starts_at TEXT,
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'cancelled', 'completed')),
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_bookings_starts_at ON bookings(starts_at);
  CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
`);

const nowIso = () => new Date().toISOString();
const id = () => crypto.randomUUID();
const adminEmail = process.env.ADMIN_EMAIL.toLowerCase();
const existingAdmin = database.prepare("SELECT id FROM users WHERE email = ?").get(adminEmail);
if (!existingAdmin) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(process.env.ADMIN_PASSWORD, salt, 64).toString("hex");
  database.prepare("INSERT INTO users (id, email, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(id(), adminEmail, salt, hash, nowIso());
  console.log(`Created the dashboard account for ${adminEmail}.`);
}

const productCount = database.prepare("SELECT COUNT(*) AS count FROM products").get().count;
if (productCount === 0) {
  const insertProduct = database.prepare(`
    INSERT INTO products (id, name, description, price, stock, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const seededAt = nowIso();
  database.exec("BEGIN");
  try {
    insertProduct.run(id(), "كنبة مودرن", "كنبة مودرن بألوان متعددة", 18500, 4, seededAt, seededAt);
    insertProduct.run(id(), "غرفة نوم كاملة", "غرفة نوم كاملة", 32000, 2, seededAt, seededAt);
    insertProduct.run(id(), "سفرة ٦ كراسي", "سفرة مع ٦ كراسي", 14500, 6, seededAt, seededAt);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

const defaultSettings = {
  store_name: "الدخاخني للأثاث",
  store_location: "الإسكندرية",
  assistant_instructions: "خليك ودود ومختصر، واتكلم بالعامية المصرية. لا تخمّن الأسعار أو المخزون أو مواعيد التوصيل."
};
const saveSetting = database.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)");
for (const [key, value] of Object.entries(defaultSettings)) saveSetting.run(key, value);

function seedDemoData() {
  const marker = database.prepare("SELECT value FROM settings WHERE key = 'demo_data_state'").get();
  if (!demoDataEnabled || marker) return;

  const products = database.prepare("SELECT * FROM products ORDER BY name").all();
  const sofa = products.find((product) => product.name.includes("كنبة")) || products[0];
  const dining = products.find((product) => product.name.includes("سفرة")) || products[0];
  const bedroom = products.find((product) => product.name.includes("غرفة")) || products[0];
  const timestamp = nowIso();
  const conversations = [
    { id: id(), person: "demo-instagram-1", name: "تجريبي · سارة", last: "الكنبة دي متاحة بألوان تانية؟", mins: 5, needsHuman: 0 },
    { id: id(), person: "demo-whatsapp-1", name: "تجريبي · محمود", last: "ممكن أحجز معاد للمعرض؟", mins: 12, needsHuman: 0 },
    { id: id(), person: "demo-instagram-2", name: "تجريبي · نورهان", last: "تمام، هستنى تأكيد الطلب.", mins: 25, needsHuman: 1 }
  ];
  const insertConversation = database.prepare(`
    INSERT INTO conversations (id, channel, platform_user_id, customer_name, last_message, last_message_at, unread, needs_human)
    VALUES (?, 'demo', ?, ?, ?, ?, 1, ?)
  `);
  const insertMessage = database.prepare(`
    INSERT INTO messages (id, conversation_id, direction, text, delivery_status, created_at)
    VALUES (?, ?, ?, ?, 'stored', ?)
  `);
  const insertOrder = database.prepare(`
    INSERT INTO orders (id, customer_name, phone, product_id, product_name, quantity, unit_price, status, source, created_at, updated_at)
    VALUES (?, ?, '', ?, ?, 1, ?, 'pending', 'demo', ?, ?)
  `);
  const insertBooking = database.prepare(`
    INSERT INTO bookings (id, customer_name, phone, starts_at, notes, status, source, created_at, updated_at)
    VALUES (?, ?, '', ?, ?, 'pending', 'demo', ?, ?)
  `);

  database.exec("BEGIN");
  try {
    for (const conversation of conversations) {
      const lastAt = new Date(Date.now() - conversation.mins * 60_000).toISOString();
      const inboundAt = new Date(Date.parse(lastAt) - 30_000).toISOString();
      insertConversation.run(conversation.id, conversation.person, conversation.name, conversation.last, lastAt, conversation.needsHuman);
      insertMessage.run(id(), conversation.id, "in", conversation.last, inboundAt);
      insertMessage.run(id(), conversation.id, "out", "رسالة تجريبية — راجع الطلب قبل تأكيده.", lastAt);
    }
    for (const [customer, product, mins] of [
      ["تجريبي · أحمد", sofa, 10],
      ["تجريبي · منى", dining, 35],
      ["تجريبي · يوسف", bedroom, 55]
    ]) {
      const createdAt = new Date(Date.now() - mins * 60_000).toISOString();
      insertOrder.run(id(), customer, product.id, product.name, product.price, createdAt, createdAt);
    }
    const todayBooking = new Date(Date.now() + 60 * 60_000).toISOString();
    const tomorrowBooking = new Date(Date.now() + 25 * 60 * 60_000).toISOString();
    insertBooking.run(id(), "تجريبي · علي", todayBooking, "زيارة معرض تجريبية — غير مؤكدة", timestamp, timestamp);
    insertBooking.run(id(), "تجريبي · ليلى", tomorrowBooking, "استشارة تجريبية — غير مؤكدة", timestamp, timestamp);
    database.prepare("INSERT INTO settings (key, value) VALUES ('demo_data_state', 'seeded')").run();
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
seedDemoData();

function jsonResponse(response, status, value, headers = {}) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(body);
}

function parseCookies(header = "") {
  return Object.fromEntries(header.split(";").map((part) => {
    const index = part.indexOf("=");
    if (index < 0) return ["", ""];
    return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(([key]) => key));
}

async function readBody(request, limit = maxJsonBytes) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) {
      const error = new Error("Request body is too large.");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(request) {
  const raw = await readBody(request);
  try {
    return raw.length ? JSON.parse(raw.toString("utf8")) : {};
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.status = 400;
    throw error;
  }
}

function requireString(value, field, maxLength = 500) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    const error = new Error(`${field} is required and must be at most ${maxLength} characters.`);
    error.status = 400;
    throw error;
  }
  return value.trim();
}

function requireInteger(value, field, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    const error = new Error(`${field} must be an integer between ${minimum} and ${maximum}.`);
    error.status = 400;
    throw error;
  }
  return value;
}

function requestError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function requireSameOrigin(request) {
  const origin = request.headers.origin;
  const host = request.headers.host;
  if (!origin || !host) throw requestError(403, "Request origin could not be verified.");
  let originHost;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw requestError(403, "Request origin could not be verified.");
  }
  if (originHost !== host || request.headers["x-requested-with"] !== "WaslaDashboard") {
    throw requestError(403, "Request origin could not be verified.");
  }
}

function getSession(request) {
  const token = parseCookies(request.headers.cookie).wasla_session;
  if (!token || token.length > 200) return null;
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const session = database.prepare(`
    SELECT users.id, users.email, sessions.token_hash
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `).get(tokenHash, Date.now());
  return session || null;
}

function requireSession(request) {
  const session = getSession(request);
  if (!session) throw requestError(401, "Please sign in again.");
  return session;
}

function sessionCookie(value, maxAge) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `wasla_session=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function maybeSeedLoginLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.expiresAt <= now) {
    loginAttempts.set(ip, { count: 0, expiresAt: now + 15 * 60 * 1000 });
    return loginAttempts.get(ip);
  }
  return entry;
}

function publicProduct(product) {
  return { ...product, active: Boolean(product.active) };
}

function listProducts(activeOnly = false) {
  const query = activeOnly
    ? "SELECT * FROM products WHERE active = 1 ORDER BY name"
    : "SELECT * FROM products ORDER BY active DESC, name";
  return database.prepare(query).all().map(publicProduct);
}

function settingsObject() {
  return Object.fromEntries(database.prepare("SELECT key, value FROM settings").all().map(({ key, value }) => [key, value]));
}

function dashboardData() {
  const today = new Date();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).toISOString();
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).toISOString();
  const orders = database.prepare("SELECT * FROM orders ORDER BY created_at DESC LIMIT 10").all();
  const bookings = database.prepare("SELECT * FROM bookings ORDER BY COALESCE(starts_at, created_at) DESC LIMIT 10").all();
  const conversations = database.prepare(`
    SELECT id, channel, customer_name, last_message, last_message_at, unread, needs_human
    FROM conversations ORDER BY last_message_at DESC LIMIT 10
  `).all();
  const counts = {
    conversations: database.prepare("SELECT COUNT(*) AS count FROM conversations").get().count,
    pending_orders: database.prepare("SELECT COUNT(*) AS count FROM orders WHERE status = 'pending'").get().count,
    today_bookings: database.prepare("SELECT COUNT(*) AS count FROM bookings WHERE starts_at >= ? AND starts_at < ? AND status != 'cancelled'").get(start, end).count
  };
  return {
    counts,
    conversations,
    orders,
    bookings,
    products: listProducts(),
    settings: settingsObject(),
    integrations: { openai: Boolean(process.env.OPENAI_API_KEY) },
    demoData: {
      enabled: demoDataEnabled,
      seeded: database.prepare("SELECT value FROM settings WHERE key = 'demo_data_state'").get()?.value === "seeded"
    }
  };
}

function createConversation(channel, platformUserId, customerName = "عميل جديد") {
  const conversationId = id();
  const timestamp = nowIso();
  database.prepare(`
    INSERT INTO conversations (id, channel, platform_user_id, customer_name, last_message_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(channel, platform_user_id) DO NOTHING
  `).run(conversationId, channel, platformUserId, customerName, timestamp);
  return database.prepare("SELECT * FROM conversations WHERE channel = ? AND platform_user_id = ?").get(channel, platformUserId);
}

function storeMessage(conversationId, direction, text, platformMessageId = null, deliveryStatus = "stored") {
  const timestamp = nowIso();
  const messageId = id();
  const result = database.prepare(`
    INSERT OR IGNORE INTO messages (id, conversation_id, platform_message_id, direction, text, delivery_status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(messageId, conversationId, platformMessageId, direction, text, deliveryStatus, timestamp);
  if (result.changes) {
    database.prepare(`
      UPDATE conversations
      SET last_message = ?, last_message_at = ?, unread = unread + ?
      WHERE id = ?
    `).run(text, timestamp, direction === "in" ? 1 : 0, conversationId);
  }
  return { inserted: result.changes > 0, id: result.changes ? messageId : null };
}

function normalizeText(text) {
  return text.toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[ًٌٍَُِّْـ]/g, "")
    .trim();
}

function productMatch(message, products) {
  const normalized = normalizeText(message);
  return products.find((product) => {
    const name = normalizeText(product.name);
    if (name.includes("كنبه")) return /كنبه|كنب|صوفا|sofa|kanaba|kanape/.test(normalized);
    if (name.includes("غرفه نوم")) return /غرفه نوم|bedroom/.test(normalized);
    if (name.includes("سفره")) return /سفره|sofra|dining/.test(normalized);
    return normalized.includes(name);
  });
}

function fallbackReply(text, products) {
  const message = normalizeText(text);
  if (message.startsWith("[رسالة غير نصية")) {
    return "وصلتنا رسالتك أو المرفق، وفريق المتجر هيراجعه ويرد عليك.";
  }
  if (/سلام|اهلا|هاي|hello|hi/.test(message)) {
    return "أهلاً بيك 😊 قولي بتدور على إيه؟ أقدر أساعدك في الأسعار أو الطلبات أو حجز زيارة للمعرض.";
  }
  if (/احجز|حجز|موعد|ميعاد|معاد|ma3ad|m3ad|appointment/.test(message)) {
    return "أكيد، أقدر أسجل طلب حجز مبدئي. ابعتلنا الاسم واليوم والوقت المناسب، وفريقنا هيأكدلك المعاد.";
  }
  if (/توصيل|شحن|delivery|shipping/.test(message)) {
    return "ابعتلنا منطقتك والمنتج اللي مهتم بيه، وفريقنا هيأكدلك تكلفة وموعد التوصيل.";
  }
  if (/سعر|اسعار|بكام|كام|منتج|كنب|كنبه|صوفا|sofa|kanaba|price|bkam/.test(message)) {
    if (!products.length) return "مفيش منتجات متاحة للعرض دلوقتي. هحوّلك لفريق المتجر يساعدك.";
    return `المنتجات المتاحة:\n${products.map((product) => `${product.name}: ${product.price.toLocaleString("ar-EG")} ج.م — متاح ${product.stock}`).join("\n")}\nتحب تسأل عن منتج معين؟`;
  }
  if (/طلب|اطلب|اشتري|شراء|order|3ayez|3ayza/.test(message)) {
    const product = productMatch(text, products);
    if (product) return `تمام، ${product.name} سعره ${product.price.toLocaleString("ar-EG")} ج.م والمتاح ${product.stock}. ابعت اسمك ورقم تليفونك عشان نسجل طلب مبدئي، وفريقنا هيأكد التفاصيل.`;
    return "أكيد، ابعت اسم المنتج اللي مهتم بيه والكمية، وأنا أساعدك تسجل طلب مبدئي.";
  }
  return "محتاج أتأكد من المعلومة دي. هحوّل رسالتك لفريق المتجر عشان يرد عليك 😊";
}

async function generateReply(text, products, settings) {
  if (normalizeText(text).startsWith("[رسالة غير نصية")) {
    return {
      text: "وصلتنا رسالتك أو المرفق، وفريق المتجر هيراجعه ويرد عليك.",
      needsHuman: true,
      fallback: true
    };
  }
  if (!process.env.OPENAI_API_KEY) {
    const reply = fallbackReply(text, products);
    return { text: reply, needsHuman: reply.startsWith("محتاج أتأكد"), fallback: true };
  }
  const prompt = [
    `اسم النشاط: ${settings.store_name || "المتجر"}.`,
    `الموقع: ${settings.store_location || "غير محدد"}.`,
    `تعليمات المتجر: ${settings.assistant_instructions || ""}`,
    "تحدث بالعامية المصرية وباختصار. استخدم قائمة المنتجات التالية كمصدر الحقيقة الوحيد للأسعار والمخزون.",
    "لا تؤكد طلباً أو موعداً؛ اطلب بيانات العميل واشرح أن الفريق سيؤكدها. عند عدم اليقين اطلب مساعدة الموظف.",
    JSON.stringify(products.map(({ name, description, price, stock }) => ({ name, description, price, stock })))
  ].join("\n");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || "gpt-4o-mini",
        messages: [{ role: "system", content: prompt }, { role: "user", content: text }],
        temperature: 0.3,
        max_tokens: 300
      }),
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`OpenAI returned HTTP ${response.status}.`);
    const result = await response.json();
    const answer = result.choices?.[0]?.message?.content;
    if (typeof answer !== "string" || !answer.trim()) throw new Error("OpenAI returned an empty assistant response.");
    return { text: answer.trim().slice(0, 2000), needsHuman: false, fallback: false };
  } finally {
    clearTimeout(timeout);
  }
}

function createOrder(customerName, phone, product, quantity, source) {
  const timestamp = nowIso();
  const orderId = id();
  database.prepare(`
    INSERT INTO orders (id, customer_name, phone, product_id, product_name, quantity, unit_price, status, source, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
  `).run(orderId, customerName, phone, product.id, product.name, quantity, product.price, source, timestamp, timestamp);
  return database.prepare("SELECT * FROM orders WHERE id = ?").get(orderId);
}

async function processChat(conversation, userText, platformMessageId = null, metaDelivery = false) {
  storeMessage(conversation.id, "in", userText, platformMessageId);
  const products = listProducts(true);
  const settings = settingsObject();
  let reply;
  try {
    reply = await generateReply(userText, products, settings);
  } catch (error) {
    console.error("Assistant generation failed:", error.message);
    reply = {
      text: "مش قادر أتأكد من المعلومة حالياً. سجلت رسالتك وفريق المتجر هيراجعها ويرد عليك.",
      needsHuman: true,
      fallback: true
    };
  }
  const normalized = normalizeText(userText);
  if (/احجز|حجز|موعد|ميعاد|معاد|ma3ad|m3ad|appointment/.test(normalized)) {
    const source = `conversation:${conversation.id}`;
    const recentBooking = database.prepare(`
      SELECT id FROM bookings WHERE source = ? AND status = 'pending' AND created_at >= ? LIMIT 1
    `).get(source, new Date(Date.now() - 5 * 60_000).toISOString());
    if (!recentBooking) {
      const timestamp = nowIso();
      database.prepare(`
        INSERT INTO bookings (id, customer_name, starts_at, notes, status, source, created_at, updated_at)
        VALUES (?, ?, NULL, ?, 'pending', ?, ?, ?)
      `).run(id(), conversation.customer_name, userText, source, timestamp, timestamp);
    }
    reply.text = "سجلت طلب حجز مبدئي للمعرض. ابعت اسمك واليوم والوقت المناسب، وفريقنا هيتواصل معاك لتأكيده.";
    reply.needsHuman = false;
  }
  if (/طلب|اطلب|اشتري|شراء|order|3ayez|3ayza/.test(normalized)) {
    const product = productMatch(userText, products);
    if (product) {
      const previousOrders = database.prepare(`
        SELECT COUNT(*) AS count FROM orders
        WHERE source = ? AND product_id = ? AND created_at >= ?
      `).get(`conversation:${conversation.id}`, product.id, new Date(Date.now() - 60_000).toISOString());
      if (previousOrders.count === 0 && product.stock > 0) {
        createOrder(conversation.customer_name, "", product, 1, `conversation:${conversation.id}`);
      }
    }
  }
  const outbound = storeMessage(conversation.id, "out", reply.text, null, metaDelivery ? "queued" : "stored");
  if (reply.needsHuman) {
    database.prepare("UPDATE conversations SET needs_human = 1 WHERE id = ?").run(conversation.id);
  }
  return { ...reply, outboundMessageId: outbound.id };
}

function safeEqualHex(left, right) {
  if (!/^[\da-f]+$/i.test(left) || !/^[\da-f]+$/i.test(right)) return false;
  const leftBuffer = Buffer.from(left, "hex");
  const rightBuffer = Buffer.from(right, "hex");
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function checkMetaSignature(raw, signature) {
  if (!process.env.META_APP_SECRET) throw requestError(503, "Meta webhook is not configured.");
  if (typeof signature !== "string" || !signature.startsWith("sha256=")) {
    throw requestError(401, "Meta webhook signature is missing.");
  }
  const expected = crypto.createHmac("sha256", process.env.META_APP_SECRET).update(raw).digest("hex");
  if (!safeEqualHex(signature.slice(7), expected)) throw requestError(401, "Meta webhook signature is invalid.");
}

async function sendMetaMessage(channel, recipient, text) {
  const graphVersion = process.env.META_GRAPH_VERSION;
  if (!/^v\d+\.\d+$/.test(graphVersion || "")) throw new Error("Set META_GRAPH_VERSION to a currently supported Meta Graph API version.");
  let endpoint;
  let body;
  let accessToken;
  if (channel === "whatsapp") {
    if (!process.env.WHATSAPP_PHONE_NUMBER_ID) throw new Error("WHATSAPP_PHONE_NUMBER_ID is not configured.");
    accessToken = process.env.WHATSAPP_ACCESS_TOKEN || process.env.META_ACCESS_TOKEN;
    if (!accessToken) throw new Error("Set WHATSAPP_ACCESS_TOKEN or META_ACCESS_TOKEN.");
    endpoint = `https://graph.facebook.com/${graphVersion}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
    body = { messaging_product: "whatsapp", recipient_type: "individual", to: recipient, type: "text", text: { body: text } };
  } else {
    if (!process.env.INSTAGRAM_ACCOUNT_ID) throw new Error("INSTAGRAM_ACCOUNT_ID is not configured.");
    accessToken = process.env.INSTAGRAM_ACCESS_TOKEN || process.env.META_ACCESS_TOKEN;
    if (!accessToken) throw new Error("Set INSTAGRAM_ACCESS_TOKEN or META_ACCESS_TOKEN.");
    endpoint = `https://graph.facebook.com/${graphVersion}/${process.env.INSTAGRAM_ACCOUNT_ID}/messages`;
    body = { recipient: { id: recipient }, message: { text } };
  }
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw new Error(`Meta Graph API returned HTTP ${response.status}.`);
  return response.json();
}

function extractMetaMessages(payload) {
  const messages = [];
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      if (change.field !== "messages" || !change.value) continue;
      for (const message of change.value.messages || []) {
        if (!message.from || !message.id) continue;
        const contact = (change.value.contacts || []).find((item) => item.wa_id === message.from);
        messages.push({
          channel: "whatsapp",
          sender: message.from,
          name: contact?.profile?.name || "عميل WhatsApp",
          text: message.type === "text" && message.text?.body
            ? message.text.body
            : `[رسالة غير نصية من WhatsApp: ${message.type || "مرفق"}]`,
          messageId: message.id
        });
      }
    }
    for (const event of entry.messaging || []) {
      if (event.message?.is_echo || !event.sender?.id || !event.message?.mid) continue;
      if (!event.message.text && !event.message.attachments?.length) continue;
      messages.push({
        channel: "instagram",
        sender: event.sender.id,
        name: "عميل Instagram",
        text: event.message.text || "[رسالة غير نصية من Instagram: مرفق]",
        messageId: event.message.mid
      });
    }
  }
  return messages;
}

async function handleMetaWebhook(request, response) {
  const raw = await readBody(request, 2 * 1024 * 1024);
  checkMetaSignature(raw, request.headers["x-hub-signature-256"]);
  let payload;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    throw requestError(400, "Webhook body must be valid JSON.");
  }
  const inbound = extractMetaMessages(payload);
  const errors = [];
  for (const event of inbound) {
    const conversation = createConversation(event.channel, event.sender, event.name);
    if (database.prepare("SELECT 1 FROM messages WHERE platform_message_id = ?").get(event.messageId)) {
      const queued = database.prepare(`
        SELECT id, text FROM messages
        WHERE conversation_id = ? AND direction = 'out' AND delivery_status IN ('queued', 'failed')
        ORDER BY created_at DESC LIMIT 1
      `).get(conversation.id);
      if (queued) {
        try {
          await sendMetaMessage(event.channel, event.sender, queued.text);
          database.prepare("UPDATE messages SET delivery_status = 'sent' WHERE id = ?").run(queued.id);
        } catch (error) {
          console.error(`Meta retry failed for ${event.channel}:`, error.message);
          errors.push(error);
        }
      }
      continue;
    }
    try {
      const reply = await processChat(conversation, event.text, event.messageId, true);
      await sendMetaMessage(event.channel, event.sender, reply.text);
      if (reply.outboundMessageId) database.prepare("UPDATE messages SET delivery_status = 'sent' WHERE id = ?").run(reply.outboundMessageId);
    } catch (error) {
      database.prepare(`
        UPDATE messages SET delivery_status = 'failed'
        WHERE id = (SELECT id FROM messages WHERE conversation_id = ? AND direction = 'out' ORDER BY created_at DESC LIMIT 1)
      `).run(conversation.id);
      database.prepare("UPDATE conversations SET needs_human = 1 WHERE id = ?").run(conversation.id);
      console.error(`Meta message handling failed for ${event.channel}:`, error.message);
      errors.push(error);
    }
  }
  if (errors.length) throw requestError(502, "A message could not be delivered. Check server logs and Meta credentials.");
  jsonResponse(response, 200, { received: inbound.length });
}

function productInput(body, existing = null) {
  const name = requireString(body.name, "name", 120);
  const description = body.description === undefined ? (existing?.description || "") : String(body.description).trim().slice(0, 1000);
  const price = requireInteger(body.price, "price", 0, 100_000_000);
  const stock = requireInteger(body.stock, "stock", 0, 1_000_000);
  return { name, description, price, stock };
}

function routeId(pathname, prefix) {
  const match = pathname.match(new RegExp(`^${prefix}/([0-9a-f-]{36})$`, "i"));
  return match?.[1] || null;
}

async function routeApi(request, response, url) {
  const { pathname } = url;
  if (pathname === "/api/session" && request.method === "GET") {
    const session = getSession(request);
    return jsonResponse(response, 200, { authenticated: Boolean(session), email: session?.email || null });
  }
  if (pathname === "/api/login" && request.method === "POST") {
    requireSameOrigin(request);
    const ip = request.socket.remoteAddress || "unknown";
    const attempts = maybeSeedLoginLimit(ip);
    if (attempts.count >= 10) throw requestError(429, "Too many login attempts. Try again in 15 minutes.");
    const body = await readJson(request);
    const email = requireString(body.email, "email", 254).toLowerCase();
    const password = requireString(body.password, "password", 256);
    const user = database.prepare("SELECT * FROM users WHERE email = ?").get(email);
    const dummySalt = "e77c4a1014682e88c2e9b8374d9dc3cc";
    const salt = user?.password_salt || dummySalt;
    const expected = user?.password_hash || crypto.scryptSync("invalid-login", dummySalt, 64).toString("hex");
    const actual = crypto.scryptSync(password, salt, 64).toString("hex");
    const valid = safeEqualHex(actual, expected) && Boolean(user);
    if (!valid) {
      attempts.count += 1;
      throw requestError(401, "Email or password is incorrect.");
    }
    loginAttempts.delete(ip);
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const expiry = Date.now() + sessionDurationMs;
    database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
    database.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(tokenHash, user.id, expiry);
    return jsonResponse(response, 200, { authenticated: true, email: user.email }, {
      "Set-Cookie": sessionCookie(token, sessionDurationMs / 1000)
    });
  }
  if (pathname === "/api/logout" && request.method === "POST") {
    requireSameOrigin(request);
    const session = getSession(request);
    if (session) database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(session.token_hash);
    return jsonResponse(response, 200, { authenticated: false }, { "Set-Cookie": sessionCookie("", 0) });
  }

  requireSession(request);
  if (request.method !== "GET") requireSameOrigin(request);

  if (pathname === "/api/password" && request.method === "POST") {
    const session = getSession(request);
    const body = await readJson(request);
    const currentPassword = requireString(body.current_password, "current_password", 256);
    const newPassword = requireString(body.new_password, "new_password", 256);
    if (newPassword.length < 12) throw requestError(400, "New password must be at least 12 characters.");
    const user = database.prepare("SELECT password_salt, password_hash FROM users WHERE id = ?").get(session.id);
    const currentHash = crypto.scryptSync(currentPassword, user.password_salt, 64).toString("hex");
    if (!safeEqualHex(currentHash, user.password_hash)) throw requestError(401, "Current password is incorrect.");
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = crypto.scryptSync(newPassword, salt, 64).toString("hex");
    database.prepare("UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?").run(salt, hash, session.id);
    database.prepare("DELETE FROM sessions WHERE user_id = ?").run(session.id);
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const expiry = Date.now() + sessionDurationMs;
    database.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(tokenHash, session.id, expiry);
    return jsonResponse(response, 200, { changed: true }, {
      "Set-Cookie": sessionCookie(token, sessionDurationMs / 1000)
    });
  }

  if (pathname === "/api/dashboard" && request.method === "GET") {
    return jsonResponse(response, 200, dashboardData());
  }
  if (pathname === "/api/products" && request.method === "GET") {
    return jsonResponse(response, 200, { products: listProducts() });
  }
  if (pathname === "/api/products" && request.method === "POST") {
    const body = await readJson(request);
    const product = productInput(body);
    const timestamp = nowIso();
    const productId = id();
    database.prepare(`
      INSERT INTO products (id, name, description, price, stock, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(productId, product.name, product.description, product.price, product.stock, timestamp, timestamp);
    return jsonResponse(response, 201, { product: publicProduct(database.prepare("SELECT * FROM products WHERE id = ?").get(productId)) });
  }
  const productId = routeId(pathname, "/api/products");
  if (productId && request.method === "PATCH") {
    const existing = database.prepare("SELECT * FROM products WHERE id = ?").get(productId);
    if (!existing) throw requestError(404, "Product not found.");
    const body = await readJson(request);
    const product = productInput({ ...existing, ...body });
    database.prepare(`
      UPDATE products SET name = ?, description = ?, price = ?, stock = ?, updated_at = ?
      WHERE id = ?
    `).run(product.name, product.description, product.price, product.stock, nowIso(), productId);
    return jsonResponse(response, 200, { product: publicProduct(database.prepare("SELECT * FROM products WHERE id = ?").get(productId)) });
  }
  if (productId && request.method === "DELETE") {
    const result = database.prepare("UPDATE products SET active = 0, updated_at = ? WHERE id = ? AND active = 1").run(nowIso(), productId);
    if (!result.changes) throw requestError(404, "Active product not found.");
    return jsonResponse(response, 200, { deleted: true });
  }

  if (pathname === "/api/orders" && request.method === "GET") {
    const orders = database.prepare("SELECT * FROM orders ORDER BY created_at DESC LIMIT 200").all();
    return jsonResponse(response, 200, { orders });
  }
  if (pathname === "/api/orders" && request.method === "POST") {
    const body = await readJson(request);
    const customerName = requireString(body.customer_name, "customer_name", 120);
    const phone = body.phone === undefined ? "" : String(body.phone).trim().slice(0, 40);
    const product = database.prepare("SELECT * FROM products WHERE id = ? AND active = 1").get(body.product_id);
    if (!product) throw requestError(400, "Select an active product.");
    const quantity = requireInteger(body.quantity, "quantity", 1, 1000);
    if (quantity > product.stock) throw requestError(409, "Requested quantity exceeds available stock.");
    const order = createOrder(customerName, phone, product, quantity, "dashboard");
    return jsonResponse(response, 201, { order });
  }
  const orderId = routeId(pathname, "/api/orders");
  if (orderId && request.method === "PATCH") {
    const body = await readJson(request);
    if (!validOrderStatuses.has(body.status)) throw requestError(400, "Invalid order status.");
    database.exec("BEGIN IMMEDIATE");
    try {
      const order = database.prepare("SELECT * FROM orders WHERE id = ?").get(orderId);
      if (!order) throw requestError(404, "Order not found.");
      const wasReserved = order.status === "confirmed" || order.status === "completed";
      const willBeReserved = body.status === "confirmed" || body.status === "completed";
      if (order.source !== "demo" && !wasReserved && willBeReserved && order.product_id) {
        const result = database.prepare("UPDATE products SET stock = stock - ?, updated_at = ? WHERE id = ? AND stock >= ?")
          .run(order.quantity, nowIso(), order.product_id, order.quantity);
        if (!result.changes) throw requestError(409, "Not enough stock to confirm this order.");
      } else if (order.source !== "demo" && wasReserved && !willBeReserved && order.product_id) {
        database.prepare("UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ?")
          .run(order.quantity, nowIso(), order.product_id);
      }
      database.prepare("UPDATE orders SET status = ?, updated_at = ? WHERE id = ?").run(body.status, nowIso(), orderId);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return jsonResponse(response, 200, { order: database.prepare("SELECT * FROM orders WHERE id = ?").get(orderId) });
  }

  if (pathname === "/api/bookings" && request.method === "GET") {
    return jsonResponse(response, 200, { bookings: database.prepare("SELECT * FROM bookings ORDER BY COALESCE(starts_at, created_at) DESC LIMIT 200").all() });
  }
  if (pathname === "/api/bookings" && request.method === "POST") {
    const body = await readJson(request);
    const customerName = requireString(body.customer_name, "customer_name", 120);
    const phone = body.phone === undefined ? "" : String(body.phone).trim().slice(0, 40);
    const startsAt = body.starts_at ? requireString(body.starts_at, "starts_at", 40) : null;
    if (startsAt && Number.isNaN(Date.parse(startsAt))) throw requestError(400, "starts_at must be a valid date.");
    const notes = body.notes === undefined ? "" : String(body.notes).trim().slice(0, 1000);
    const timestamp = nowIso();
    const bookingId = id();
    database.prepare(`
      INSERT INTO bookings (id, customer_name, phone, starts_at, notes, status, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 'dashboard', ?, ?)
    `).run(bookingId, customerName, phone, startsAt, notes, timestamp, timestamp);
    return jsonResponse(response, 201, { booking: database.prepare("SELECT * FROM bookings WHERE id = ?").get(bookingId) });
  }
  const bookingId = routeId(pathname, "/api/bookings");
  if (bookingId && request.method === "PATCH") {
    const body = await readJson(request);
    if (!validBookingStatuses.has(body.status)) throw requestError(400, "Invalid booking status.");
    const result = database.prepare("UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?").run(body.status, nowIso(), bookingId);
    if (!result.changes) throw requestError(404, "Booking not found.");
    return jsonResponse(response, 200, { booking: database.prepare("SELECT * FROM bookings WHERE id = ?").get(bookingId) });
  }

  if (pathname === "/api/settings" && request.method === "GET") {
    return jsonResponse(response, 200, {
      settings: settingsObject(),
      demoData: {
        enabled: demoDataEnabled,
        seeded: database.prepare("SELECT value FROM settings WHERE key = 'demo_data_state'").get()?.value === "seeded"
      },
      integrations: {
        openai: Boolean(process.env.OPENAI_API_KEY),
        whatsapp: Boolean(
          /^v\d+\.\d+$/.test(process.env.META_GRAPH_VERSION || "")
          && (process.env.WHATSAPP_ACCESS_TOKEN || process.env.META_ACCESS_TOKEN)
          && process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.META_APP_SECRET && process.env.META_VERIFY_TOKEN
        ),
        instagram: Boolean(
          /^v\d+\.\d+$/.test(process.env.META_GRAPH_VERSION || "")
          && (process.env.INSTAGRAM_ACCESS_TOKEN || process.env.META_ACCESS_TOKEN)
          && process.env.INSTAGRAM_ACCOUNT_ID && process.env.META_APP_SECRET && process.env.META_VERIFY_TOKEN
        )
      }
    });
  }
  if (pathname === "/api/settings" && request.method === "PATCH") {
    const body = await readJson(request);
    const allowed = ["store_name", "store_location", "assistant_instructions"];
    for (const key of allowed) {
      if (body[key] !== undefined) {
        const maximum = key === "assistant_instructions" ? 2000 : 120;
        let value;
        if (key === "store_name") {
          value = requireString(body[key], key, maximum);
        } else if (typeof body[key] === "string" && body[key].trim().length <= maximum) {
          value = body[key].trim();
        } else {
          throw requestError(400, `${key} must be a string of at most ${maximum} characters.`);
        }
        database.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(key, value);
      }
    }
    return jsonResponse(response, 200, { settings: settingsObject() });
  }
  if (pathname === "/api/demo-data" && request.method === "DELETE") {
    if (!demoDataEnabled) throw requestError(403, "Demo data mode is disabled.");
    const marker = database.prepare("SELECT value FROM settings WHERE key = 'demo_data_state'").get();
    if (marker?.value !== "seeded") throw requestError(409, "There is no sample data to clear.");
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare("DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE channel = 'demo')").run();
      database.prepare("DELETE FROM conversations WHERE channel = 'demo'").run();
      database.prepare("DELETE FROM orders WHERE source = 'demo'").run();
      database.prepare("DELETE FROM bookings WHERE source = 'demo'").run();
      database.prepare("UPDATE settings SET value = 'cleared' WHERE key = 'demo_data_state'").run();
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return jsonResponse(response, 200, { cleared: true });
  }

  if (pathname === "/api/conversations" && request.method === "GET") {
    const conversations = database.prepare(`
      SELECT id, channel, customer_name, last_message, last_message_at, unread, needs_human
      FROM conversations ORDER BY last_message_at DESC LIMIT 200
    `).all();
    return jsonResponse(response, 200, { conversations });
  }
  const conversationMatch = pathname.match(/^\/api\/conversations\/([0-9a-f-]{36})$/i);
  const replyMatch = pathname.match(/^\/api\/conversations\/([0-9a-f-]{36})\/reply$/i);
  if (replyMatch && request.method === "POST") {
    const conversation = database.prepare("SELECT * FROM conversations WHERE id = ?").get(replyMatch[1]);
    if (!conversation) throw requestError(404, "Conversation not found.");
    const body = await readJson(request);
    const text = requireString(body.text, "text", 2000);
    const sendsThroughMeta = conversation.channel === "whatsapp" || conversation.channel === "instagram";
    const stored = storeMessage(conversation.id, "out", text, null, sendsThroughMeta ? "queued" : "stored");
    if (conversation.channel === "whatsapp" || conversation.channel === "instagram") {
      try {
        await sendMetaMessage(conversation.channel, conversation.platform_user_id, text);
        if (stored.id) database.prepare("UPDATE messages SET delivery_status = 'sent' WHERE id = ?").run(stored.id);
      } catch (error) {
        if (stored.id) database.prepare("UPDATE messages SET delivery_status = 'failed' WHERE id = ?").run(stored.id);
        database.prepare("UPDATE conversations SET needs_human = 1 WHERE id = ?").run(conversation.id);
        console.error(`Manual Meta reply failed for ${conversation.channel}:`, error.message);
        throw requestError(502, "Message was saved but could not be sent. Check the Meta connection and try again.");
      }
    }
    database.prepare("UPDATE conversations SET needs_human = 0 WHERE id = ?").run(conversation.id);
    return jsonResponse(response, 201, { sent: true });
  }
  if (conversationMatch && request.method === "GET") {
    const conversation = database.prepare("SELECT * FROM conversations WHERE id = ?").get(conversationMatch[1]);
    if (!conversation) throw requestError(404, "Conversation not found.");
    const messages = database.prepare("SELECT id, direction, text, delivery_status, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at").all(conversation.id);
    database.prepare("UPDATE conversations SET unread = 0 WHERE id = ?").run(conversation.id);
    return jsonResponse(response, 200, { conversation, messages });
  }
  if (pathname === "/api/chat" && request.method === "POST") {
    const body = await readJson(request);
    const text = requireString(body.message, "message", 2000);
    let conversation;
    if (body.conversation_id) {
      conversation = database.prepare("SELECT * FROM conversations WHERE id = ? AND channel = 'web'").get(body.conversation_id);
      if (!conversation) throw requestError(404, "Conversation not found.");
    } else {
      conversation = createConversation("web", `web-${id()}`, "عميل من لوحة التحكم");
    }
    const reply = await processChat(conversation, text);
    const messages = database.prepare("SELECT id, direction, text, delivery_status, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at").all(conversation.id);
    return jsonResponse(response, 200, { conversation_id: conversation.id, reply: reply.text, fallback: reply.fallback, needs_human: reply.needsHuman, messages });
  }

  throw requestError(404, "API endpoint not found.");
}

function securityHeaders() {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
  };
}

const server = http.createServer(async (request, response) => {
  for (const [key, value] of Object.entries(securityHeaders())) response.setHeader(key, value);
  try {
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    if (url.pathname === "/webhooks/meta" && request.method === "GET") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      const challenge = url.searchParams.get("hub.challenge");
      if (mode !== "subscribe" || !process.env.META_VERIFY_TOKEN || token !== process.env.META_VERIFY_TOKEN || !challenge) {
        throw requestError(403, "Webhook verification failed.");
      }
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return response.end(challenge);
    }
    if (url.pathname === "/webhooks/meta" && request.method === "POST") return await handleMetaWebhook(request, response);
    if (url.pathname.startsWith("/api/")) return await routeApi(request, response, url);
    if (url.pathname === "/" && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      return response.end(fs.readFileSync(path.join(root, "index.html")));
    }
    if (url.pathname === "/favicon.ico") {
      response.writeHead(204);
      return response.end();
    }
    throw requestError(404, "Page not found.");
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) console.error("Request failed:", error);
    if (status === 500) return jsonResponse(response, status, { error: "Internal server error." });
    return jsonResponse(response, status, { error: error.message });
  }
});

server.listen(port, host, () => {
  console.log(`Wasla dashboard listening on http://localhost:${port}`);
  console.log(`SQLite database: ${databasePath}`);
});

function shutdown() {
  server.close(() => {
    database.close();
    process.exit(0);
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
