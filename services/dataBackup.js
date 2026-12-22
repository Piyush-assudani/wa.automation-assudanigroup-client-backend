/**
 * The ZIP a person can save before deleting something: Data.xlsx to read, data.json with every value, and the files.
 * Passwords, access tokens and login keys are never part of it.
 */
const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");
const db = require("../db");
const { UPLOADS_ROOT } = require("./localStorageService");
const { loadOwned, loadContact, messageAccessSql } = require("./tenancy");
const { accountIds, ownedMessagesSql } = require("./accountData");
const { createZip } = require("./zip");

const notFound = () => Object.assign(new Error("This was not found. It may have been deleted already."), { status: 404 });
const rows = async (sql, params) => (await db.query(sql, params)).rows;

const MESSAGES = `SELECT c.phone_number, c.name, cp.name AS campaign, m.* FROM messages m
  JOIN contacts c ON c.id = m.contact_id LEFT JOIN campaigns cp ON cp.id = m.campaign_id`;
const MEMBERS = `SELECT l.name AS list, c.phone_number, c.name, lm.list_id, lm.contact_id FROM contact_list_members lm
  JOIN contact_lists l ON l.id = lm.list_id JOIN contacts c ON c.id = lm.contact_id`;

const COLLECT = {
  async client(id) {
    const account = await rows(
      `SELECT id, username, role, parent_client_id, status, whatsapp_mode, wallet_balance, currency, per_msg_rate, created_at
       FROM users WHERE id = $1 OR parent_client_id = $1 ORDER BY parent_client_id NULLS FIRST, created_at`, [id]
    );
    if (!account.length) throw notFound();
    const p = [await accountIds(id)];
    const mine = "= ANY($1::uuid[])";
    const [contacts, messages, lists, members, campaigns, wallet, templates, media, numbers, replies] = await Promise.all([
      rows(`SELECT * FROM contacts c WHERE user_id ${mine} OR EXISTS (SELECT 1 FROM contact_list_members lm JOIN contact_lists l ON l.id = lm.list_id
              WHERE lm.contact_id = c.id AND l.user_id ${mine}) ORDER BY created_at`, p),
      rows(`WITH owned AS MATERIALIZED (${ownedMessagesSql}) ${MESSAGES} JOIN owned o ON o.id = m.id WHERE o.owner ${mine} ORDER BY m.timestamp`, p),
      rows(`SELECT * FROM contact_lists WHERE user_id ${mine} ORDER BY created_at`, p),
      rows(`${MEMBERS} WHERE l.user_id ${mine} ORDER BY l.name`, p),
      rows(`SELECT * FROM campaigns WHERE user_id ${mine} ORDER BY created_at`, p),
      rows(`SELECT * FROM wallet_transactions WHERE user_id ${mine} ORDER BY created_at`, p),
      rows(`SELECT * FROM client_templates WHERE user_id ${mine} ORDER BY created_at`, p),
      rows(`SELECT * FROM media_assets WHERE user_id ${mine} ORDER BY created_at`, p),
      rows(`SELECT id, user_id, channel_name, kind, display_phone_number, verified_name, phone_number_id, waba_id, status, daily_limit, created_at
            FROM user_whatsapp_channels WHERE user_id ${mine} ORDER BY created_at`, p),
      rows(`SELECT * FROM quick_replies WHERE user_id ${mine}`, p),
    ]);
    return { account, contacts, messages, lists, list_members: members, campaigns, wallet, templates, media, numbers, quick_replies: replies };
  },
  async list(id, scope) {
    const list = await loadOwned(db, "contact_lists", id, scope);
    if (!list) throw notFound();
    return {
      list: [list],
      contacts: await rows(
        `SELECT c.* FROM contacts c JOIN contact_list_members lm ON lm.contact_id = c.id WHERE lm.list_id = $1 ORDER BY c.created_at`, [id]
      ),
    };
  },
  async campaign(id, scope) {
    const campaign = await loadOwned(db, "campaigns", id, scope);
    if (!campaign) throw notFound();
    return { campaign: [campaign], messages: await rows(`${MESSAGES} WHERE m.campaign_id = $1 ORDER BY m.timestamp`, [id]) };
  },
  async contact(id, scope) {
    const contact = await loadContact(db, id, scope);
    if (!contact) throw notFound();
    return {
      contact: [contact],
      messages: await rows(
        `${MESSAGES} WHERE m.contact_id = $1 ${scope ? `AND ${messageAccessSql("m", "$2::uuid")}` : ""} ORDER BY m.timestamp`, scope ? [id, scope] : [id]
      ),
    };
  },
  async media(id, scope) {
    const media = await rows(`SELECT * FROM media_assets WHERE id = $1 ${scope ? "AND user_id = $2" : ""}`, scope ? [id, scope] : [id]);
    if (!media.length) throw notFound();
    return { media };
  },
};

const inIndia = (date) => new Date(date.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");
const cell = (value) => {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return inIndia(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  // Excel refuses longer cells; data.json has the full text
  return (typeof value === "object" ? JSON.stringify(value) : String(value)).slice(0, 32000);
};

const workbook = (data) => {
  const book = XLSX.utils.book_new();
  for (const [name, list] of Object.entries(data)) {
    const columns = Object.keys(list[0] || { nothing_saved: "" });
    const sheet = XLSX.utils.aoa_to_sheet([columns.map((c) => c.replaceAll("_", " ")), ...list.map((row) => columns.map((c) => cell(row[c])))]);
    sheet["!cols"] = columns.map(() => ({ wch: 20 }));
    const title = name.replaceAll("_", " ");
    XLSX.utils.book_append_sheet(book, sheet, title[0].toUpperCase() + title.slice(1));
  }
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" });
};

/** Saved files that still exist on this server, once each. */
const filesOf = (data) => {
  const urls = new Set(Object.values(data).flat().map((row) => row.media_url).filter((url) => url?.includes("/uploads/")));
  return [...urls].map((url) => {
    const name = url.split("/uploads/")[1].split(/[?#]/)[0];
    return { name, file: path.resolve(UPLOADS_ROOT, name) };
  }).filter(({ file }) => file.startsWith(UPLOADS_ROOT + path.sep));
};

/** Streams the ZIP. Throws only before the first byte; a later problem cuts the download, so it never looks complete. */
const sendBackup = async (res, type, id, scope) => {
  const data = await COLLECT[type](id, scope);
  const excel = workbook(data);
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="backup-${type}-${inIndia(new Date()).slice(0, 10)}.zip"`);
  res.setHeader("Cache-Control", "no-store");
  try {
    const zip = createZip(res);
    await zip.add("Data.xlsx", excel);
    await zip.add("data.json", JSON.stringify({ saved_at: new Date().toISOString(), type, id, data }, null, 1));
    const missing = [];
    for (const { name, file } of filesOf(data)) {
      const content = await fs.promises.readFile(file).catch(() => null);
      if (content) await zip.add(`media/${name}`, content);
      else missing.push(name);
    }
    if (missing.length) await zip.add("Files not found.txt", `These files are no longer on the server:\n${missing.join("\n")}\n`);
    await zip.finish();
  } catch (err) {
    console.error("❌ Backup download stopped:", err.message);
    res.destroy();
  }
};

module.exports = { sendBackup, BACKUP_TYPES: Object.keys(COLLECT) };
