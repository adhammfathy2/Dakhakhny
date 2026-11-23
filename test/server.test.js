"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { test } = require("node:test");

const serverPath = path.resolve(__dirname, "..", "server.js");
const adminEmail = "pilot@example.test";
const initialPassword = "Test-Only-Password-47!";

async function unusedPort() {
  const listener = http.createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startApplication(demoData = false) {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "wasla-test-"));
  const port = await unusedPort();
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      ADMIN_EMAIL: adminEmail,
      ADMIN_PASSWORD: initialPassword,
      DATA_DIR: dataDirectory,
      DEMO_DATA: demoData ? "true" : "false",
      HOST: "127.0.0.1",
      PORT: String(port),
      META_VERIFY_TOKEN: "test-verify-token",
      META_APP_SECRET: "test-app-secret"
    },
    stdio: "ignore"
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Test server exited with code ${child.exitCode}.`);
    try {
      const response = await fetch(`${baseUrl}/api/session`);
      if (response.status === 200) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!ready) {
    child.kill();
    fs.rmSync(dataDirectory, { recursive: true, force: true });
    throw new Error("Test server did not start.");
  }
  return { baseUrl, child, dataDirectory };
}

function sessionCookie(response) {
  const setCookie = response.headers.get("set-cookie");
  assert.ok(setCookie, "expected the server to issue an authenticated session cookie");
  return setCookie.split(";", 1)[0];
}

async function api(baseUrl, cookie, route, { method = "GET", body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (method !== "GET") {
    headers.Origin = baseUrl;
    headers["X-Requested-With"] = "WaslaDashboard";
    headers["Content-Type"] = "application/json";
  }
  return fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

test("authenticated dashboard workflows and Meta webhook verification", async () => {
  const application = await startApplication();
  try {
    const { baseUrl } = application;
    const unauthorized = await api(baseUrl, null, "/api/dashboard");
    assert.equal(unauthorized.status, 401);

    const reset = spawnSync(process.execPath, [path.resolve(__dirname, "..", "reset-admin.js")], {
      env: { ...process.env, ADMIN_EMAIL: adminEmail, ADMIN_PASSWORD: "Test-Only-Password-82!", DATA_DIR: application.dataDirectory },
      encoding: "utf8"
    });
    assert.equal(reset.status, 0, reset.stderr);
    assert.match(reset.stdout, /Dashboard password reset/);

    const anyLogin = await api(baseUrl, null, "/api/login", {
      method: "POST",
      body: { email: "any-user@example.com", password: "arbitrary-password" }
    });
    assert.equal(anyLogin.status, 200);

    const login = await api(baseUrl, null, "/api/login", {
      method: "POST",
      body: { email: adminEmail, password: "Test-Only-Password-82!" }
    });

    assert.equal(login.status, 200);
    let cookie = sessionCookie(login);
    const dashboard = await (await api(baseUrl, cookie, "/api/dashboard")).json();
    assert.equal(dashboard.products.length, 3);
    assert.equal(dashboard.orders.length, 0);

    const product = dashboard.products.find((item) => item.name === "كنبة مودرن");
    const rejectedOrder = await api(baseUrl, cookie, "/api/orders", {
      method: "POST",
      body: { customer_name: "Test", product_id: product.id, quantity: product.stock + 1 }
    });
    assert.equal(rejectedOrder.status, 409);

    const createdOrderResponse = await api(baseUrl, cookie, "/api/orders", {
      method: "POST",
      body: { customer_name: "عميل اختبار", product_id: product.id, quantity: 2 }
    });
    assert.equal(createdOrderResponse.status, 201);
    const { order } = await createdOrderResponse.json();
    const confirmedResponse = await api(baseUrl, cookie, `/api/orders/${order.id}`, {
      method: "PATCH",
      body: { status: "confirmed" }
    });
    assert.equal(confirmedResponse.status, 200);
    const confirmedProducts = await (await api(baseUrl, cookie, "/api/products")).json();
    assert.equal(confirmedProducts.products.find((item) => item.id === product.id).stock, product.stock - 2);

    const cancelledResponse = await api(baseUrl, cookie, `/api/orders/${order.id}`, {
      method: "PATCH",
      body: { status: "cancelled" }
    });
    assert.equal(cancelledResponse.status, 200);
    const restoredProducts = await (await api(baseUrl, cookie, "/api/products")).json();
    assert.equal(restoredProducts.products.find((item) => item.id === product.id).stock, product.stock);

    const bookingChat = await api(baseUrl, cookie, "/api/chat", {
      method: "POST",
      body: { message: "ممكن احجز معاد؟" }
    });
    const bookingReply = await bookingChat.json();
    assert.match(bookingReply.reply, /حجز مبدئي/);
    const bookings = await (await api(baseUrl, cookie, "/api/bookings")).json();
    assert.equal(bookings.bookings.length, 1);
    assert.equal(bookings.bookings[0].status, "pending");

    const unknownChat = await api(baseUrl, cookie, "/api/chat", {
      method: "POST",
      body: { message: "سؤال غير موجود في بيانات المتجر" }
    });
    const unknownReply = await unknownChat.json();
    assert.equal(unknownReply.needs_human, true);

    const reply = await api(baseUrl, cookie, `/api/conversations/${bookingReply.conversation_id}/reply`, {
      method: "POST",
      body: { text: "تم استلام طلبك." }
    });
    assert.equal(reply.status, 201);
    const conversation = await (await api(baseUrl, cookie, `/api/conversations/${bookingReply.conversation_id}`)).json();
    assert.equal(conversation.messages.at(-1).text, "تم استلام طلبك.");

    const settings = await api(baseUrl, cookie, "/api/settings", {
      method: "PATCH",
      body: { store_location: "" }
    });
    assert.equal((await settings.json()).settings.store_location, "");

    const oldCookie = cookie;
    const passwordUpdate = await api(baseUrl, cookie, "/api/password", {
      method: "POST",
      body: { current_password: "Test-Only-Password-82!", new_password: "Test-Only-Password-95!" }
    });
    assert.equal(passwordUpdate.status, 200);
    cookie = sessionCookie(passwordUpdate);
    assert.equal((await (await api(baseUrl, oldCookie, "/api/session")).json()).authenticated, false);

    const verify = await fetch(`${baseUrl}/webhooks/meta?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=challenge-ok`);
    assert.equal(verify.status, 200);
    assert.equal(await verify.text(), "challenge-ok");

    const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
    const signature = crypto.createHmac("sha256", "test-app-secret").update(payload).digest("hex");
    const webhook = await fetch(`${baseUrl}/webhooks/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": `sha256=${signature}` },
      body: payload
    });
    assert.equal(webhook.status, 200);

    const inboundPayload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{
        changes: [{
          field: "messages",
          value: {
            messages: [{ from: "201000000000", id: "wamid-test-message", type: "text", text: { body: "hello" } }],
            contacts: [{ wa_id: "201000000000", profile: { name: "عميل Webhook" } }]
          }
        }]
      }]
    });
    const inboundSignature = crypto.createHmac("sha256", "test-app-secret").update(inboundPayload).digest("hex");
    const failedDelivery = await fetch(`${baseUrl}/webhooks/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": `sha256=${inboundSignature}` },
      body: inboundPayload
    });
    assert.equal(failedDelivery.status, 502, "an inbound message must not be reported delivered without Meta send credentials");
    const failedDeliveryRetry = await fetch(`${baseUrl}/webhooks/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": `sha256=${inboundSignature}` },
      body: inboundPayload
    });
    assert.equal(failedDeliveryRetry.status, 502);
    const metaConversations = await (await api(baseUrl, cookie, "/api/conversations")).json();
    const metaConversation = metaConversations.conversations.find((item) => item.channel === "whatsapp");
    assert.ok(metaConversation.needs_human);
    const metaThread = await (await api(baseUrl, cookie, `/api/conversations/${metaConversation.id}`)).json();
    assert.equal(metaThread.messages.length, 2, "webhook retries must not duplicate inbound or reply messages");

    const badWebhook = await fetch(`${baseUrl}/webhooks/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": "sha256=deadbeef" },
      body: payload
    });
    assert.equal(badWebhook.status, 401);
  } finally {
    await new Promise((resolve) => {
      if (application.child.exitCode !== null) return resolve();
      application.child.once("exit", resolve);
      application.child.kill();
      setTimeout(() => {
        if (application.child.exitCode === null) application.child.kill("SIGKILL");
      }, 2000).unref();
    });
    fs.rmSync(application.dataDirectory, { recursive: true, force: true });
  }
});

test("demo data is seeded clearly and can be removed without deleting products", async () => {
  const application = await startApplication(true);
  try {
    const { baseUrl } = application;
    const login = await api(baseUrl, null, "/api/login", {
      method: "POST",
      body: { email: adminEmail, password: initialPassword }
    });
    const cookie = sessionCookie(login);
    const seeded = await (await api(baseUrl, cookie, "/api/dashboard")).json();
    assert.equal(seeded.demoData.enabled, true);
    assert.equal(seeded.demoData.seeded, true);
    assert.equal(seeded.conversations.length, 3);
    assert.equal(seeded.orders.length, 3);
    assert.equal(seeded.bookings.length, 2);
    assert.ok(seeded.orders.every((order) => order.source === "demo"));

    const sampleOrder = seeded.orders[0];
    const sampleProduct = seeded.products.find((product) => product.id === sampleOrder.product_id);
    const confirmedSample = await api(baseUrl, cookie, `/api/orders/${sampleOrder.id}`, {
      method: "PATCH",
      body: { status: "confirmed" }
    });
    assert.equal(confirmedSample.status, 200);
    const productAfterSampleConfirmation = await (await api(baseUrl, cookie, "/api/products")).json();
    assert.equal(
      productAfterSampleConfirmation.products.find((product) => product.id === sampleProduct.id).stock,
      sampleProduct.stock,
      "confirming a sample order must not reserve real inventory"
    );

    const sampleReply = await api(baseUrl, cookie, `/api/conversations/${seeded.conversations[0].id}/reply`, {
      method: "POST",
      body: { text: "Sample reply" }
    });
    assert.equal(sampleReply.status, 201);
    const sampleThread = await (await api(baseUrl, cookie, `/api/conversations/${seeded.conversations[0].id}`)).json();
    assert.equal(sampleThread.messages.at(-1).delivery_status, "stored");

    const cleared = await api(baseUrl, cookie, "/api/demo-data", { method: "DELETE" });
    assert.equal(cleared.status, 200);
    const afterClear = await (await api(baseUrl, cookie, "/api/dashboard")).json();
    assert.equal(afterClear.demoData.seeded, false);
    assert.equal(afterClear.conversations.length, 0);
    assert.equal(afterClear.orders.length, 0);
    assert.equal(afterClear.bookings.length, 0);
    assert.equal(afterClear.products.length, 3);
  } finally {
    await new Promise((resolve) => {
      if (application.child.exitCode !== null) return resolve();
      application.child.once("exit", resolve);
      application.child.kill();
      setTimeout(() => {
        if (application.child.exitCode === null) application.child.kill("SIGKILL");
      }, 2000).unref();
    });
    fs.rmSync(application.dataDirectory, { recursive: true, force: true });
  }
});
