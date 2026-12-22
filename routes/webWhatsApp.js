const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const db = require("../db");
const { authenticate, requireWorkspaceOwner, requireMasterAdmin } = require("../middleware/authMiddleware");
const { isValidUuid, isMasterAdmin, isWebAllowed } = require("../services/tenancy");
const web = require("../services/webWhatsApp");
const { dailyLimit } = require("../services/webPace");

router.use(authenticate);

const MAX_NUMBERS = 5;

const fail = (res, err, message) => {
  console.error(`❌ ${message}`, err);
  res.status(500).json({ error: message });
};

const describe = async (channel) => ({
  id: channel.id,
  channel_name: channel.channel_name,
  display_phone_number: channel.display_phone_number,
  verified_name: channel.verified_name,
  client_username: channel.client_username,
  created_at: channel.created_at,
  daily_limit: dailyLimit(channel),
  daily_limit_chosen: !!channel.daily_limit,
  sent_today: await web.sentToday(channel.phone_number_id),
  ...(({ status, error }) => ({ status, error }))(await web.getStatus(channel.id)),
});

/** Phone number for a pairing code: country code first, 91 is added to 10-digit numbers. */
const readPhone = (value) => {
  const digits = String(value || "").replace(/\D/g, "").replace(/^0+/, "");
  const full = digits.length === 10 ? `91${digits}` : digits;
  return full.length >= 11 && full.length <= 15 ? full : null;
};

/** Reads { method, phone }. Returns { error } when a code was asked for without a usable number. */
const readMethod = (body) => {
  const method = body?.method === "code" ? "code" : "qr";
  const phone = method === "code" ? readPhone(body?.phone) : null;
  if (method === "code" && !phone) return { error: "Enter the WhatsApp number with its country code." };
  return { method, phone };
};

/** GET /api/web-whatsapp: this workspace's linked numbers, and whether it may link any. */
router.get("/", async (req, res) => {
  try {
    const result = await db.query(
      "SELECT * FROM public.user_whatsapp_channels WHERE user_id = $1 AND kind = 'web' ORDER BY created_at",
      [req.targetUserId]
    );
    res.json({
      allowed: await isWebAllowed(db, req.targetUserId),
      can_manage: isMasterAdmin(req.user) || !req.user.parent_client_id,
      numbers: await Promise.all(result.rows.map(describe)),
    });
  } catch (err) {
    fail(res, err, "Failed to load linked numbers.");
  }
});

/** GET /api/web-whatsapp/all: every client's linked numbers (Master Admin only). */
router.get("/all", requireMasterAdmin, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT ch.*, u.username AS client_username FROM public.user_whatsapp_channels ch
       JOIN public.users u ON u.id = ch.user_id WHERE ch.kind = 'web' ORDER BY u.username, ch.created_at`
    );
    res.json({ numbers: await Promise.all(result.rows.map(describe)) });
  } catch (err) {
    fail(res, err, "Failed to load linked numbers.");
  }
});

// Everything below changes a number or shows its login code
router.use(requireWorkspaceOwner, async (req, res, next) => {
  try {
    if (await isWebAllowed(db, req.targetUserId)) return next();
    res.status(403).json({ error: "WhatsApp Web linking is not turned on for this account. Ask your administrator." });
  } catch (err) {
    fail(res, err, "Failed to check access.");
  }
});

router.param("id", async (req, res, next, id) => {
  if (!isValidUuid(id)) return res.status(400).json({ error: "Invalid ID format." });
  try {
    const result = await db.query(
      "SELECT * FROM public.user_whatsapp_channels WHERE id = $1 AND user_id = $2 AND kind = 'web'",
      [id, req.targetUserId]
    );
    req.channel = result.rows[0];
    if (!req.channel) return res.status(404).json({ error: "Linked number not found." });
    next();
  } catch (err) {
    fail(res, err, "Failed to load the linked number.");
  }
});

/** POST /api/web-whatsapp { name, method: "qr" | "code", phone } */
router.post("/", async (req, res) => {
  try {
    const link = readMethod(req.body);
    if (link.error) return res.status(400).json({ error: link.error });
    const count = await db.query("SELECT COUNT(*) AS n FROM public.user_whatsapp_channels WHERE user_id = $1 AND kind = 'web'", [req.targetUserId]);
    if (Number(count.rows[0].n) >= MAX_NUMBERS) {
      return res.status(409).json({ error: `You can link up to ${MAX_NUMBERS} numbers. Remove one first.` });
    }
    const name = (typeof req.body?.name === "string" && req.body.name.trim().slice(0, 80)) || "WhatsApp Web";
    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO public.user_whatsapp_channels (id, user_id, channel_name, phone_number_id, access_token, is_default, kind)
       VALUES ($1, $2, $3, $4, '', false, 'web')`,
      [id, req.targetUserId, name, `web:${id}`]
    );
    res.status(201).json({ id, channel_name: name, ...(await web.connect(id, link)) });
  } catch (err) {
    fail(res, err, "Failed to start linking.");
  }
});

/** GET /api/web-whatsapp/:id: live state, with the QR image or pairing code while linking. */
router.get("/:id", async (req, res) => {
  try {
    res.json({ ...(await describe(req.channel)), ...(await web.getStatus(req.channel.id)) });
  } catch (err) {
    fail(res, err, "Failed to load the linked number.");
  }
});

/** POST /api/web-whatsapp/:id/connect: a new code, or reconnect a number that stopped. */
router.post("/:id/connect", async (req, res) => {
  try {
    const link = readMethod(req.body);
    if (link.error) return res.status(400).json({ error: link.error });
    if (web.isConnected(req.channel.id)) return res.json(await web.getStatus(req.channel.id));
    res.json(await web.connect(req.channel.id, link));
  } catch (err) {
    fail(res, err, "Failed to connect.");
  }
});

/** PATCH /api/web-whatsapp/:id { channel_name, daily_limit }. The limit is the master admin's to set. */
router.patch("/:id", async (req, res) => {
  try {
    const name = typeof req.body?.channel_name === "string" ? req.body.channel_name.trim().slice(0, 80) : "";
    let limit = req.channel.daily_limit;
    if (req.body?.daily_limit !== undefined) {
      if (!isMasterAdmin(req.user)) return res.status(403).json({ error: "Only the administrator can change the daily limit." });
      // null goes back to the automatic limit
      limit = req.body.daily_limit === null ? null : Number(req.body.daily_limit);
      if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 1000)) {
        return res.status(400).json({ error: "The daily limit must be between 1 and 1000." });
      }
    }
    const result = await db.query(
      "UPDATE public.user_whatsapp_channels SET channel_name = $1, daily_limit = $2 WHERE id = $3 RETURNING *",
      [name || req.channel.channel_name, limit, req.channel.id]
    );
    res.json(await describe(result.rows[0]));
  } catch (err) {
    fail(res, err, "Failed to save the linked number.");
  }
});

const inUse = async (channelId) => {
  const result = await db.query(
    `SELECT name FROM public.campaigns WHERE sender_channel_id = $1 AND status IN ('scheduled', 'processing', 'in_progress') LIMIT 1`,
    [channelId]
  );
  return result.rows[0] ? `The campaign "${result.rows[0].name}" is using this number. Pause it first.` : null;
};

/** POST /api/web-whatsapp/:id/logout: unlinks the phone, keeps the entry and its chats. */
router.post("/:id/logout", async (req, res) => {
  try {
    const busy = await inUse(req.channel.id);
    if (busy) return res.status(409).json({ error: busy });
    await web.logout(req.channel.id);
    res.json(await web.getStatus(req.channel.id));
  } catch (err) {
    fail(res, err, "Failed to unlink the number.");
  }
});

/** DELETE /api/web-whatsapp/:id: unlinks and removes the entry. Chats stay. */
router.delete("/:id", async (req, res) => {
  try {
    const busy = await inUse(req.channel.id);
    if (busy) return res.status(409).json({ error: busy });
    await web.logout(req.channel.id);
    await db.query("DELETE FROM public.user_whatsapp_channels WHERE id = $1", [req.channel.id]);
    res.json({ success: true });
  } catch (err) {
    fail(res, err, "Failed to remove the number.");
  }
});

module.exports = router;
