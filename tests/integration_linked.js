/**
 * Campaign repeats, numbers linked by WhatsApp Web, and API keys, against a throwaway local database.
 */
const { meta } = require("./support");
const fake = require("./fake_whatsapp");
const fs = require("fs");
const path = require("path");
const bcrypt = require("bcryptjs");

process.env.PORT = "5997";
process.env.ENABLE_SCHEDULER = "false";
const API = "http://localhost:5997";
const db = require("../db");
const web = require("../services/webWhatsApp");
web._setSocketFactory(fake.factory);

let passed = 0;
const failures = [];
const check = (name, ok, detail) => {
  if (ok) return passed++;
  failures.push(name);
  console.log(`  ✗ ${name}`, detail === undefined ? "" : JSON.stringify(detail).slice(0, 500));
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await wait(40); }
  return false;
};
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const num = async (sql, params) => Number(Object.values(await one(sql, params))[0]);
const call = async (token, method, url, body, headers = {}) => {
  const res = await fetch(API + url, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
};

(async () => {
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await db.query(fs.readFileSync(path.join(__dirname, "base_schema.sql"), "utf8"));
  const hash = await bcrypt.hash("password-1", 4);
  const addUser = async (name, role, parent = null) =>
    (await one("INSERT INTO users (username,password,role,wallet_balance,parent_client_id) VALUES ($1,$2,$3,100,$4) RETURNING id", [name, hash, role, parent])).id;
  const U = { master: await addUser("piyushassudani", "master_admin"), a: await addUser("client-a", "client"), b: await addUser("client-b", "client") };
  U.staff = await addUser("a-staff", "staff", U.a);
  const addList = async (user, phones) => {
    const list = (await one("INSERT INTO contact_lists (name,user_id) VALUES ('L',$1) RETURNING id", [user])).id;
    const ids = [];
    for (const [i, phone] of phones.entries()) {
      const c = (await one("INSERT INTO contacts (phone_number,name,city,user_id) VALUES ($1,$2,'Indore',$3) ON CONFLICT (phone_number) DO UPDATE SET name = contacts.name RETURNING id", [phone, `Person ${i + 1}`, user])).id;
      ids.push(c);
      await db.query("INSERT INTO contact_list_members VALUES ($1,$2)", [list, c]);
    }
    return { list, ids };
  };
  meta.templates = [{ name: "promo", language: "en_US", status: "APPROVED", category: "MARKETING", components: [{ type: "BODY", text: "Hi {{1}}" }] }];

  require("../server");
  check("server starts", await until(async () => (await fetch(API).catch(() => null))?.ok, 15000));
  const T = {};
  for (const [k, n] of [["master", "piyushassudani"], ["a", "client-a"], ["b", "client-b"], ["staff", "a-staff"]]) {
    T[k] = (await call(null, "POST", "/api/auth/login", { username: n, password: "password-1" })).data.token;
  }
  let r;

  // =============== first send, repeats, and never twice
  const P = ["919100000001", "919100000002", "919100000003", "919100000004", "919100000005", "919100000006"];
  const { list, ids } = await addList(U.a, P);
  const capped = { code: 131049, message: "This message was not delivered to maintain healthy ecosystem engagement." };
  meta.failFor.set(P[1], capped);
  meta.failFor.set(P[2], { code: 131000, message: "Something went wrong" });
  meta.failFor.set(P[4], { code: 130472, message: "User's number is part of an experiment" });
  meta.breakFor.add(P[3]);
  r = await call(T.a, "POST", "/api/campaigns", { name: "One", template_name: "promo", contact_list_ids: [list], max_consecutive_failures: 20 });
  const camp = r.data.campaign?.id || r.data.id;
  check("campaign starts", r.status < 300 && camp, r);
  const settled = (id) => until(async () => !["in_progress", "processing"].includes((await one("SELECT status FROM campaigns WHERE id=$1", [id])).status) && !require("../services/campaignProcessor").isCampaignActive(id));
  await settled(camp);
  await wait(100);
  const detail = async (id = camp, t = T.a) => (await call(t, "GET", `/api/campaigns/${id}`)).data;
  let d = await detail();
  check("first send counted once per person", d.rounds?.length === 1 && d.rounds[0].tried === 6 && d.rounds[0].reached === 2 && d.rounds[0].failed === 4, d.rounds);
  check("only the ordinary failure can be tried now", d.unsent_count === 1, d);
  check("limit reached waits a day", d.waiting_count === 1 && new Date(d.waiting_until) > new Date(Date.now() + 23 * 3600e3), d.waiting_until);
  check("broken connection is reported, not repeated", d.unconfirmed_count === 1, d.unconfirmed_count);
  check("a broken connection is not posted twice", meta.sent.filter((m) => m.to === P[3]).length === 1);

  meta.failFor.clear(); meta.breakFor.clear();
  let before = meta.sent.length;
  await Promise.all(Array.from({ length: 6 }, (_, i) => call(T.a, "POST", `/api/campaigns/${camp}/${i % 2 ? "resume" : "retry"}`, {})));
  await settled(camp);
  await wait(100);
  check("six clicks send one repeat to one person", meta.sent.slice(before).map((m) => m.to).join() === P[2], meta.sent.slice(before).map((m) => m.to));
  d = await detail();
  check("repeat shown on its own line", d.rounds.length === 2 && d.rounds[1].tried === 1 && d.rounds[1].reached === 1, d.rounds);
  check("people total stays six", d.people.total_messages === 6 && d.people.total_reached === 3 && d.people.doubled_people === 0, d.people);
  check("no extra campaign is made", (await num("SELECT COUNT(*) FROM campaigns")) === 1);
  let rows = (await call(T.a, "GET", `/api/campaigns/${camp}/recipients`)).data;
  check("one line per person", rows.length === 6 && rows.find((x) => x.phone_number === P[2]).tries === 2 && rows.find((x) => x.phone_number === P[2]).status === "sent", rows);
  let item = (await call(T.a, "GET", "/api/campaigns")).data.find((c) => c.id === camp);
  check("list agrees with the report", Number(item.total_messages) === 6 && Number(item.total_reached) === 3 && Number(item.total_failed) === 3 && Number(item.waiting_count) === 1 && Number(item.remaining_count) === 0, item);
  check("list says when the limited person can be tried", item.waiting_until && new Date(item.waiting_until).getTime() === new Date(d.waiting_until).getTime(), [item.waiting_until, d.waiting_until]);
  check("list says what can happen to the failed", Number(item.retryable_failed_count) === 0 && Number(item.never_attempted_count) === 0 && item.is_running === false, item);

  // A restart leaves "in_progress" behind although nothing is being sent
  const { tick } = require("../services/campaignScheduler");
  const inList = async () => (await call(T.a, "GET", "/api/campaigns")).data.find((c) => c.id === camp);
  await db.query("UPDATE campaigns SET status='in_progress' WHERE id=$1", [camp]);
  item = await inList();
  check("a campaign that sent just now is shown as sending", item.is_running && item.status === "in_progress", item);
  await db.query("UPDATE campaigns SET created_at = NOW() - INTERVAL '1 hour' WHERE id=$1", [camp]);
  await db.query("UPDATE messages SET timestamp = timestamp - INTERVAL '30 minutes' WHERE campaign_id=$1", [camp]);
  item = await inList(); d = await detail();
  check("a cut off campaign with nobody left is finished", [item, d].every((c) => c.is_running === false && c.status === "completed"), [item.status, d.status]);
  await tick();
  check("and it is saved as finished", (await one("SELECT status FROM campaigns WHERE id=$1", [camp])).status === "completed");
  await db.query("UPDATE campaigns SET status='in_progress' WHERE id=$1", [camp]);
  const newcomer = await one("INSERT INTO contacts(name,phone_number,user_id) VALUES('New','919100000088',$1) RETURNING id", [U.a]);
  await db.query("INSERT INTO contact_list_members(list_id,contact_id) VALUES($1,$2)", [list, newcomer.id]);
  item = await inList();
  check("a cut off campaign with people left is paused", item.is_running === false && item.status === "paused" && Number(item.never_attempted_count) === 1, item);
  await tick();
  check("and it is saved as paused", (await one("SELECT status FROM campaigns WHERE id=$1", [camp])).status === "paused");
  await db.query("DELETE FROM contact_list_members WHERE contact_id=$1", [newcomer.id]);
  await db.query("DELETE FROM contacts WHERE id=$1", [newcomer.id]);
  const thread = (await call(T.a, "GET", `/api/messages/${ids[2]}`)).data.messages;
  check("chat hides the failed try that was replaced", thread.length === 1 && thread[0].status === "sent", thread);

  before = meta.sent.length;
  r = await call(T.a, "POST", `/api/campaigns/${camp}/resume`, {});
  check("nothing to send says why", r.data.resumed_count === 0 && /24 hours/.test(r.data.message) && meta.sent.length === before, r);
  await db.query("UPDATE messages SET timestamp = NOW() - INTERVAL '25 hours' WHERE campaign_id=$1 AND contact_id=$2", [camp, ids[1]]);
  await call(T.a, "POST", `/api/campaigns/${camp}/resume`, {});
  await settled(camp); await wait(100);
  check("after a day the limited person is tried again", meta.sent.slice(before).map((m) => m.to).join() === P[1]);

  const lost = await one("SELECT id FROM messages WHERE campaign_id=$1 AND contact_id=$2", [camp, ids[3]]);
  const hook = (value) => call(null, "POST", "/webhook", { object: "whatsapp_business_account", entry: [{ changes: [{ value: { metadata: { phone_number_id: "company-phone", display_phone_number: "91999" }, ...value } }] }] });
  await hook({ statuses: [{ id: "late.1", status: "delivered", timestamp: "1", recipient_id: P[3], biz_opaque_callback_data: lost.id }] });
  check("a late report settles the unconfirmed person", await until(async () => (await one("SELECT status FROM messages WHERE id=$1", [lost.id])).status === "delivered"));
  d = await detail();
  check("nobody is unconfirmed any more", d.unconfirmed_count === 0 && d.people.total_reached === 5, d.people);

  const { claimRecipient } = require("../services/campaignClaims");
  const fresh = await addList(U.a, ["919100000099"]);
  const claims = await Promise.all(Array.from({ length: 12 }, () => claimRecipient(camp, fresh.ids[0])));
  check("twelve servers, one winner", claims.filter(Boolean).length === 1, claims);
  check("someone who got it cannot be claimed", !(await claimRecipient(camp, ids[0])));
  const crash = (await one("INSERT INTO campaigns (name,template_name,contact_list_id,contact_list_ids,user_id,status) VALUES ('Crash','promo',$1,ARRAY[$1]::uuid[],$2,'paused') RETURNING id", [fresh.list, U.a])).id;
  await db.query("INSERT INTO campaign_claims (campaign_id,contact_id,claimed_at) VALUES ($1,$2,NOW()-INTERVAL '5 minutes')", [crash, fresh.ids[0]]);
  before = meta.sent.length;
  r = await call(T.a, "POST", `/api/campaigns/${crash}/resume`, {});
  check("a crash in the middle is never resent", r.data.resumed_count === 0 && meta.sent.length === before && (await detail(crash)).unconfirmed_count === 1, r);

  // the production case: several rows per person from before this release
  const old = await addList(U.a, ["919100000201", "919100000202", "919100000203"]);
  const oldCamp = (await one("INSERT INTO campaigns (name,template_name,contact_list_id,contact_list_ids,user_id,status,created_at) VALUES ('Older','promo2',$1,ARRAY[$1]::uuid[],$2,'paused',NOW()-INTERVAL '3 days') RETURNING id", [old.list, U.a])).id;
  const addOld = (c, status, error, hours) => db.query("INSERT INTO messages (campaign_id,contact_id,user_id,direction,message_body,status,error_message,timestamp) VALUES ($1,$2,$3,'outbound','[Template: promo2]',$4,$5,NOW()-$6*INTERVAL '1 hour')", [oldCamp, old.ids[c], U.a, status, error, hours]);
  await addOld(0, "delivered", null, 60);
  for (const h of [60, 50, 1]) await addOld(1, "failed", capped.message, h);
  await addOld(2, "failed", "read ENETUNREACH", 60);
  d = await detail(oldCamp);
  check("old rows are counted as people", d.people.total_messages === 3 && d.people.total_failed === 2 && d.rounds.map((x) => x.tried).join() === "3,1,1", d);
  check("old broken connections are not resent", d.unsent_count === 0 && d.waiting_count === 1 && d.unconfirmed_count === 1, d);

  // =============== WhatsApp Web
  r = await call(T.a, "POST", "/api/web-whatsapp", { name: "Shop" });
  check("off by default for a client", r.status === 403 && fake.sockets.length === 0, r);
  check("client cannot switch it on", (await call(T.a, "PATCH", `/api/users/${U.a}/web-whatsapp`, { allowed: true })).status === 403);
  check("master switches one client on", (await call(T.master, "PATCH", `/api/users/${U.a}/web-whatsapp`, { allowed: true })).data.user?.allow_web_whatsapp === true);
  check("only that client gets it", (await call(T.a, "GET", "/api/web-whatsapp")).data.allowed === true && (await call(T.b, "GET", "/api/web-whatsapp")).data.allowed === false);
  check("team login cannot link", (await call(T.staff, "POST", "/api/web-whatsapp", { name: "x" })).status === 403);
  check("code needs a phone number", (await call(T.a, "POST", "/api/web-whatsapp", { method: "code" })).status === 400);

  r = await call(T.a, "POST", "/api/web-whatsapp", { name: "Shop", method: "qr" });
  const webA = r.data.id;
  await until(() => fake.sockets.length === 1);
  check("history and online status stay off", fake.latest().options.syncFullHistory === false && fake.latest().options.markOnlineOnConnect === false);
  fake.latest().showQr();
  check("QR picture is shown", await until(async () => /^data:image\/png/.test((await call(T.a, "GET", `/api/web-whatsapp/${webA}`)).data.qr || "")));
  check("another client cannot see the QR", (await call(T.b, "GET", `/api/web-whatsapp/${webA}`)).status === 403);
  check("team login cannot see the QR", (await call(T.staff, "GET", `/api/web-whatsapp/${webA}`)).status === 403);
  const link = async (phone) => { fake.latest().open(phone); const s = fake.latest(); await wait(50); return s; };
  await link("919500000001");
  // WhatsApp always asks for a restart right after the first link
  fake.latest().drop(515);
  await until(() => fake.sockets.length === 2);
  check("login survives the restart", fake.latest().options.auth.creds.account?.details === "secret-login-detail");
  const sockA = await link("919500000001");
  const state = async (t, id) => (await call(t, "GET", `/api/web-whatsapp/${id}`)).data;
  check("number connects", await until(async () => (await state(T.a, webA)).status === "connected"));
  const phoneA = `web:${webA}`;
  check("login is stored encrypted", (await num("SELECT COUNT(*) FROM whatsapp_web_auth WHERE value LIKE '%secret%' OR value LIKE '%noiseKey%'")) === 0 && (await num("SELECT COUNT(*) FROM whatsapp_web_auth")) > 0);

  r = await call(T.master, "POST", "/api/web-whatsapp", { name: "Mine", method: "code", phone: "+91 95000 00002" });
  const webM = r.data.id;
  await until(() => fake.sockets.length === 3);
  fake.latest().showQr();
  check("code method gives a code", await until(async () => (await state(T.master, webM)).pairing_code === "ABCD1234") && fake.latest().codeFor === "919500000002");
  const sockM = await link("919500000002");
  check("master can link too", await until(async () => (await state(T.master, webM)).status === "connected"));

  await call(T.master, "PATCH", `/api/users/${U.b}/web-whatsapp`, { allowed: true });
  const webB = (await call(T.b, "POST", "/api/web-whatsapp", { name: "B" })).data.id;
  await until(() => fake.sockets.length === 4);
  const sockB = await link("919500000001");
  check("one phone cannot be in two workspaces", await until(async () => /another workspace/.test((await state(T.b, webB)).error || "")) && sockB.loggedOut, await state(T.b, webB));
  check("first owner stays connected", (await state(T.a, webA)).status === "connected");
  check("master sees everyone's numbers, a client does not", (await call(T.master, "GET", "/api/web-whatsapp/all")).data.numbers.length === 3 && (await call(T.a, "GET", "/api/web-whatsapp/all")).status === 403);
  check("official number list stays official", (await call(T.a, "GET", "/api/users/channels")).data.channels.length === 0 && (await call(T.a, "GET", "/api/users/channels")).data.web_channels.length === 1);
  check("client cannot raise the daily limit", (await call(T.a, "PATCH", `/api/web-whatsapp/${webA}`, { daily_limit: 900 })).status === 403);

  // incoming
  const savedId = (id) => until(async () => (await num("SELECT COUNT(*) FROM messages WHERE meta_message_id=$1", [id])) > 0, 3000);
  const X = "919300000001";
  sockA.receive(`${X}@s.whatsapp.net`, "w1", "Namaste");
  sockA.receive(`${X}@s.whatsapp.net`, "w1", "Namaste");
  sockA.receive("12345@g.us", "g1", "group talk");
  sockA.receive("status@broadcast", "s1", "status");
  sockA.receive("555@lid", "w2", "hidden number");
  sockA.receive(`${X}@s.whatsapp.net`, "w3", "typed on the phone", { key: { fromMe: true } });
  await savedId("w1"); await savedId("w2"); await savedId("w3"); await wait(150);
  check("message saved once, for the right client", (await num("SELECT COUNT(*) FROM messages WHERE meta_message_id='w1' AND user_id=$1 AND sender_phone_number_id=$2", [U.a, phoneA])) === 1 && (await num("SELECT COUNT(*) FROM messages WHERE meta_message_id='w1'")) === 1);
  check("groups and status are left out", (await num("SELECT COUNT(*) FROM messages WHERE meta_message_id IN ('g1','s1')")) === 0);
  check("hidden ids become phone numbers", (await num("SELECT COUNT(*) FROM contacts WHERE phone_number='919000000055'")) === 1);
  check("messages typed on the phone show as sent", (await one("SELECT direction FROM messages WHERE meta_message_id='w3'")).direction === "outbound");
  const cx = (await one("SELECT id FROM contacts WHERE phone_number=$1", [X])).id;
  check("other client cannot open that chat", (await call(T.b, "GET", `/api/messages/${cx}`)).status === 404);

  // replies
  const metaCount = () => meta.sent.length;
  let m0 = metaCount();
  let bal = await num("SELECT wallet_balance FROM users WHERE id=$1", [U.a]);
  r = await call(T.a, "POST", `/api/messages/${cx}`, { message: "Ji boliye" });
  check("reply leaves from the linked number", r.status === 201 && fake.sent.at(-1).to === X && fake.sent.at(-1).from.startsWith("919500000001") && metaCount() === m0 && r.data.sender_phone_number_id === phoneA, r);
  check("linked messages cost nothing", (await num("SELECT wallet_balance FROM users WHERE id=$1", [U.a])) === bal);
  const reply = r.data;
  sockA.receive(`${X}@s.whatsapp.net`, reply.meta_message_id, "Ji boliye", { key: { fromMe: true } });
  sockA.tick(`${X}@s.whatsapp.net`, reply.meta_message_id, 4);
  check("ticks arrive", await until(async () => (await one("SELECT status FROM messages WHERE id=$1", [reply.id])).status === "read"));
  check("own message is not saved twice", (await num("SELECT COUNT(*) FROM messages WHERE meta_message_id=$1", [reply.meta_message_id])) === 1);
  r = await call(T.a, "POST", `/api/messages/${cx}`, { message: "official?", channel_id: "official" });
  check("a web chat does not open Meta's 24-hour window", r.status === 403 && r.data.window_closed && metaCount() === m0, r);
  check("templates never use a linked number", (await call(T.a, "POST", `/api/messages/${cx}/template`, { template_name: "promo", language_code: "en_US", channel_id: webA })).status === 400);
  check("client B cannot send from A's number", (await call(T.b, "POST", `/api/messages/${ids[0]}`, { message: "x", channel_id: webA })).status >= 400);
  r = await call(T.master, "POST", `/api/messages/${cx}`, { message: "from admin" });
  check("admin replies from the same linked number", r.status === 201 && fake.sent.at(-1).from.startsWith("919500000001") && r.data.user_id === U.a, r);
  // a person saved by client A writes to the master's own number
  sockM.receive(`${P[0]}@s.whatsapp.net`, "m1", "hello admin");
  await savedId("m1");
  r = await call(T.master, "POST", `/api/messages/${ids[0]}`, { message: "hi from my number" });
  check("admin's own number answers its own chats", r.status === 201 && fake.sent.at(-1).from.startsWith("919500000002") && r.data.user_id === U.master, r);
  r = (await call(T.a, "GET", `/api/messages/${ids[0]}`)).data.messages;
  check("client A does not see the admin's chat", !r.some((m) => /admin|my number/.test(m.message_body)), r);
  await hook({ contacts: [{ wa_id: X, profile: { name: "X" } }], messages: [{ from: X, id: "off1", timestamp: String(Math.floor(Date.now() / 1000) + 2), type: "text", text: { body: "to the official number" } }] });
  await savedId("off1");
  m0 = metaCount();
  r = await call(T.a, "POST", `/api/messages/${cx}`, { message: "official reply" });
  check("a message to the official number is answered from it", r.status === 201 && metaCount() === m0 + 1 && meta.sent.at(-1).phoneId === "company-phone", r);

  // campaign from a linked number
  const W = ["919200000001", "919200000002", "919200000003"];
  const wl = await addList(U.a, W);
  fake.notOnWhatsApp.add(W[1]); fake.breakFor.add(W[2]);
  const launch = (t, body) => call(t, "POST", "/api/campaigns", { name: "Web", contact_list_ids: [wl.list], sender_channel_id: webA, max_consecutive_failures: 20, ...body });
  check("a linked campaign needs words", (await launch(T.a, { template_name: "promo" })).status === 400);
  check("other clients cannot use the number", (await launch(T.b, { message_text: "x" })).status >= 400);
  m0 = metaCount(); let f0 = fake.sent.length;
  r = await launch(T.a, { message_text: "Namaste {{name}} from {{city}}" });
  const wc = r.data.campaign?.id || r.data.id;
  check("linked campaign starts", r.status < 300 && wc, r);
  await settled(wc); await wait(150);
  let mine = fake.sent.slice(f0);
  check("each person gets their own words", mine.find((m) => m.to === W[0])?.content.text === "Namaste Person 1 from Indore", mine);
  check("numbers not on WhatsApp are not messaged", !mine.some((m) => m.to === W[1]));
  check("nothing went through Meta, nothing was charged", metaCount() === m0);
  fake.notOnWhatsApp.clear(); fake.breakFor.clear(); f0 = fake.sent.length;
  r = await call(T.a, "POST", `/api/campaigns/${wc}/resume`, {});
  check("unanswered linked message is not sent again", r.data.resumed_count === 0 && fake.sent.length === f0, r);
  d = await detail(wc);
  check("linked campaign report", d.message_text && d.people.total_reached === 1 && d.people.total_failed === 2 && d.unconfirmed_count === 1, d.people);

  await db.query("UPDATE user_whatsapp_channels SET daily_limit = 1 WHERE id=$1", [webA]);
  const more = await addList(U.a, ["919200000011", "919200000012"]);
  r = await launch(T.a, { message_text: "again", contact_list_ids: [more.list] });
  check("daily limit stops a new campaign", r.status === 409 && /limit of 1/.test(r.data.error), r);
  await db.query("UPDATE user_whatsapp_channels SET daily_limit = 2 WHERE id=$1", [webA]);
  r = await launch(T.a, { message_text: "again", contact_list_ids: [more.list] });
  const wc2 = r.data.campaign?.id || r.data.id;
  await settled(wc2); await wait(100);
  const waiting = await one("SELECT status, scheduled_at > NOW() - INTERVAL '10 years' AS later FROM campaigns WHERE id=$1", [wc2]);
  check("a used-up daily limit waits for the morning", waiting.status === (process.env.ENABLE_SCHEDULER === "false" ? "paused" : "scheduled") && (await detail(wc2)).people.total_reached === 1, waiting);
  await db.query("UPDATE user_whatsapp_channels SET daily_limit = NULL WHERE id=$1", [webA]);

  // slow and only in the daytime
  const pace = require("../services/webPace"), scheduler = require("../services/campaignScheduler");
  const wasOff = process.env.ENABLE_SCHEDULER;
  delete process.env.ENABLE_SCHEDULER;
  await db.query("UPDATE campaigns SET status='paused' WHERE id=$1", [wc2]);
  const night = await addList(U.a, ["919200000021", "919200000022", "919200000023"]);
  pace._setClock(() => Date.parse("2026-01-05T17:00:00Z")); // 10:30 PM in India
  f0 = fake.sent.length;
  r = await launch(T.a, { message_text: "night", contact_list_ids: [night.list] });
  const wc3 = r.data.campaign.id;
  const statusOf = async (id) => (await one("SELECT status, scheduled_at FROM campaigns WHERE id=$1", [id]));
  check("nothing leaves at night", await until(async () => (await statusOf(wc3)).status === "scheduled") && fake.sent.length === f0 && (await statusOf(wc3)).scheduled_at.toISOString() === "2026-01-06T03:30:00.000Z" && /in the morning/.test(r.data.message), [await statusOf(wc3), r.data.message]);
  pace._setClock(() => Date.parse("2026-01-06T03:31:00Z"));
  await scheduler.tick(null);
  check("it continues by itself in the morning, once per person", await until(async () => (await statusOf(wc3)).status === "completed", 5000) && fake.sent.length === f0 + 3, [await statusOf(wc3), fake.sent.length - f0]);
  pace._setClock(() => Date.parse("2026-01-05T17:00:00Z"));
  const part = await addList(U.a, ["919200000031", "919200000032"]);
  r = await launch(T.a, { message_text: "batch", contact_list_ids: [part.list], batch_size: 1 });
  check("a batch never goes on by itself", await until(async () => (await statusOf(r.data.campaign.id)).status === "paused"), await statusOf(r.data.campaign.id));
  pace._setClock(() => Date.parse("2026-01-05T06:30:00Z"));
  const dead = Array.from({ length: 14 }, (_, i) => `9192000001${10 + i}`);
  dead.forEach((p) => fake.notOnWhatsApp.add(p));
  const deadList = await addList(U.a, dead);
  r = await launch(T.a, { message_text: "old list", contact_list_ids: [deadList.list] });
  const wc4 = r.data.campaign.id;
  check("a list of dead numbers is stopped", await until(async () => (await statusOf(wc4)).status === "paused", 5000) && (await num("SELECT COUNT(*) FROM messages WHERE campaign_id=$1", [wc4])) === 10, await num("SELECT COUNT(*) FROM messages WHERE campaign_id=$1", [wc4]));
  fake.notOnWhatsApp.clear();
  if (wasOff !== undefined) process.env.ENABLE_SCHEDULER = wasOff;
  const ago = (days) => ({ created_at: new Date(Date.now() - days * 86400000) });
  check("a new number starts small", [0, 4, 10, 30].map((d) => pace.dailyLimit(ago(d))).join() === "20,40,70,120" && pace.dailyLimit({ ...ago(0), daily_limit: 300 }) === 300);
  r = await call(T.master, "PATCH", `/api/web-whatsapp/${webM}`, { daily_limit: 5 });
  const auto = await call(T.master, "PATCH", `/api/web-whatsapp/${webM}`, { daily_limit: null });
  check("the limit can go back to automatic", r.data.daily_limit === 5 && r.data.daily_limit_chosen && auto.data.daily_limit === 20 && !auto.data.daily_limit_chosen, [r.data, auto.data]);
  const began = Date.now();
  await Promise.all([1, 2, 3, 4].map(() => pace.waitForTurn("same-number")));
  check("two campaigns on one number share its pace", Date.now() - began >= 55, Date.now() - began);
  await db.query("UPDATE user_whatsapp_channels SET daily_limit = 200 WHERE id=$1", [webA]);

  // connection trouble
  let n = fake.sockets.length;
  sockA.drop(428);
  check("a dropped connection comes back by itself", await until(() => fake.sockets.length === n + 1, 5000));
  const sockA2 = await link("919500000001");
  await until(async () => (await state(T.a, webA)).status === "connected");
  n = fake.sockets.length;
  sockM.drop(440); await wait(300);
  check("opened elsewhere stops instead of fighting", (await state(T.master, webM)).status === "stopped" && fake.sockets.length === n);
  await db.query("UPDATE whatsapp_web_sessions SET lease_owner=gen_random_uuid(), lease_until=NOW()+INTERVAL '1 minute' WHERE channel_id=$1", [webM]);
  await call(T.master, "POST", `/api/web-whatsapp/${webM}/connect`, {}); await wait(150);
  check("two servers never open the same login", fake.sockets.length === n);
  await db.query("UPDATE whatsapp_web_sessions SET lease_owner=NULL WHERE channel_id=$1", [webM]);

  // =============== open windows in the chat list
  const inbound = (phone, id, sender, hours) => db.query(
    `INSERT INTO messages(contact_id,user_id,direction,message_body,status,meta_message_id,sender_phone_number_id,timestamp)
     SELECT id,$2,'inbound','hi','read',$3,$4,NOW()-$5*INTERVAL '1 hour' FROM contacts WHERE phone_number=$1`, [phone, U.a, id, sender, hours]);
  await inbound("919200000011", "win.1", "company-phone", 2);
  await inbound("919200000012", "win.2", phoneA, 1);
  await inbound("919200000001", "win.3", "company-phone", 30);
  const openChats = (await call(T.a, "GET", "/api/chats?filter=open&limit=100")).data.chats;
  const has = (phone) => openChats.find((c) => c.phone_number === phone);
  check("open window is listed with its start", has("919200000011")?.window_from, openChats);
  check("linked and old messages do not open a window", !has("919200000012") && !has("919200000001"), openChats.map((c) => c.phone_number));
  check("channels say whether linking is allowed", (await call(T.master, "GET", "/api/users/channels")).data.web_allowed === true);
  await db.query("DELETE FROM messages WHERE meta_message_id LIKE 'win.%'");

  // client B saves the company number as their own: replies still belong to whoever wrote to the person
  await db.query("INSERT INTO user_whatsapp_channels(user_id,channel_name,phone_number_id,access_token,kind) VALUES($1,'same number','company-phone','t','meta')", [U.b]);
  await db.query("INSERT INTO messages(contact_id,user_id,direction,message_body,status,meta_message_id,timestamp) SELECT id,$2,'outbound','offer','delivered','mix.out',NOW() FROM contacts WHERE phone_number=$1", ["919200000011", U.a]);
  const text = (from, id) => hook({ contacts: [{ wa_id: from, profile: { name: "N" } }], messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "hi" } }] });
  await text("919200000011", "mix.1"); await text("919777000001", "mix.2");
  await savedId("mix.1"); await savedId("mix.2");
  const ownerOf = async (id) => (await one("SELECT user_id FROM messages WHERE meta_message_id=$1", [id])).user_id;
  check("a reply goes to the workspace that wrote, not to the client sharing the number", (await ownerOf("mix.1")) === U.a);
  check("a stranger on that number goes to the client who saved it", (await ownerOf("mix.2")) === U.b);
  await db.query("DELETE FROM messages WHERE meta_message_id LIKE 'mix.%'");
  await db.query("DELETE FROM user_whatsapp_channels WHERE phone_number_id='company-phone'");

  // =============== API keys
  check("clients cannot reach API keys", (await call(T.a, "GET", "/api/api-keys")).status === 403 && (await call(T.a, "POST", "/api/api-keys", { name: "x", user_id: U.a, sender: "company" })).status === 403);
  check("a key cannot use another client's number", (await call(T.master, "POST", "/api/api-keys", { name: "x", user_id: U.b, sender: webA })).status === 400);
  r = await call(T.master, "POST", "/api/api-keys", { name: "Billing", user_id: U.a, sender: webA });
  const K = { web: r.data.key, webId: r.data.id };
  r = await call(T.master, "POST", "/api/api-keys", { name: "Shop site", user_id: U.a, sender: "company" });
  K.meta = r.data.key;
  check("keys are created", /^ac_/.test(K.web) && /^ac_/.test(K.meta), r);
  r = await call(T.master, "GET", "/api/api-keys");
  check("the full key is never shown or stored again", !JSON.stringify(r.data).includes(K.web) && (await num("SELECT COUNT(*) FROM api_keys WHERE key_hash=$1 OR key_hint=$1", [K.web])) === 0);
  check("wrong key refused", (await call("ac_wrong", "GET", "/api/v1/me")).status === 401 && (await call(null, "GET", "/api/v1/me")).status === 401);
  check("a panel login is not an API key", (await call(T.master, "GET", "/api/v1/me")).status === 401);
  check("an API key does not open the panel", (await call(K.web, "GET", "/api/contacts")).status === 401);
  check("each key knows its number", (await call(K.web, "GET", "/api/v1/me")).data.sender?.type === "whatsapp_web" && (await call(K.meta, "GET", "/api/v1/me")).data.sender?.type === "meta_api");

  f0 = fake.sent.length; m0 = metaCount();
  const idem = { "Idempotency-Key": "order-1" };
  const both = await Promise.all([1, 2, 3].map(() => call(K.web, "POST", "/api/v1/messages", { to: "9400000001", text: "Order ready" }, idem)));
  r = await call(K.web, "POST", "/api/v1/messages", { to: "9400000001", text: "Order ready" }, idem);
  check("the same request sends once", fake.sent.length === f0 + 1 && r.status === 201 && both.filter((x) => x.status === 201).length >= 1 && metaCount() === m0, both);
  check("API message is saved in the panel", (await num("SELECT COUNT(*) FROM messages WHERE id=$1 AND user_id=$2 AND api_key_id=$3", [r.data.id, U.a, K.webId])) === 1);
  check("one message can be checked", (await call(K.web, "GET", `/api/v1/messages/${r.data.id}`)).data.status === "sent");
  check("the other key cannot see it", (await call(K.meta, "GET", `/api/v1/messages/${r.data.id}`)).status === 404);

  r = await call(K.meta, "POST", "/api/v1/messages", { to: "919400000002", text: "hello" });
  check("Meta key keeps the 24-hour rule", r.status === 409 && r.data.error.code === "window_closed" && metaCount() === m0, r);
  bal = await num("SELECT wallet_balance FROM users WHERE id=$1", [U.a]);
  r = await call(K.meta, "POST", "/api/v1/messages", { to: "919400000002", template: { name: "promo", language: "en_US", params: ["Asha"] } });
  check("Meta key sends templates and pays", r.status === 201 && metaCount() === m0 + 1 && (await num("SELECT wallet_balance FROM users WHERE id=$1", [U.a])) < bal, r);
  check("missing template values are explained", (await call(K.meta, "POST", "/api/v1/messages", { to: "919400000002", template: { name: "promo", language: "en_US" } })).data.error.code === "invalid_params");
  check("web key refuses templates", (await call(K.web, "POST", "/api/v1/messages", { to: "919400000002", template: { name: "promo" } })).data.error.code === "not_supported");
  r = await call(K.meta, "POST", "/api/v1/messages", { to: X, text: "within the day" });
  check("Meta key answers someone who wrote", r.status === 201 && metaCount() === m0 + 2, r);
  for (const url of ["http://169.254.169.254/x", "http://127.0.0.1:5439/", "http://[::1]/", "file:///etc/passwd", "http://10.0.0.5/a.png"]) {
    r = await call(K.web, "POST", "/api/v1/messages", { to: "919400000001", media_url: url });
    check(`private link refused: ${url}`, r.status === 400, r);
  }
  r = await call(K.web, "GET", "/api/v1/messages?direction=inbound");
  check("replies can be read, only from this number", r.data.messages.length === 2 && r.data.messages.some((m) => m.text === "Namaste") && !r.data.messages.some((m) => /official/.test(m.text)), r.data);
  await db.query("UPDATE contacts SET is_opted_out=true WHERE phone_number='919400000001'");
  check("STOP is respected", (await call(K.web, "POST", "/api/v1/messages", { to: "919400000001", text: "x" })).data.error.code === "opted_out");

  // switching off
  await call(T.master, "PATCH", `/api/users/${U.a}/web-whatsapp`, { allowed: false });
  f0 = fake.sent.length;
  check("switching off disconnects", sockA2.ended && !web.isConnected(webA));
  r = await call(K.web, "POST", "/api/v1/messages", { to: "919400000003", text: "x" });
  check("its API key stops too", r.status === 409, r);
  m0 = metaCount();
  r = await call(T.a, "POST", `/api/campaigns/${wc2}/resume`, {});
  check("its campaign does not switch to Meta", r.status >= 400 && metaCount() === m0 && fake.sent.length === f0, r);
  await web.tick();
  check("it does not reconnect by itself", !web.isConnected(webA));
  await call(T.master, "PATCH", `/api/users/${U.a}/web-whatsapp`, { allowed: true });
  await call(T.a, "POST", `/api/web-whatsapp/${webA}/connect`, {}); await wait(200);
  const sockA3 = await link("919500000001");
  check("switched on again, no new QR needed", await until(async () => (await state(T.a, webA)).status === "connected") && sockA3.options.auth.creds.account);
  sockA3.drop(401);
  check("unlinked on the phone clears the login", await until(async () => (await state(T.a, webA)).status === "logged_out") && (await num("SELECT COUNT(*) FROM whatsapp_web_auth WHERE channel_id=$1", [webA])) === 0);
  check("number can be removed", (await call(T.a, "DELETE", `/api/web-whatsapp/${webA}`)).status === 200);
  r = await call(T.a, "POST", `/api/campaigns/${wc2}/resume`, {});
  check("removed number: campaign stops, never uses Meta", r.status === 409 && metaCount() === m0, r);
  check("removed number: key stops, never uses Meta", (await call(K.web, "POST", "/api/v1/messages", { to: "919400000003", text: "x" })).data.error.code === "sender_removed" && metaCount() === m0);
  check("chats stay", (await num("SELECT COUNT(*) FROM messages WHERE sender_phone_number_id=$1", [phoneA])) > 3);
  await call(T.master, "DELETE", `/api/api-keys/${K.webId}`);
  check("stopped key refused at once", (await call(K.web, "GET", "/api/v1/me")).status === 401);
  await db.query("UPDATE users SET status='suspended' WHERE id=$1", [U.a]);
  require("../middleware/authMiddleware").invalidateSession?.(U.a);
  check("suspended client's key refused", (await call(K.meta, "GET", "/api/v1/me")).status === 403);

  console.log(`${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})().catch((err) => { console.error("Test crashed:", err); process.exit(1); });
