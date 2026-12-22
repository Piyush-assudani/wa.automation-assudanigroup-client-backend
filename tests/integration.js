/**
 * End-to-end checks of the SaaS rules against a real (local, throwaway) Postgres.
 *   TEST_DATABASE_URL=postgres://test@127.0.0.1:5439/connect_test npm run test:integration
 */
const { meta } = require("./support");
const fs = require("fs");
const path = require("path");
const bcrypt = require("bcryptjs");
const xlsx = require("xlsx");
const { io: connect } = (() => { try { return require("socket.io-client"); } catch { return require("../../frontend/node_modules/socket.io-client"); } })();

process.env.PORT = "5999";
process.env.ENABLE_SCHEDULER = "false";
const API = "http://localhost:5999";
const db = require("../db");

let passed = 0;
const failures = [];
const check = (name, ok, detail) => {
  if (ok) passed++;
  else {
    failures.push(name);
    console.log(`  ✗ ${name}`, detail === undefined ? "" : JSON.stringify(detail).slice(0, 400));
  }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await wait(100); }
  return false;
};
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const num = async (sql, params) => Number(Object.values(await one(sql, params))[0]);

const call = async (token, method, url, body, headers = {}) => {
  const form = body instanceof FormData;
  const res = await fetch(API + url, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body && !form ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: form ? body : body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
};
const login = async (username, password) => (await call(null, "POST", "/api/auth/login", { username, password }));

(async () => {
  // ---- a database that looks like production before this release, with data in it
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await db.query(fs.readFileSync(path.join(__dirname, "base_schema.sql"), "utf8"));
  const hash = await bcrypt.hash("password-1", 4);
  const addUser = async (name, role, wallet, parent = null) =>
    (await one("INSERT INTO users (username,password,role,wallet_balance,parent_client_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", [name, hash, role, wallet, parent])).id;
  const U = {
    master: await addUser("piyushassudani", "master_admin", 0),
    a: await addUser("client-a", "client", 100),
    b: await addUser("client-b", "client", 100),
  };
  U.staff = await addUser("a-staff", "staff", 0, U.a);
  U.viewer = await addUser("a-viewer", "teacher", 0, U.a);
  const addContact = async (phone, name, user) =>
    (await one("INSERT INTO contacts (phone_number,name,user_id) VALUES ($1,$2,$3) RETURNING id", [phone, name, user])).id;
  const C = { a1: await addContact("919000000001", "Asha", U.a), a2: await addContact("919000000002", "Amit", U.a), b1: await addContact("919000000003", "Bina", U.b) };
  const L = {};
  for (const [k, user, members] of [["a", U.a, [C.a1, C.a2]], ["b", U.b, [C.b1, C.a1]]]) {
    L[k] = (await one("INSERT INTO contact_lists (name,user_id) VALUES ($1,$2) RETURNING id", [`List ${k}`, user])).id;
    for (const m of members) await db.query("INSERT INTO contact_list_members VALUES ($1,$2)", [L[k], m]);
  }
  const oldCampaign = (await one("INSERT INTO campaigns (name,template_name,contact_list_id,user_id,total_sent) VALUES ('Old','promo',$1,$2,1) RETURNING id", [L.b, U.b])).id;
  await db.query("INSERT INTO messages (campaign_id,contact_id,direction,message_body,meta_message_id,status) VALUES ($1,$2,'outbound','[Template: promo]','old.1','delivered')", [oldCampaign, C.a1]);
  const tables = ["users", "contacts", "contact_lists", "contact_list_members", "campaigns", "messages", "wallet_transactions"];
  const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await num(`SELECT COUNT(*) FROM ${t}`)])));
  const before = await snapshot();

  require("../server");
  check("server starts", await until(async () => (await fetch(API).catch(() => null))?.ok, 15000));
  check("migration keeps every row", JSON.stringify(before) === JSON.stringify(await snapshot()));
  await require("../db/migrate_rbac_and_indexes").runRbacAndIndexMigration();
  check("migration can run twice", JSON.stringify(before) === JSON.stringify(await snapshot()));

  // ---- accounts
  const T = {};
  for (const [k, n] of [["master", "piyushassudani"], ["a", "client-a"], ["b", "client-b"], ["staff", "a-staff"], ["viewer", "a-viewer"]]) {
    const r = await login(n, "password-1");
    T[k] = r.data.token;
    check(`login ${n}`, r.status === 200 && !!r.data.token, r);
  }
  let r = await call(T.a, "PUT", "/api/auth/profile", { currentUsername: "client-a", currentPassword: "password-1", newUsername: "PiyushAssudani", newPassword: "password-1" });
  check("client cannot take the master's username", r.status === 400, r);

  // ---- tenant isolation
  const contactIds = async (t, h) => (await call(t, "GET", "/api/contacts", null, h)).data;
  r = await contactIds(T.a);
  const listOf = (x) => (Array.isArray(x) ? x : x.contacts || []);
  check("A sees own contacts only", listOf(r).length === 2, r);
  r = await contactIds(T.a, { "x-client-id": U.b });
  check("A cannot switch to B with a header", !listOf(r).some((c) => c.id === C.b1), r);
  check("master can view B", listOf(await contactIds(T.master, { "x-client-id": U.b })).some((c) => c.id === C.b1));
  check("staff sees parent's contacts", listOf(await contactIds(T.staff)).length === 2);
  for (const [m, u] of [["GET", `/api/contacts/${C.b1}`], ["PUT", `/api/contacts/${C.b1}`], ["DELETE", `/api/contacts/${C.b1}`], ["GET", `/api/messages/${C.b1}`], ["GET", `/api/contact_lists/${L.b}/contacts`], ["DELETE", `/api/contact_lists/${L.b}`], ["GET", `/api/campaigns/${oldCampaign}`], ["DELETE", `/api/campaigns/${oldCampaign}`], ["POST", `/api/campaigns/${oldCampaign}/resume`]]) {
    r = await call(T.a, m, u, m === "PUT" ? { name: "x", phone_number: "919000000003" } : null);
    check(`A blocked: ${m} ${u.replace(/[0-9a-f-]{36}/, ":id")}`, [403, 404].includes(r.status), r);
  }
  r = await call(T.a, "GET", `/api/messages/${C.a1}`);
  check("A does not see B's campaign message to a shared contact", r.data.messages?.length === 0, r);
  r = await call(T.b, "GET", `/api/messages/${C.a1}`);
  check("B sees own campaign message", r.data.messages?.length === 1, r);
  r = await call(T.a, "GET", "/api/billing/summary", null, { "x-client-id": U.b });
  check("A cannot read B's billing", r.status === 200 && !JSON.stringify(r.data).includes("client-b"), r);
  r = await call(T.viewer, "POST", "/api/contacts", { name: "x", phone_number: "9000000099" });
  check("viewer login is read-only", r.status === 403, r);
  r = await call(T.staff, "POST", "/api/users/team", { username: "x-team", password: "password-1" });
  check("staff cannot create team logins", r.status === 403, r);
  for (const u of ["/api/users", "/api/backup/export", "/api/billing/admin/clients"]) {
    r = await call(T.a, "GET", u);
    check(`client blocked from ${u}`, r.status >= 400 && r.status < 500, r);
  }

  // ---- sockets
  const got = { a: [], b: [], none: [] };
  const socks = ["a", "b"].map((k) => { const s = connect(API, { auth: { token: T[k] }, transports: ["websocket"] }); s.onAny((e, p) => got[k].push([e, p])); return s; });
  let refused = false;
  const anon = connect(API, { transports: ["websocket"], reconnection: false });
  anon.on("connect_error", () => (refused = true));
  await until(() => socks.every((s) => s.connected) && refused, 4000);
  check("sockets connect with a token", socks.every((s) => s.connected));
  check("socket without a token is refused", refused);

  // ---- webhook routing
  const hook = (from, id, text, phoneId = "company-phone") => call(null, "POST", "/webhook", { object: "whatsapp_business_account", entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneId, display_phone_number: "91999" }, contacts: [{ wa_id: from, profile: { name: "Profile Name" } }], messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }] } }] }] });
  const status = (id, s, errors) => call(null, "POST", "/webhook", { object: "whatsapp_business_account", entry: [{ changes: [{ value: { metadata: { phone_number_id: "company-phone" }, statuses: [{ id, status: s, timestamp: "1", recipient_id: "x", ...(errors ? { errors } : {}) }] } }] }] });
  const saved = (id) => until(async () => (await num("SELECT COUNT(*) FROM messages WHERE meta_message_id=$1", [id])) > 0, 4000);

  await hook("919000000001", "in.1", "hello");
  await hook("919000000001", "in.1", "hello");
  check("inbound message is saved", await saved("in.1"));
  await wait(400);
  check("repeated webhook saves once", (await num("SELECT COUNT(*) FROM messages WHERE meta_message_id='in.1'")) === 1);
  check("reply goes to the client who messaged last", (await one("SELECT user_id FROM messages WHERE meta_message_id='in.1'"))?.user_id === U.b);
  check("saved contact name is kept", (await one("SELECT name FROM contacts WHERE id=$1", [C.a1])).name === "Asha");
  check("live event reaches B only", got.b.some(([e]) => e === "new_message") && !got.a.some(([e]) => e === "new_message"), got);
  await hook("919000000777", "in.2", "new person");
  check("a brand-new person's message is saved", await saved("in.2"));
  r = await call(T.master, "GET", "/api/contacts");
  check("master sees the new person", JSON.stringify(r.data).includes("919000000777"));

  // ---- chat, wallet and refunds
  const wallet = (id) => num("SELECT wallet_balance FROM users WHERE id=$1", [id]);
  await hook("919000000002", "in.3", "hi A"); await saved("in.3");
  r = await call(T.a, "POST", `/api/messages/${C.a2}`, { message: "namaste" });
  check("reply inside the 24h window", r.status === 201, r);
  r = await call(T.a, "POST", `/api/messages/${C.a1}`, { message: "x" });
  check("reply outside the window is blocked", r.status === 403, r);
  let w = await wallet(U.a);
  meta.failFor.set("919000000002", { message: "boom", code: 100 });
  r = await call(T.a, "POST", `/api/messages/${C.a2}/template`, { template_name: "promo" });
  check("failed send says why and refunds", r.status === 422 && r.data.details === "boom" && (await wallet(U.a)) === w, { r, now: await wallet(U.a), w });
  meta.failFor.clear();
  r = await call(T.staff, "POST", `/api/messages/${C.a2}/template`, { template_name: "promo" });
  check("staff template is charged to the parent wallet", r.status === 201 && (await wallet(U.a)) < w, r);
  const n0 = meta.sent.length;
  const paid = await wallet(U.a);
  const again = () => call(T.a, "POST", `/api/messages/${C.a2}/template`, { template_name: "promo", client_ref: "lost-1" });
  const repeats = [...(await Promise.all([again(), again()])), await again()];
  check("a repeated send goes out once", repeats.every((x) => x.status === 201 && x.data.id === repeats[0].data.id) && meta.sent.length === n0 + 1, repeats);
  meta.sent.pop();
  await db.query("UPDATE users SET wallet_balance=$2 WHERE id=$1", [U.a, paid]);
  const charged = await wallet(U.a);
  await status(r.data.meta_message_id, "failed", [{ code: 131026, title: "Message undeliverable" }]);
  check("delivery failure is refunded", await until(async () => (await wallet(U.a)) > charged, 4000), { charged, now: await wallet(U.a) });
  await status(r.data.meta_message_id, "failed", [{ code: 131026, title: "Message undeliverable" }]);
  await wait(2000);
  check("refund happens once", (await wallet(U.a)) === w, { w, now: await wallet(U.a) });

  // newest messages, not oldest
  await db.query("INSERT INTO messages (contact_id,user_id,direction,message_body,timestamp,status) SELECT $1,$2,'inbound','old '||g, now()-interval '2 days'+g*interval '1 second','read' FROM generate_series(1,150) g", [C.a2, U.a]);
  r = await call(T.a, "GET", `/api/messages/${C.a2}`);
  check("chat returns the newest messages", r.data.messages.length === 100 && r.data.messages.some((m) => m.message_body === "namaste"), r.data.messages?.length);

  // ---- recharge
  const key = { "Idempotency-Key": "k-1" };
  w = await wallet(U.a);
  const both = await Promise.all([1, 2, 3].map(() => call(T.master, "POST", "/api/billing/recharge", { user_id: U.a, amount: 50 }, key)));
  check("double-clicked recharge applies once", (await wallet(U.a)) === w + 50, { s: both.map((x) => x.status), now: await wallet(U.a), w });
  r = await call(T.master, "POST", "/api/billing/recharge", { user_id: U.staff, amount: 50 });
  check("team login wallet cannot be recharged", r.status === 400 && (await wallet(U.staff)) === 0, r);
  r = await call(T.master, "PUT", `/api/users/${U.staff}`, { status: "inactive" });
  check("old 'inactive' value suspends", r.data.user?.status === "suspended", r);
  await call(T.master, "PUT", `/api/users/${U.staff}`, { status: "active" });
  await db.query("UPDATE users SET raw_password='old1' WHERE id=$1", [U.b]);
  r = await call(T.master, "PUT", `/api/users/${U.b}`, { password: "old1" });
  check("unchanged short password is accepted", r.status === 200, r);
  check("client cannot recharge", (await call(T.a, "POST", "/api/billing/recharge", { user_id: U.a, amount: 50 })).status === 403);

  // ---- editing an account
  w = await wallet(U.a);
  r = await call(T.master, "PUT", `/api/users/${U.a}`, { username: "client-a", role: "client", wallet_balance: 10, previous_wallet_balance: 10 });
  check("saving a stale form does not change the wallet", r.status === 200 && (await wallet(U.a)) === w, r);
  r = await call(T.master, "PUT", `/api/users/${U.b}`, { status: "suspended" });
  check("suspend works", r.status === 200, r);
  r = await call(T.b, "GET", "/api/contacts");
  check("suspended account is signed out at once", r.status === 401, r);
  r = await call(T.master, "PUT", `/api/users/${U.b}`, { role: "client" });
  check("editing does not silently reactivate", (await one("SELECT status FROM users WHERE id=$1", [U.b])).status === "suspended");
  await call(T.master, "PUT", `/api/users/${U.b}`, { status: "active" });
  r = await call(T.b, "GET", "/api/contacts");
  check("reactivated account works again", r.status === 200, r);
  r = await call(T.master, "DELETE", `/api/users/${U.b}`);
  check("account with data cannot be deleted", r.status === 409, r);
  r = await call(T.master, "PATCH", `/api/users/${U.a}/billing-visibility`, { show_billing: false });
  check("billing visibility toggle", r.status === 200, r);
  await call(T.master, "PATCH", `/api/users/${U.a}/billing-visibility`, { show_billing: true });

  // ---- campaigns
  meta.templates = [{ name: "promo", status: "APPROVED", language: "en_US", category: "MARKETING", components: [{ type: "BODY", text: "Hi" }] }, { name: "pending", status: "PENDING", language: "en_US", category: "MARKETING", components: [{ type: "BODY", text: "Hi" }] }];
  const launch = (t, extra, headers) => call(t, "POST", "/api/campaigns", { name: "Diwali", template_name: "promo", language_code: "en_US", contact_list_ids: [L.a], ...extra }, headers);
  const finished = (id) => until(async () => (await one("SELECT status FROM campaigns WHERE id=$1", [id])).status === "completed", 15000);
  check("bad schedule is rejected", (await launch(T.a, { scheduled_at: "nonsense" })).status === 400);
  check("past schedule is rejected", (await launch(T.a, { scheduled_at: "2020-01-01T00:00:00Z" })).status === 400);
  check("unapproved template is rejected", (await launch(T.a, { template_name: "pending" })).status === 400);
  check("another client's list is rejected", (await launch(T.a, { contact_list_ids: [L.b] })).status === 400);
  let sentBefore = meta.sent.length;
  const twice = await Promise.all([launch(T.a, {}, { "Idempotency-Key": "c-1" }), launch(T.a, {}, { "Idempotency-Key": "c-1" })]);
  const okLaunch = twice.find((x) => x.status === 201);
  check("campaign launches", !!okLaunch, twice);
  if (okLaunch) {
    const id = okLaunch.data.campaign.id;
    check("campaign completes", await finished(id), await one("SELECT * FROM campaigns WHERE id=$1", [id]));
    check("double click sends each person one message", meta.sent.length - sentBefore === 2, meta.sent.length - sentBefore);
    check("campaign total is right", (await num("SELECT total_sent FROM campaigns WHERE id=$1", [id])) === 2);
    r = await call(T.a, "GET", `/api/campaigns/${id}`); check("campaign report opens", r.status === 200, r);
    r = await call(T.a, "GET", `/api/campaigns/${id}/recipients`); check("recipient list opens", r.status === 200, r);
    r = await call(T.a, "GET", `/api/campaigns/${id}/export`); check("export is for administrators only", r.status === 403, r.status);
    r = await call(T.master, "GET", `/api/campaigns/${id}/export`); check("export opens", r.status === 200, r.status);
    const chats = await num("SELECT COUNT(*) FROM messages");
    r = await call(T.a, "DELETE", `/api/campaigns/${id}`);
    check("deleting a campaign keeps the chat history", r.status === 200 && (await num("SELECT COUNT(*) FROM messages")) === chats, r);
  }
  // opted-out people are skipped
  await hook("919000000002", "in.stop", "STOP"); await saved("in.stop");
  await until(async () => (await one("SELECT is_opted_out FROM contacts WHERE id=$1", [C.a2])).is_opted_out, 3000);
  sentBefore = meta.sent.length;
  r = await launch(T.a, {}); if (r.status === 201) await finished(r.data.campaign.id);
  check("STOP is respected", !meta.sent.slice(sentBefore).some((m) => m.to === "919000000002" && m.body.type === "template"), meta.sent.slice(sentBefore));
  await db.query("UPDATE contacts SET is_opted_out=false");
  // retry
  meta.failFor.set("919000000001", { message: "temporary", code: 130429 });
  r = await launch(T.a, {}); const failedId = r.data.campaign?.id;
  await until(async () => (await num("SELECT COUNT(*) FROM messages WHERE campaign_id=$1", [failedId])) >= 1 && (await one("SELECT status FROM campaigns WHERE id=$1", [failedId])).status !== "in_progress", 15000);
  meta.failFor.clear(); sentBefore = meta.sent.length;
  r = await call(T.a, "POST", `/api/campaigns/${failedId}/retry`, {});
  await until(async () => (await one("SELECT status FROM campaigns WHERE id=$1", [failedId])).status === "completed" && meta.sent.length > sentBefore, 8000);
  check("retry sends only the failed person", r.status < 300 && meta.sent.slice(sentBefore).filter((m) => m.to === "919000000001").length === 1, { r, sent: meta.sent.slice(sentBefore).map((m) => m.to) });
  // scheduled
  r = await launch(T.a, { scheduled_at: new Date(Date.now() + 1500).toISOString() });
  check("campaign can be scheduled", r.status === 201 && r.data.campaign.status === "scheduled", r);
  await wait(1700); sentBefore = meta.sent.length;
  const { tick } = require("../services/campaignScheduler");
  await Promise.all([tick(), tick()]);
  await finished(r.data.campaign.id);
  check("scheduled campaign goes out once", meta.sent.length - sentBefore === 2, meta.sent.length - sentBefore);
  // empty wallet
  await db.query("UPDATE users SET wallet_balance=0 WHERE id=$1", [U.b]);
  r = await launch(T.b, { contact_list_ids: [L.b] });
  check("no balance, no campaign", r.status === 402, r);

  // ---- list upload
  const sheet = (rows) => {
    const wb = xlsx.utils.book_new(); xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet(rows), "S");
    const f = new FormData(); f.append("name", "Upload"); f.append("list_name", "Upload");
    f.append("file", new Blob([xlsx.write(wb, { type: "buffer", bookType: "xlsx" })]), "x.xlsx"); return f;
  };
  r = await call(T.a, "POST", "/api/contact_lists", sheet([["S.No", "Contact Name", "Mobile"], [1, "Ravi", "9811111111"], [2, "", "9000000001"], [3, "Sita", "0091 98222 22222"]]));
  check("upload succeeds", r.status < 300, r);
  check("columns are recognised", (await one("SELECT name FROM contacts WHERE phone_number='919811111111'"))?.name === "Ravi");
  check("00 prefix is handled", !!(await one("SELECT 1 FROM contacts WHERE phone_number='919822222222'")), (await db.query("SELECT phone_number,name FROM contacts")).rows);
  check("blank names do not erase saved names", (await one("SELECT name FROM contacts WHERE id=$1", [C.a1])).name === "Asha");
  r = await call(T.a, "POST", "/api/contact_lists", sheet([["Ravi K", "9833333333"], ["Mohan", "9844444444"]]));
  check("a sheet without headers keeps its first row", (await num("SELECT COUNT(*) FROM contacts WHERE phone_number IN ('919833333333','919844444444')")) === 2, r);
  r = await call(T.a, "POST", "/api/contact_lists/manual", { name: "Manual" });
  check("manual list", r.status < 300, r);
  const manualId = r.data.list?.id || r.data.id;
  r = await call(T.a, "POST", `/api/contact_lists/${manualId}/contacts`, { name: "Z", phone_number: "9855555555", contacts: [{ name: "Z", phone_number: "9855555555" }] });
  check("add to list", r.status < 300, r);
  r = await call(T.a, "DELETE", `/api/contact_lists/${L.a}/not-on-whatsapp`); check("clean list", r.status < 300, r);
  r = await call(T.a, "DELETE", `/api/contact_lists/${manualId}`); check("delete list", r.status < 300, r);
  check("deleting a list keeps its contacts", !!(await one("SELECT 1 FROM contacts WHERE phone_number='919855555555'")));

  // ---- shared contact
  const bMessages = await num("SELECT COUNT(*) FROM messages WHERE meta_message_id IN ('old.1','in.1')");
  r = await call(T.a, "DELETE", `/api/contacts/${C.a1}`);
  check("A deleting a shared contact keeps B's data", r.status === 200 && (await num("SELECT COUNT(*) FROM messages WHERE meta_message_id IN ('old.1','in.1')")) === bMessages, r);
  r = await call(T.b, "POST", "/api/contacts", { name: "Amit B", phone_number: "9000000002" });
  check("B can add a number A already has", r.status < 300 && r.data.contact.name === "Amit B", r);

  // ---- channels
  r = await call(T.b, "POST", "/api/users/channels", { channel_name: "B shop", phone_number_id: "b-phone", waba_id: "b-waba", access_token: "b-token" });
  check("connect own number", r.status < 300 && !JSON.stringify(r.data).includes("b-token"), r);
  await hook("919000000888", "in.4", "to B's number", "b-phone"); await saved("in.4");
  check("message to B's own number belongs to B", (await one("SELECT user_id FROM messages WHERE meta_message_id='in.4'"))?.user_id === U.b);
  await db.query("UPDATE users SET wallet_balance=100 WHERE id=$1", [U.b]);
  const newC = (await one("SELECT contact_id FROM messages WHERE meta_message_id='in.4'")).contact_id;
  r = await call(T.b, "POST", `/api/messages/${newC}`, { message: "ok" });
  check("reply leaves from B's own number", r.status === 201 && meta.sent.at(-1).phoneId === "b-phone" && meta.sent.at(-1).token === "Bearer b-token", meta.sent.at(-1));
  r = await call(T.a, "POST", `/api/messages/${C.a2}/template`, { template_name: "promo", channel_id: (await one("SELECT id FROM user_whatsapp_channels")).id });
  check("A cannot send from B's number", r.status === 400, r);
  r = await call(T.b, "GET", "/api/users/channels"); check("channel list hides tokens", r.status === 200 && !JSON.stringify(r.data).includes("b-token"), r);
  // the company number saved by a client with an old token
  await db.query("INSERT INTO user_whatsapp_channels(user_id,channel_name,phone_number_id,access_token,kind) VALUES($1,'same','company-phone','old-token','meta')", [U.b]);
  r = await call(T.b, "POST", `/api/messages/${newC}/template`, { template_name: "promo", channel_id: (await one("SELECT id FROM user_whatsapp_channels WHERE channel_name='same'")).id });
  check("company number never uses an old saved token", r.status === 201 && meta.sent.at(-1).phoneId === "company-phone" && meta.sent.at(-1).token === "Bearer company-token", meta.sent.at(-1));
  await db.query("DELETE FROM user_whatsapp_channels WHERE channel_name='same'");
  const chId = (await one("SELECT id FROM user_whatsapp_channels")).id;
  r = await call(T.b, "DELETE", `/api/users/channels/${chId}`);
  check("removing the only number goes back to company", r.status === 200 && (await one("SELECT whatsapp_mode FROM users WHERE id=$1", [U.b])).whatsapp_mode === "company", r);

  // ---- chat list, campaign replies and chat tools
  {
    const mk = async (name, user) => (await one("INSERT INTO campaigns (name,template_name,user_id,status) VALUES ($1,'promo',$2,'completed') RETURNING id", [name, user])).id;
    const out = (camp, contact, user, at, st = "delivered") => db.query("INSERT INTO messages (campaign_id,contact_id,user_id,direction,message_body,status,timestamp) VALUES ($1,$2,$3,'outbound','[Template: promo]',$4,now()+$5*interval '1 minute')", [camp, contact, user, st, at]);
    const inn = (contact, user, at, text) => one("INSERT INTO messages (contact_id,user_id,direction,message_body,status,timestamp,meta_message_id) VALUES ($1,$2,'inbound',$3::text,'delivered',now()+$4*interval '1 minute',$3::text) RETURNING id", [contact, user, text, at]);
    const X = []; for (let i = 0; i < 4; i++) X.push(await addContact(`91970000000${i}`, `Reply ${i}`, U.a));
    const c1 = await mk("First", U.a), c2 = await mk("Second", U.a), cb = await mk("B camp", U.b);
    for (const x of X) await out(c1, x, U.a, -60, x === X[3] ? "failed" : "delivered");
    await inn(X[0], U.a, -50, "early yes"); await inn(X[0], U.a, -49, "early yes again");
    await out(c2, X[0], U.a, -40); await out(c2, X[1], U.a, -40);
    await inn(X[1], U.a, -30, "for second"); await inn(X[3], U.a, -30, "after failed send");
    await out(cb, X[2], U.b, -40); await inn(X[2], U.b, -30, "secret for B");

    const list = async (t, qs, h) => call(T[t], "GET", `/api/chats?${qs}`, null, h);
    const ids = (res) => (res.data.chats || []).map((c) => c.id).sort().join();
    r = await call(T.a, "GET", "/api/campaigns");
    const camp = (id) => r.data.find((c) => c.id === id);
    check("reply counts people once, for the latest campaign", Number(camp(c1).reply_count) === 1 && Number(camp(c2).reply_count) === 1, [camp(c1), camp(c2)]);
    check("unread replies are counted", Number(camp(c1).unread_reply_count) === 1, camp(c1));
    r = await call(T.a, "GET", `/api/campaigns/${c1}`); check("campaign report has the same reply count", r.data.reply_count === 1, r);
    r = await call(T.a, "GET", `/api/campaigns/${c1}/recipients`);
    check("report shows who replied", r.data.filter((x) => x.replied_at).map((x) => x.contact_id).join() === X[0] && r.data.find((x) => x.replied_at).reply_body === "early yes", r.data);
    r = await list("a", `campaign_id=${c1}&filter=replied`); check("campaign filter: only people who replied", ids(r) === X[0], r);
    r = await list("a", `campaign_id=${c1}`); check("campaign filter: everyone it reached", ids(r) === [X[0], X[1], X[2]].sort().join(), r);
    r = await list("a", `campaign_id=${cb}`); check("A cannot filter by B's campaign", r.status === 404, r);
    r = await list("a", "campaign_id=nope"); check("bad campaign id is refused", r.status === 400, r);
    r = await list("master", `campaign_id=${cb}&filter=replied`); check("master can open any client's replies", ids(r) === X[2], r);
    r = await list("master", `campaign_id=${c1}&filter=replied`, { "x-client-id": U.a }); check("master inside a client works too", ids(r) === X[0], r);
    r = await list("staff", `campaign_id=${c1}&filter=replied`); check("staff sees the workspace's replies", ids(r) === X[0], r);
    r = await call(T.a, "GET", "/api/chats/campaigns"); check("campaign picker lists only own campaigns", r.data.some((c) => c.id === c1 && c.reply_count === 1 && c.people === 3) && !r.data.some((c) => c.id === cb), r);
    r = await call(T.master, "GET", "/api/chats/campaigns"); check("master picker lists every client", r.data.some((c) => c.id === cb && c.client_username === "client-b"), r);

    r = await list("a", "q=Reply&limit=2"); const r2 = await list("a", "q=Reply&limit=2&offset=2");
    check("chat list pages without repeats", r.data.has_more && !r2.data.has_more && new Set([...r.data.chats, ...r2.data.chats].map((c) => c.id)).size === 4, [r, r2]);
    r = await list("a", "q=secret"); check("search does not leak another client's message", r.data.chats.length === 0, r);
    r = await list("b", "q=secret"); check("search looks inside messages", ids(r) === X[2], r);
    r = await list("a", "q=" + encodeURIComponent("%")); check("search treats % as text", r.data.chats.length === 0, r);
    r = await list("a", "filter=unread&q=Reply"); check("unread filter", ids(r) === [X[0], X[1], X[3]].sort().join(), r);
    r = await list("a", `contact_id=${X[0]}`); check("list row: preview and unread", r.data.chats[0].unread_count === 2 && r.data.chats[0].last_message === "[Template: promo]", r);

    got.a.length = got.b.length = 0;
    r = await call(T.a, "PUT", `/api/messages/${X[0]}/read`);
    check("reading a chat updates other screens, only in its workspace", await until(() => got.a.some(([e, p]) => e === "chat_read" && p.contact_id === X[0] && p.unread_count === 0), 3000) && !got.b.length, got);
    r = await call(T.a, "PUT", `/api/chats/${X[0]}/unread`); check("mark unread", r.data.unread_count === 1, r);
    r = await list("a", `contact_id=${X[0]}`); check("marked unread stays unread", r.data.chats[0].unread_count === 1, r);
    r = await call(T.a, "PUT", `/api/chats/${X[2]}/pin`, { pinned: true }); await call(T.a, "PUT", `/api/chats/${X[2]}/pin`, { pinned: true });
    r = await list("a", "q=Reply"); check("pinned chat comes first", r.status === 200 && r.data.chats[0].id === X[2] && r.data.chats[0].pinned, r);
    r = await list("staff", "q=Reply"); check("pins are personal", !r.data.chats.some((c) => c.pinned), r);
    await call(T.a, "PUT", `/api/chats/${X[2]}/pin`, { pinned: false });
    r = await list("a", "q=Reply"); check("unpin", !r.data.chats.some((c) => c.pinned), r);
    r = await call(T.b, "PUT", `/api/chats/${X[0]}/pin`, { pinned: true }); check("B cannot touch A's chat", r.status === 404, r);
    r = await call(T.a, "GET", `/api/chats/${X[0]}/info`); check("contact info lists campaigns and replies", r.data.campaigns?.length === 2 && r.data.campaigns.find((c) => c.id === c1).replied && !r.data.campaigns.find((c) => c.id === c2).replied, r);

    r = await call(T.a, "POST", "/api/chats/quick-replies", { title: "Address", body: "MG Road, Indore" }); check("save a quick reply", r.status === 201, r);
    const qr = r.data.id;
    r = await call(T.staff, "GET", "/api/chats/quick-replies"); check("team shares quick replies", r.data.length === 1, r);
    r = await call(T.b, "GET", "/api/chats/quick-replies"); check("quick replies stay in the workspace", r.data.length === 0, r);
    r = await call(T.b, "DELETE", `/api/chats/quick-replies/${qr}`); check("B cannot delete A's quick reply", r.status === 404, r);
    r = await call(T.viewer, "POST", "/api/chats/quick-replies", { title: "x", body: "y" }); check("viewer cannot save quick replies", r.status === 403, r);
    r = await call(T.a, "DELETE", `/api/chats/quick-replies/${qr}`); check("delete a quick reply", r.status === 200, r);

    const target = await one("SELECT id, meta_message_id FROM messages WHERE meta_message_id='for second'");
    got.a.length = 0;
    r = await call(T.a, "POST", `/api/messages/${X[1]}`, { message: "quoted", reply_to: target.id, client_ref: "ref-1" });
    check("reply quotes the message on WhatsApp", r.status === 201 && meta.sent.at(-1).body.context?.message_id === "for second" && r.data.reply_to_meta_id === "for second", { r, sent: meta.sent.at(-1) });
    check("live event carries the sender's reference", await until(() => got.a.some(([e, p]) => e === "new_message" && p.client_ref === "ref-1"), 3000), got.a);
    const foreign = await one("SELECT id FROM messages WHERE meta_message_id='secret for B'");
    r = await call(T.a, "POST", `/api/messages/${X[1]}`, { message: "x", reply_to: foreign.id }); check("cannot quote another chat", r.status === 201 && !meta.sent.at(-1).body.context, meta.sent.at(-1));
    r = await call(T.a, "POST", `/api/messages/${X[1]}/template`, { template_name: "promo", components: [{ type: "body", parameters: [{ type: "text", text: "Asha" }] }] });
    check("template keeps the words that were filled in", r.status === 201 && r.data.template_params?.[0] === "Asha", r);
    const fd = new FormData(); fd.append("file", new Blob(["hi"], { type: "image/png" }), "a.png"); fd.append("caption", "Blue one"); fd.append("reply_to", target.id);
    r = await call(T.a, "POST", `/api/messages/${X[1]}/media`, fd);
    check("photo with a caption and quote", r.status === 201 && r.data.message_body === "Blue one" && meta.sent.at(-1).body.image.caption === "Blue one" && !!meta.sent.at(-1).body.context, { r, s: meta.sent.at(-1) });
  }

  // ---- every read page opens for each kind of login
  for (const t of ["master", "a", "staff"]) {
    for (const u of ["/api/dashboard", "/api/dashboard?startDate=2026-01-01&endDate=2026-12-31", "/api/campaigns", "/api/chats", "/api/chats/campaigns", "/api/chats/quick-replies", "/api/contact_lists", "/api/media", "/api/templates", "/api/billing/summary", "/api/billing/transactions", "/api/billing/meta-pricing", "/api/users/me", "/api/users/team", "/api/users/channels", "/api/users/channel-config", "/api/messages/inbound", "/api/account-health", "/api/health", ...(t === "master" ? ["/api/users", "/api/users/clients-dropdown", "/api/billing/admin/clients", "/api/backup/export", "/api/backup/errors"] : [])]) {
      r = await call(T[t], "GET", u);
      check(`${t} GET ${u}`, r.status === 200, r);
    }
  }

  // ---- save a client as a ZIP, then delete everything
  {
    const D = await addUser("client-d", "client", 40), D2 = await addUser("staff-d", "staff", 0, D);
    const contact = async (phone, owner) => (await one("INSERT INTO contacts (phone_number,name,user_id) VALUES ($1,$2,$3) RETURNING id", [phone, `P ${phone}`, owner])).id;
    const [own, shared, foreign, listed] = [await contact("919400000001", D), await contact("919400000002", D), await contact("919400000003", U.master), await contact("919400000004", D)];
    const list = async (name, owner, ...people) => {
      const id = (await one("INSERT INTO contact_lists (name,user_id) VALUES ($1,$2) RETURNING id", [name, owner])).id;
      for (const c of people) await db.query("INSERT INTO contact_list_members VALUES ($1,$2)", [id, c]);
      return id;
    };
    const dList = await list("D list", D, own, foreign), lent = await list("Lent list", D, listed);
    const camp = async (owner, l, status) => (await one("INSERT INTO campaigns (name,template_name,contact_list_id,contact_list_ids,user_id,status) VALUES ('C','promo',$1::uuid,ARRAY[$1::uuid],$2,$3) RETURNING id", [l, owner, status])).id;
    const dCamp = await camp(D, dList, "in_progress"), mCamp = await camp(U.master, lent, "paused");
    const file = path.join(__dirname, "../uploads/zip-test.txt"), url = "http://localhost:5999/uploads/zip-test.txt";
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "photo ".repeat(500));
    await db.query("INSERT INTO media_assets (original_name,media_url,user_id) VALUES ('a',$1,$2)", [url, D]);
    await db.query("INSERT INTO wallet_transactions (user_id,type,amount,balance_after) VALUES ($1,'recharge',40,40)", [D]);
    await db.query("INSERT INTO user_whatsapp_channels (user_id,channel_name,phone_number_id,access_token) VALUES ($1,'Shop','d-phone','secret-token-d')", [D]);
    const msg = async (c, camp, user, dir, body, ago) => (await one("INSERT INTO messages (contact_id,campaign_id,user_id,direction,message_body,sender_phone_number_id,timestamp) VALUES ($1,$2,$3,$4,$5,'company-phone',NOW()-$6*INTERVAL '1 minute') RETURNING id", [c, camp, user, dir, body, ago])).id;
    const gone = [await msg(own, dCamp, D, "outbound", "नमस्ते", 5), await msg(own, null, D, "inbound", "ok", 4), await msg(foreign, dCamp, D, "outbound", "to someone else's contact", 60), await msg(shared, null, D, "outbound", "from D", 60)];
    const stay = [await msg(shared, mCamp, U.master, "outbound", "from master", 40), await msg(foreign, mCamp, U.master, "outbound", "from master", 40), await msg(foreign, null, D, "inbound", "reply to master, filed under D", 30)];

    const zip = async (t, type, id) => {
      const res = await fetch(`${API}/api/backup/zip/${type}/${id}`, { headers: { Authorization: `Bearer ${t}` } });
      const body = Buffer.from(await res.arrayBuffer());
      if (res.status !== 200) return { status: res.status };
      const out = path.join(require("os").tmpdir(), `zip-test-${process.pid}.zip`);
      fs.writeFileSync(out, body);
      const run = (...a) => require("child_process").execFileSync("unzip", a, { maxBuffer: 1e9 });
      run("-tq", out);
      const raw = run("-p", out, "data.json").toString();
      const got = { status: 200, raw, names: run("-Z1", out).toString().trim().split("\n"), data: JSON.parse(raw).data, sheets: require("xlsx").read(run("-p", out, "Data.xlsx")).SheetNames, file: () => run("-p", out, "media/zip-test.txt").toString() };
      return got;
    };
    const z = await zip(T.master, "client", D);
    check("client ZIP opens and is complete", z.status === 200 && z.names.join() === "Data.xlsx,data.json,media/zip-test.txt" && z.file() === "photo ".repeat(500) && z.data.contacts.length === 4 && z.data.messages.length === 4 && z.data.messages.some((m) => m.message_body === "नमस्ते") && z.data.wallet.length === 1 && z.data.account.length === 2 && z.sheets.includes("Messages"), [z.names, z.sheets, z.data?.messages, z.data?.contacts?.length]);
    check("ZIP has no password or token", !/secret-token-d|\$2[aby]\$|password|access_token/.test(z.raw));
    check("only the master downloads a client", (await zip(T.a, "client", U.a)).status === 403 && (await zip(T.staff, "campaign", mCamp)).status === 403 && (await zip(null, "client", D)).status === 401);
    await db.query("UPDATE users SET role='admin' WHERE id=$1", [U.a]);
    await db.query("UPDATE users SET status=status WHERE id=$1", [U.a]);
    const adminA = (await login("client-a", "password-1")).data.token;
    check("an admin login cannot download another client's data", [404, 403].includes((await zip(adminA, "campaign", mCamp)).status) && [404, 403].includes((await zip(adminA, "list", dList)).status) && [404, 403].includes((await zip(adminA, "contact", own)).status));
    await db.query("UPDATE users SET role='client' WHERE id=$1", [U.a]);
    const parts = [await zip(T.master, "campaign", dCamp), await zip(T.master, "list", dList), await zip(T.master, "contact", own)];
    check("campaign, list and contact ZIPs", parts.every((x) => x.status === 200) && parts[0].data.messages.length === 2 && parts[1].data.contacts.length === 2 && parts[2].data.messages.length === 2, parts.map((x) => x.data));

    r = await call(T.master, "GET", `/api/users/${D}/data`);
    check("dialog counts what goes", r.data.contacts === 1 && r.data.messages === 4 && r.data.lists === 1 && r.data.campaigns === 1 && r.data.team_logins === 1 && r.data.kept_contacts === 2, r);
    check("only the master deletes a client", (await call(T.a, "DELETE", `/api/users/${D}?everything=1`)).status === 403);
    r = await call(T.master, "DELETE", `/api/users/${D}?everything=1`);
    check("a sending campaign blocks the delete", r.status === 409 && /still sending/.test(r.data.error) && (await num("SELECT COUNT(*) FROM messages WHERE id = ANY($1)", [gone])) === 4, r);
    // cut off by a restart: still "in progress", but silent for longer than ten minutes
    await db.query("UPDATE messages SET timestamp = timestamp - INTERVAL '20 minutes' WHERE contact_id=$1", [own]);
    const others = () => one("SELECT (SELECT COUNT(*) FROM contacts WHERE user_id <> ALL($1))::int c, (SELECT COUNT(*) FROM messages)::int m, (SELECT COUNT(*) FROM campaigns)::int k, (SELECT COUNT(*) FROM users)::int u, (SELECT COUNT(*) FROM wallet_transactions)::int w", [[D, D2]]);
    const was = await others();
    r = await call(T.master, "DELETE", `/api/users/${D}?everything=1`);
    const now = await others();
    check("delete everything", r.status === 200 && now.u === was.u - 2 && now.m === was.m - 4 && now.k === was.k - 1 && now.w === was.w - 1 && now.c === was.c + 2 && (await num("SELECT COUNT(*) FROM messages WHERE id = ANY($1)", [gone])) === 0 && !fs.existsSync(file), { r, was, now });
    check("other accounts keep their contacts, campaign, list and replies",
      (await num("SELECT COUNT(*) FROM messages WHERE id = ANY($1) AND user_id = $2", [stay, U.master])) === 3
      && (await num("SELECT COUNT(*) FROM contacts WHERE id = ANY($1) AND user_id = $2", [[shared, foreign, listed], U.master])) === 3
      && (await one("SELECT contact_list_id FROM campaigns WHERE id=$1", [mCamp])).contact_list_id === lent
      && (await num("SELECT COUNT(*) FROM contact_list_members WHERE list_id=$1", [lent])) === 1);
    check("the master account cannot be deleted", (await call(T.master, "DELETE", `/api/users/${U.master}?everything=1`)).status === 400);
  }

  const drift = await db.query(`SELECT u.username, u.wallet_balance::float w, t.balance_after::float l FROM users u JOIN LATERAL (SELECT balance_after FROM wallet_transactions WHERE user_id=u.id ORDER BY created_at DESC LIMIT 1) t ON true WHERE u.id=$1`, [U.a]);
  check("wallet matches its ledger", Math.abs(drift.rows[0].w - drift.rows[0].l) < 0.0001, drift.rows);

  socks.forEach((s) => s.close()); anon.close();
  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})().catch((err) => { console.error("Test run crashed:", err); process.exit(1); });
