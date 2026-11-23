"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const root = __dirname;
const envFile = path.join(root, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const email = (process.env.ADMIN_EMAIL || "").toLowerCase();
const password = process.env.ADMIN_PASSWORD || "";
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
if (!emailPattern.test(email)) throw new Error("Set a valid ADMIN_EMAIL in .env.");
if (password.length < 12) throw new Error("Set ADMIN_PASSWORD to a unique password with at least 12 characters.");

const dataDirectory = path.resolve(root, process.env.DATA_DIR || "data");
const databasePath = path.join(dataDirectory, "wasla.sqlite");
if (!fs.existsSync(databasePath)) {
  throw new Error("The dashboard database was not found. Start the application once before resetting its password.");
}

const database = new DatabaseSync(databasePath);
try {
  const user = database.prepare("SELECT id FROM users WHERE email = ?").get(email);
  if (!user) {
    throw new Error("No dashboard account matches ADMIN_EMAIL. The database and .env email must match.");
  }

  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  database.exec("BEGIN");
  try {
    database.prepare("UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?")
      .run(salt, hash, user.id);
    database.prepare("DELETE FROM sessions WHERE user_id = ?").run(user.id);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  console.log("Dashboard password reset. Existing sessions have been signed out.");
} finally {
  database.close();
}
