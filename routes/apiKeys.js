const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const db = require("../db");
const { authenticate, requireMasterAdmin } = require("../middleware/authMiddleware");
const { isValidUuid, isWebAllowed } = require("../services/tenancy");
const { hashKey } = require("../services/apiAccess");

// API keys belong to the master admin alone. Clients never see that they exist.
router.use(authenticate, requireMasterAdmin);

const fail = (res, err, message) => {
  console.error(`❌ ${message}`, err);
  res.status(500).json({ error: message });
};

/** Numbers a workspace can send from. Each API key is tied to exactly one. */
const listSenders = async (userId) => {
  const result = await db.query(
    `SELECT id, kind, channel_name, display_phone_number FROM public.user_whatsapp_channels
     WHERE user_id = $1 AND (kind = 'meta' OR display_phone_number IS NOT NULL) ORDER BY kind, created_at`,
    [userId]
  );
  const webAllowed = await isWebAllowed(db, userId);
  return [
    { id: "company", kind: "company", name: "Company WhatsApp", phone: process.env.COMPANY_WHATSAPP_NUMBER || process.env.META_DISPLAY_PHONE_NUMBER || null },
    ...result.rows
      .filter((c) => c.kind === "meta" || webAllowed)
      .map((c) => ({ id: c.id, kind: c.kind, name: c.channel_name, phone: c.display_phone_number })),
  ];
};

/** GET /api/api-keys */
router.get("/", async (req, res) => {
  try {
    const result = await db.query(
      `SELECT k.id, k.name, k.user_id, k.sender_kind, k.channel_id, k.key_hint, k.created_at, k.last_used_at, k.revoked_at,
              u.username AS client_username, ch.channel_name, ch.display_phone_number,
              (SELECT COUNT(*)::int FROM public.messages m WHERE m.api_key_id = k.id) AS messages_sent
       FROM public.api_keys k
       JOIN public.users u ON u.id = k.user_id
       LEFT JOIN public.user_whatsapp_channels ch ON ch.id = k.channel_id
       ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC`
    );
    res.json({ keys: result.rows });
  } catch (err) {
    fail(res, err, "Failed to load API keys.");
  }
});

/** GET /api/api-keys/senders?user_id= */
router.get("/senders", async (req, res) => {
  try {
    if (!isValidUuid(req.query.user_id)) return res.status(400).json({ error: "Choose a workspace." });
    res.json({ senders: await listSenders(req.query.user_id) });
  } catch (err) {
    fail(res, err, "Failed to load numbers.");
  }
});

/** POST /api/api-keys { name, user_id, sender }. The full key is shown only in this reply. */
router.post("/", async (req, res) => {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 80) : "";
    const { user_id: userId, sender: senderId } = req.body || {};
    if (!name) return res.status(400).json({ error: "Give the key a name, for example the software that will use it." });
    if (!isValidUuid(userId)) return res.status(400).json({ error: "Choose a workspace." });
    const owner = await db.query("SELECT id FROM public.users WHERE id = $1 AND parent_client_id IS NULL", [userId]);
    if (!owner.rows[0]) return res.status(404).json({ error: "Workspace not found." });
    const sender = (await listSenders(userId)).find((s) => s.id === senderId);
    if (!sender) return res.status(400).json({ error: "Choose the number this key sends from." });

    const key = `ac_${crypto.randomBytes(32).toString("base64url")}`;
    const result = await db.query(
      `INSERT INTO public.api_keys (name, user_id, sender_kind, channel_id, key_hash, key_hint)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, key_hint, created_at`,
      [name, userId, sender.kind, sender.kind === "company" ? null : sender.id, hashKey(key), `${key.slice(0, 7)}...${key.slice(-4)}`]
    );
    res.status(201).json({ ...result.rows[0], key });
  } catch (err) {
    fail(res, err, "Failed to create the API key.");
  }
});

/** DELETE /api/api-keys/:id: the key stops working at once. Its record stays for the history. */
router.delete("/:id", async (req, res) => {
  try {
    if (!isValidUuid(req.params.id)) return res.status(400).json({ error: "Invalid ID format." });
    const result = await db.query(
      "UPDATE public.api_keys SET revoked_at = COALESCE(revoked_at, NOW()) WHERE id = $1 RETURNING id, revoked_at",
      [req.params.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: "API key not found." });
    res.json(result.rows[0]);
  } catch (err) {
    fail(res, err, "Failed to stop the API key.");
  }
});

module.exports = router;
