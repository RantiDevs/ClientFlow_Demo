// API tests against an in-memory Postgres (PGlite). No database server needed.
const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { PGlite } = require("@electric-sql/pglite");

process.env.JWT_SECRET = "test-secret";

// Swap the real database module for PGlite before the app loads it.
const db = new PGlite();
const query = async (text, params) => {
  const res = await db.query(text, params);
  return { rows: res.rows, rowCount: res.rows.length || res.affectedRows };
};
const dbPath = require.resolve(path.join(__dirname, "../db"));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { query } };

const migrate = require("../scripts/migrate");
const app = require("../app");
const { generateToken } = require("../middleware/auth");

let server, base;
const users = {};

async function call(method, url, user, body) {
  const headers = { "Content-Type": "application/json" };
  if (user) headers.Authorization = `Bearer ${generateToken(users[user])}`;
  const res = await fetch(base + url, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

const balance = async (user) =>
  Number((await query("SELECT wallet_balance FROM users WHERE id = $1", [users[user].id])).rows[0].wallet_balance);

test.before(async () => {
  console.log = () => {};
  await migrate();
  for (const role of ["admin", "investor", "tenant"]) {
    const res = await query(
      `INSERT INTO users (name, email, password_hash, role, wallet_balance, email_verified)
       VALUES ($1, $2, 'x', $1, 1000, true) RETURNING *`,
      [role, `${role}@example.test`]
    );
    users[role] = res.rows[0];
  }
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server.close();
  await db.close();
});

test("requests without a token are rejected", async () => {
  assert.strictEqual((await call("GET", "/api/transactions")).status, 401);
});

test("admin routes refuse other roles", async () => {
  assert.strictEqual((await call("GET", "/api/admin/users", "tenant")).status, 403);
  assert.strictEqual((await call("GET", "/api/admin/users", "admin")).status, 200);
});

test("a user cannot credit their own wallet", async () => {
  const res = await call("POST", "/api/transactions", "investor", { description: "free money", amount: 5000, type: "income" });
  assert.strictEqual(res.status, 403);
  assert.strictEqual(await balance("investor"), 1000);
});

test("transfers reject bad amounts", async () => {
  for (const amount of [-50, 0, "abc", "Infinity"]) {
    const res = await call("POST", "/api/transactions/transfer", "investor", { amount, recipient_name: "Ada" });
    assert.strictEqual(res.status, 400, `amount ${amount}`);
  }
  assert.strictEqual(await balance("investor"), 1000);
});

test("simultaneous transfers cannot overdraw a wallet", async () => {
  const send = () => call("POST", "/api/transactions/transfer", "investor", { amount: 700, recipient_name: "Ada" });
  const statuses = (await Promise.all([send(), send()])).map((r) => r.status).sort();
  assert.deepStrictEqual(statuses, [201, 400]);
  assert.strictEqual(await balance("investor"), 300);
});

test("reset codes lock after repeated wrong guesses", async () => {
  const guess = () => call("POST", "/api/auth/verify-reset-code", null, { email: "tenant@example.test", code: "000000" });
  for (let i = 0; i < 7; i++) assert.strictEqual((await guess()).status, 400);
  assert.strictEqual((await guess()).status, 429);
});
