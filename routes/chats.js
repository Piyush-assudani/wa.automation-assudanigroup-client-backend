const express = require("express");
const router = express.Router();
const db = require("../db");
const { authenticate } = require("../middleware/authMiddleware");
const {
  MASTER_USERNAME, isValidUuid, getScopeUserId, getOwnerUserId, contactAccessSql, messageAccessSql, loadContact, loadOwned,
} = require("../services/tenancy");
const { emitToTenant } = require("../services/realtime");
const { isReplySql, replyCountsSql } = require("../services/campaignReplies");

router.use(authenticate);

const fail = (res, err, message) => {
  console.error(`❌ ${message}`, err);
  res.status(500).json({ error: message });
};

/**
 * GET /api/chats
 * One page of the chat list, newest first. Searching, filtering and counting happen
 * in the database so the browser never has to download the whole directory.
 *   q, filter=all|unread|open|replied, campaign_id, scope=assigned|unassigned, limit, offset, contact_id
 */
router.get("/", async (req, res) => {
  try {
    const scopeUserId = getScopeUserId(req);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 40, 1), 100);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const { filter = "all", campaign_id: campaignId, contact_id: contactId } = req.query;
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";

    const params = [];
    const bind = (value) => `$${params.push(value)}`;
    const owner = scopeUserId ? `${bind(scopeUserId)}::uuid` : null;
    const pinOwner = `${bind(req.user.id)}::uuid`;
    const visible = (alias) => (owner ? `AND ${messageAccessSql(alias, owner)}` : "");
    const where = [];

    if (owner) where.push(contactAccessSql("c", owner));
    else if (req.query.scope === "unassigned") where.push("c.user_id IS NULL");
    else if (req.query.scope === "assigned") where.push("c.user_id IS NOT NULL");

    if (contactId) {
      if (!isValidUuid(contactId)) return res.status(400).json({ error: "Invalid contact ID format." });
      where.push(`c.id = ${bind(contactId)}::uuid`);
    }

    if (campaignId) {
      if (!isValidUuid(campaignId)) return res.status(400).json({ error: "Invalid campaign ID format." });
      if (!(await loadOwned(db, "campaigns", campaignId, scopeUserId))) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      const id = `${bind(campaignId)}::uuid`;
      where.push(
        filter === "replied"
          ? `c.id IN (SELECT cm.contact_id FROM messages cm JOIN campaigns cp ON cp.id = cm.campaign_id
               JOIN messages r ON ${isReplySql("r", "cm", "cp")}
               WHERE cm.campaign_id = ${id} AND cm.direction = 'outbound' AND cm.status IS DISTINCT FROM 'failed')`
          : `c.id IN (SELECT cm.contact_id FROM messages cm WHERE cm.campaign_id = ${id} AND cm.status IS DISTINCT FROM 'failed')`
      );
    } else if (filter === "replied") {
      where.push("s.last_in IS NOT NULL");
    }
    if (filter === "unread") where.push("s.unread > 0");
    if (filter === "open") where.push("s.window_from > NOW() - INTERVAL '24 hours'");

    if (q) {
      const text = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
      const digits = q.replace(/\D/g, "");
      const like = bind(text);
      const byPhone = digits.length >= 3 ? `OR c.phone_number LIKE ${bind(`%${digits}%`)}` : "";
      where.push(`(c.name ILIKE ${like} ${byPhone}
        OR EXISTS (SELECT 1 FROM messages sm WHERE sm.contact_id = c.id AND sm.message_body ILIKE ${like} ${visible("sm")}))`);
    }

    const result = await db.query(
      `WITH s AS (
         SELECT m.contact_id, MAX(m.timestamp) AS last_at,
                MAX(m.timestamp) FILTER (WHERE m.direction = 'inbound') AS last_in,
                -- only a message to an official number opens the 24-hour window
                MAX(m.timestamp) FILTER (WHERE m.direction = 'inbound' AND COALESCE(m.sender_phone_number_id, '') NOT LIKE 'web:%') AS window_from,
                COUNT(*) FILTER (WHERE m.direction = 'inbound' AND m.status IS DISTINCT FROM 'read')::int AS unread
         FROM messages m
         WHERE TRUE ${visible("m")}
         GROUP BY m.contact_id
       ), page AS (
         SELECT c.id, c.phone_number, c.name, c.city, c.created_at, c.user_id, c.is_opted_out,
                s.last_at, s.last_in, s.window_from, COALESCE(s.unread, 0) AS unread_count, p.contact_id IS NOT NULL AS pinned
         FROM contacts c
         LEFT JOIN s ON s.contact_id = c.id
         LEFT JOIN chat_pins p ON p.contact_id = c.id AND p.user_id = ${pinOwner}
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY pinned DESC, s.last_at DESC NULLS LAST, c.created_at DESC, c.id
         LIMIT ${limit + 1} OFFSET ${offset}
       )
       SELECT page.id, page.phone_number, page.name, page.city, page.created_at, page.user_id, page.is_opted_out,
              page.unread_count, page.pinned, page.last_at AS last_message_time, page.last_in AS last_inbound_time, page.window_from,
              CASE WHEN LOWER(u.username) = '${MASTER_USERNAME}' THEN NULL ELSE u.username END AS client_owner_name,
              lm.message_body AS last_message, lm.direction AS last_message_direction,
              lm.status AS last_message_status, lm.meta_message_id AS last_meta_message_id
       FROM page
       LEFT JOIN users u ON u.id = page.user_id
       LEFT JOIN LATERAL (
         SELECT m.message_body, m.direction, m.status, m.meta_message_id FROM messages m
         WHERE m.contact_id = page.id ${visible("m")}
         ORDER BY m.timestamp DESC NULLS LAST, m.id DESC LIMIT 1
       ) lm ON TRUE
       ORDER BY page.pinned DESC, page.last_at DESC NULLS LAST, page.created_at DESC, page.id`,
      params
    );
    res.json({ chats: result.rows.slice(0, limit), has_more: result.rows.length > limit });
  } catch (err) {
    fail(res, err, "Failed to load chats.");
  }
});

/** GET /api/chats/campaigns: campaigns for the chat filter, with how many people replied. */
router.get("/campaigns", async (req, res) => {
  try {
    const scopeUserId = getScopeUserId(req);
    const result = await db.query(
      `SELECT c.id, c.name, c.template_name, c.created_at, c.status, u.username AS client_username,
              (SELECT COUNT(DISTINCT m.contact_id)::int FROM messages m
               WHERE m.campaign_id = c.id AND m.status IS DISTINCT FROM 'failed') AS people,
              rp.reply_count, rp.unread_reply_count
       FROM (SELECT * FROM campaigns ${scopeUserId ? "WHERE user_id = $1" : ""} ORDER BY created_at DESC LIMIT 200) c
       LEFT JOIN users u ON u.id = c.user_id
       LEFT JOIN LATERAL (${replyCountsSql("c")}) rp ON TRUE
       ORDER BY c.created_at DESC`,
      scopeUserId ? [scopeUserId] : []
    );
    res.json(result.rows);
  } catch (err) {
    fail(res, err, "Failed to load campaigns.");
  }
});

/** Saved replies, shared by everyone in the workspace. */
router.get("/quick-replies", async (req, res) => {
  try {
    const result = await db.query("SELECT id, title, body FROM quick_replies WHERE user_id = $1 ORDER BY LOWER(title)", [
      getScopeUserId(req) || getOwnerUserId(req),
    ]);
    res.json(result.rows);
  } catch (err) {
    fail(res, err, "Failed to load quick replies.");
  }
});

router.post("/quick-replies", async (req, res) => {
  try {
    const title = typeof req.body?.title === "string" ? req.body.title.trim().slice(0, 60) : "";
    const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    if (!title || !body) return res.status(400).json({ error: "Give the quick reply a short name and a message." });
    if (body.length > 4096) return res.status(400).json({ error: "The message can have at most 4096 characters." });
    const result = await db.query(
      "INSERT INTO quick_replies (user_id, title, body) VALUES ($1, $2, $3) RETURNING id, title, body",
      [getScopeUserId(req) || getOwnerUserId(req), title, body]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    fail(res, err, "Failed to save the quick reply.");
  }
});

router.delete("/quick-replies/:replyId", async (req, res) => {
  try {
    if (!isValidUuid(req.params.replyId)) return res.status(400).json({ error: "Invalid ID format." });
    const result = await db.query("DELETE FROM quick_replies WHERE id = $1 AND user_id = $2", [
      req.params.replyId,
      getScopeUserId(req) || getOwnerUserId(req),
    ]);
    if (!result.rowCount) return res.status(404).json({ error: "Quick reply not found" });
    res.json({ success: true });
  } catch (err) {
    fail(res, err, "Failed to delete the quick reply.");
  }
});

router.param("contactId", async (req, res, next, contactId) => {
  if (!isValidUuid(contactId)) return res.status(400).json({ error: "Invalid contact ID format." });
  try {
    req.contact = await loadContact(db, contactId, getScopeUserId(req));
    if (!req.contact) return res.status(404).json({ error: "Contact not found" });
    next();
  } catch (err) {
    fail(res, err, "Failed to load contact.");
  }
});

/** PUT /api/chats/:contactId/pin { pinned } */
router.put("/:contactId/pin", async (req, res) => {
  try {
    const params = [req.user.id, req.contact.id];
    if (req.body?.pinned) {
      await db.query("INSERT INTO chat_pins (user_id, contact_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", params);
    } else {
      await db.query("DELETE FROM chat_pins WHERE user_id = $1 AND contact_id = $2", params);
    }
    res.json({ pinned: !!req.body?.pinned });
  } catch (err) {
    fail(res, err, "Failed to pin the chat.");
  }
});

/** PUT /api/chats/:contactId/unread: puts the last customer message back to unread. */
router.put("/:contactId/unread", async (req, res) => {
  try {
    const scopeUserId = getScopeUserId(req);
    const result = await db.query(
      `UPDATE messages SET status = 'delivered' WHERE id = (
         SELECT m.id FROM messages m WHERE m.contact_id = $1 AND m.direction = 'inbound'
           ${scopeUserId ? `AND ${messageAccessSql("m", "$2::uuid")}` : ""}
         ORDER BY m.timestamp DESC NULLS LAST LIMIT 1)
       RETURNING id`,
      scopeUserId ? [req.contact.id, scopeUserId] : [req.contact.id]
    );
    if (!result.rowCount) return res.status(409).json({ error: "This person has not written to you yet." });
    emitToTenant(req.app.get("io"), scopeUserId || req.contact.user_id, "chat_read", {
      contact_id: req.contact.id, contact_user_id: scopeUserId || req.contact.user_id, unread_count: 1,
    });
    res.json({ unread_count: 1 });
  } catch (err) {
    fail(res, err, "Failed to mark the chat as unread.");
  }
});

/** GET /api/chats/:contactId/info: details panel (campaigns this person received, shared files). */
router.get("/:contactId/info", async (req, res) => {
  try {
    const scopeUserId = getScopeUserId(req);
    const params = scopeUserId ? [req.contact.id, scopeUserId] : [req.contact.id];
    const mine = scopeUserId ? `AND ${messageAccessSql("m", "$2::uuid")}` : "";
    const [campaigns, media, lists] = await Promise.all([
      db.query(
        `SELECT c.id, c.name, MAX(m.timestamp) AS sent_at, (ARRAY_AGG(m.status ORDER BY m.timestamp DESC))[1] AS status,
                EXISTS (SELECT 1 FROM messages cm JOIN messages r ON ${isReplySql("r", "cm", "c")}
                        WHERE cm.campaign_id = c.id AND cm.contact_id = $1 AND cm.status IS DISTINCT FROM 'failed') AS replied
         FROM messages m JOIN campaigns c ON c.id = m.campaign_id
         WHERE m.contact_id = $1 ${mine}
         GROUP BY c.id ORDER BY sent_at DESC LIMIT 20`,
        params
      ),
      db.query(
        `SELECT m.id, m.media_url, m.message_body, m.timestamp FROM messages m
         WHERE m.contact_id = $1 AND m.media_url IS NOT NULL AND m.campaign_id IS NULL ${mine}
         ORDER BY m.timestamp DESC LIMIT 12`,
        params
      ),
      db.query(
        `SELECT l.id, l.name FROM contact_list_members lm JOIN contact_lists l ON l.id = lm.list_id
         WHERE lm.contact_id = $1 ${scopeUserId ? "AND l.user_id = $2" : ""} ORDER BY l.name`,
        params
      ),
    ]);
    res.json({ campaigns: campaigns.rows, media: media.rows, lists: lists.rows });
  } catch (err) {
    fail(res, err, "Failed to load contact details.");
  }
});

module.exports = router;
