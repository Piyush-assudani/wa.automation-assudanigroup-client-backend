const express = require("express");
const router = express.Router();
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const db = require("../db");
const { sendTextMessage, sendTemplateMessage, sendMediaMessage, sendMediaById, uploadMediaToMeta } = require("../services/metaApi");
const { uploadFileToServer } = require("../services/localStorageService");
const { authenticate, getTenantMetaConfig } = require("../middleware/authMiddleware");
const {
  isValidUuid, getScopeUserId, getOwnerUserId, contactAccessSql, messageAccessSql, loadContact, isWebAllowed,
} = require("../services/tenancy");
const { emitToTenant } = require("../services/realtime");
const { deliverMessage } = require("../services/outbound");
const { getIdempotentResponse, saveIdempotentResponse } = require("../services/idempotency");
const { supersededSql } = require("../services/campaignStats");
const webWhatsApp = require("../services/webWhatsApp");
const { invalidateDashboardCache } = require("./dashboard");

router.use(authenticate);

const DAY_MS = 24 * 60 * 60 * 1000;

const isImageUrl = (url) => {
  const trimmed = url.trim();
  if (!/^https?:\/\//.test(trimmed) || /\s/.test(trimmed)) return false;
  return (
    /\.(jpg|jpeg|png|webp|gif|svg|bmp|ico|tiff|heic)(\?.*)?$/i.test(trimmed) ||
    /googleusercontent\.com|encrypted-tbn[0-9]\.gstatic\.com\/images|images\.unsplash\.com|cdn\.pixabay\.com|res\.cloudinary\.com|lookaside\.fbsbx\.com|mmg\.whatsapp\.net/i.test(trimmed) ||
    /[?&]q=tbn:|[?&]mime=image|[?&]format=(jpg|jpeg|png|webp)/i.test(trimmed)
  );
};

const upload = multer({
  storage: multer.diskStorage({
    destination: os.tmpdir(),
    filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: 16 * 1024 * 1024 }, // 16MB file limit
});

const publicUrl = (url) => {
  const base = (process.env.BASE_URL || process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
  return base && url ? url.replace(/http:\/\/localhost:\d+/g, base) : url;
};

const sendError = (res, err, fallback) => {
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  console.error(`❌ ${fallback}`, err);
  return res.status(500).json({ error: fallback });
};

/** Owner of the linked number this chat last used. A person may write to a different workspace than the one that saved them. */
const findLinkedOwner = async (contactId) => {
  const result = await db.query(
    `SELECT ch.user_id FROM (
       SELECT sender_phone_number_id FROM messages
       WHERE contact_id = $1 AND sender_phone_number_id IS NOT NULL
       ORDER BY timestamp DESC NULLS LAST LIMIT 1
     ) newest JOIN public.user_whatsapp_channels ch ON ch.phone_number_id = newest.sender_phone_number_id AND ch.kind = 'web'`,
    [contactId]
  );
  return result.rows[0]?.user_id || null;
};

/** Loads the contact for every /:contactId route, only if the caller's workspace can see it. */
router.param("contactId", async (req, res, next, contactId) => {
  if (!isValidUuid(contactId)) return res.status(400).json({ error: "Invalid contact ID format." });
  try {
    const scopeUserId = getScopeUserId(req);
    const [contact, linkedOwnerId] = await Promise.all([
      loadContact(db, contactId, scopeUserId),
      scopeUserId ? null : findLinkedOwner(contactId),
    ]);
    if (!contact) return res.status(404).json({ error: "Contact not found" });
    req.contact = contact;
    req.linkedOwnerId = linkedOwnerId;
    next();
  } catch (err) {
    sendError(res, err, "Failed to load contact.");
  }
});

/** Last customer message on an official number. The 24-hour rule applies only to those. */
const getLastInbound = async (contactId, scopeUserId) => {
  const result = await db.query(
    `SELECT m.timestamp, m.sender_phone_number_id FROM messages m
     WHERE m.contact_id = $1 AND m.direction = 'inbound' AND m.timestamp IS NOT NULL
       AND COALESCE(m.sender_phone_number_id, '') NOT LIKE 'web:%'
       ${scopeUserId ? `AND ${messageAccessSql("m", "$2::uuid")}` : ""}
     ORDER BY m.timestamp DESC LIMIT 1`,
    scopeUserId ? [contactId, scopeUserId] : [contactId]
  );
  return result.rows[0] || null;
};

/** WhatsApp only allows free-form replies within 24 hours of the customer's last message. */
const assertWindowOpen = (lastInbound) => {
  if (!lastInbound) {
    return {
      error: "No inbound messages from this contact. Send an approved template to start the conversation.",
      window_closed: true,
    };
  }
  const age = Date.now() - new Date(lastInbound.timestamp).getTime();
  if (age < DAY_MS) return null;
  return {
    error: "24-hour window closed. Send a template message to restart the conversation.",
    window_closed: true,
    last_inbound_at: lastInbound.timestamp,
    hours_ago: Math.round(age / (60 * 60 * 1000)),
  };
};

/**
 * Workspace a chat belongs to. A master admin looking at all clients replies on
 * behalf of the contact's client, so the client sees the reply in their own chat.
 */
const getThreadOwner = (req) =>
  getScopeUserId(req) || req.linkedOwnerId || req.contact.user_id || getOwnerUserId(req);

/** Lets the sending browser match the live event to the bubble it already shows. */
const clientRef = (req) => (typeof req.body?.client_ref === "string" ? req.body.client_ref.slice(0, 64) : undefined);

/** WhatsApp id of the message being quoted; it must be part of this same chat. */
const resolveQuote = async (req) => {
  const id = req.body?.reply_to;
  if (!isValidUuid(id)) return null;
  const scopeUserId = getScopeUserId(req);
  const result = await db.query(
    `SELECT m.meta_message_id FROM messages m WHERE m.id = $1 AND m.contact_id = $2
       ${scopeUserId ? `AND ${messageAccessSql("m", "$3::uuid")}` : ""}`,
    scopeUserId ? [id, req.contact.id, scopeUserId] : [id, req.contact.id]
  );
  return result.rows[0]?.meta_message_id || null;
};

/** Linked WhatsApp Web numbers this workspace may write from. */
const getWebSenders = async (ownerId) => {
  if (!ownerId || !(await isWebAllowed(db, ownerId))) return [];
  const result = await db.query(
    `SELECT id, channel_name, display_phone_number, phone_number_id FROM public.user_whatsapp_channels
     WHERE user_id = $1 AND kind = 'web' AND display_phone_number IS NOT NULL ORDER BY created_at`,
    [ownerId]
  );
  return result.rows.map((c) => ({ ...c, connected: webWhatsApp.isConnected(c.id) }));
};

/** The number the newest message of this chat used, when that is a linked one. */
const getThreadWebSender = async (contactId, scopeUserId, ownerId, senders = null) => {
  const newest = await db.query(
    `SELECT m.sender_phone_number_id FROM messages m
     WHERE m.contact_id = $1 AND m.sender_phone_number_id IS NOT NULL
       ${scopeUserId ? `AND ${messageAccessSql("m", "$2::uuid")}` : ""}
     ORDER BY m.timestamp DESC NULLS LAST LIMIT 1`,
    scopeUserId ? [contactId, scopeUserId] : [contactId]
  );
  const phoneId = newest.rows[0]?.sender_phone_number_id || "";
  if (!phoneId.startsWith("web:")) return null;
  return (await (senders || getWebSenders(ownerId))).find((c) => c.phone_number_id === phoneId) || null;
};

/** Replies go out from the same number the customer wrote to. */
const resolveReplyConfig = async (req, ownerId, lastInbound, { template = false } = {}) => {
  const explicit = req.body?.channel_id || req.body?.sender_channel_id || req.headers["x-channel-id"];
  // "official" is the choice of the workspace's Meta number, without naming one
  if (explicit && explicit !== "official") return getTenantMetaConfig(ownerId, explicit);

  if (!template && !explicit) {
    const linked = await getThreadWebSender(req.contact.id, getScopeUserId(req), ownerId);
    if (linked) return getTenantMetaConfig(ownerId, linked.id);
  }

  const phoneId = lastInbound?.sender_phone_number_id;
  if (phoneId) {
    const chan = await db.query(
      "SELECT id FROM public.user_whatsapp_channels WHERE phone_number_id = $1 AND user_id = $2 AND kind = 'meta' LIMIT 1",
      [phoneId, ownerId]
    );
    if (chan.rows[0]) return getTenantMetaConfig(ownerId, chan.rows[0].id);
    if (phoneId === process.env.WHATSAPP_PHONE_NUMBER_ID) return null;
  }
  return getTenantMetaConfig(ownerId);
};

const sendingNow = new Map(); // key -> promise of the answer

const deliver = async (req, res, message) => {
  const send = () =>
    deliverMessage(req.app.get("io"), {
      ...message,
      contact: req.contact,
      // A master admin with no client selected is not billed; everyone else pays from their workspace wallet
      payerId: getOwnerUserId(req),
      clientRef: clientRef(req),
    });

  // The browser repeats a send whose answer got lost, with the same reference: the customer must get it once
  const ref = clientRef(req);
  const key = ref && `chat:${req.user.id}:${req.contact.id}:${ref}`;
  const route = "/api/messages";
  const sendOnce = async () => {
    const earlier = await getIdempotentResponse(key, req.user.id, route);
    if (earlier) return earlier;
    const answer = await send();
    if (answer.status === 201) await saveIdempotentResponse(key, req.user.id, route, answer.status, answer.body);
    return answer;
  };
  if (key && !sendingNow.has(key)) sendingNow.set(key, sendOnce().finally(() => sendingNow.delete(key)));
  const result = await (key ? sendingNow.get(key) : send());
  return res.status(result.status).json(result.body);
};

/**
 * GET /api/messages/inbound
 * Recent inbound messages of the active workspace
 */
router.get("/inbound", async (req, res) => {
  try {
    const scopeUserId = getScopeUserId(req);
    const result = await db.query(
      `SELECT m.*, c.phone_number, c.name
       FROM messages m
       JOIN contacts c ON m.contact_id = c.id
       WHERE m.direction = 'inbound'
         ${scopeUserId ? `AND ${contactAccessSql("c", "$1::uuid")} AND ${messageAccessSql("m", "$1::uuid")}` : ""}
       ORDER BY m.timestamp DESC
       LIMIT 100`,
      scopeUserId ? [scopeUserId] : []
    );
    res.json(result.rows);
  } catch (err) {
    sendError(res, err, "Failed to retrieve inbound messages.");
  }
});

/**
 * GET /api/messages/:contactId
 * The latest messages, oldest first. `offset` pages back into older history.
 */
router.get("/:contactId", async (req, res) => {
  try {
    const scopeUserId = getScopeUserId(req);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const params = [req.contact.id, limit, offset];
    if (scopeUserId) params.push(scopeUserId);
    const ownerId = getThreadOwner(req);
    const senders = getWebSenders(ownerId);
    // The database may be far away, so everything this screen needs is asked for at once
    const [result, lastInbound, webSenders, linked] = await Promise.all([db.query(
      `SELECT m.*, COALESCE(m.media_url, c.media_url) AS media_url, c.name AS campaign_name
       FROM messages m
       LEFT JOIN campaigns c ON m.campaign_id = c.id
       WHERE m.contact_id = $1 ${scopeUserId ? `AND ${messageAccessSql("m", "$4::uuid")}` : ""}
         AND NOT ${supersededSql("m")}
       ORDER BY m.timestamp DESC NULLS LAST, m.id DESC
       LIMIT $2 OFFSET $3`,
      params
    ),
      getLastInbound(req.contact.id, scopeUserId),
      senders,
      getThreadWebSender(req.contact.id, scopeUserId, ownerId, senders),
    ]);

    const lastInboundAt = lastInbound?.timestamp || null;
    const expiresAt = lastInboundAt ? new Date(new Date(lastInboundAt).getTime() + DAY_MS) : null;
    res.json({
      contact: req.contact,
      web_senders: webSenders.map(({ phone_number_id: _, ...sender }) => sender),
      reply_sender_id: linked?.id || null,
      messages: result.rows.reverse().map((m) => ({ ...m, media_url: publicUrl(m.media_url) })),
      window: {
        open: !!expiresAt && expiresAt.getTime() > Date.now(),
        last_inbound_at: lastInboundAt,
        expires_at: expiresAt,
      },
    });
  } catch (err) {
    sendError(res, err, "Failed to fetch conversation messages.");
  }
});

/**
 * PUT /api/messages/:contactId/read
 */
router.put("/:contactId/read", async (req, res) => {
  try {
    const scopeUserId = getScopeUserId(req);
    const result = await db.query(
      `UPDATE messages m SET status = 'read'
       WHERE m.contact_id = $1 AND m.direction = 'inbound' AND m.status IS DISTINCT FROM 'read'
         ${scopeUserId ? `AND ${messageAccessSql("m", "$2::uuid")}` : ""}
       RETURNING m.id`,
      scopeUserId ? [req.contact.id, scopeUserId] : [req.contact.id]
    );
    if (result.rowCount > 0) {
      const ownerId = scopeUserId || req.contact.user_id;
      emitToTenant(req.app.get("io"), ownerId, "chat_read", { contact_id: req.contact.id, contact_user_id: ownerId, unread_count: 0 });
    }
    res.json({ success: true, updated_count: result.rowCount });
  } catch (err) {
    sendError(res, err, "Failed to mark messages as read.");
  }
});

/**
 * POST /api/messages/:contactId
 * Send text message within the 24h window
 */
router.post("/:contactId", async (req, res) => {
  try {
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    if (!message) return res.status(400).json({ error: "Message text cannot be empty." });
    if (message.length > 4096) return res.status(400).json({ error: "Message exceeds WhatsApp 4096 character limit." });

    const { contact } = req;
    const lastInbound = await getLastInbound(contact.id, getScopeUserId(req));
    const ownerId = getThreadOwner(req);
    const config = await resolveReplyConfig(req, ownerId, lastInbound);
    const closed = config?.kind === "web" ? null : assertWindowOpen(lastInbound);
    if (closed) return res.status(403).json(closed);

    const isImage = isImageUrl(message);
    const replyTo = await resolveQuote(req);
    await deliver(req, res, {
      ownerId,
      category: "service",
      description: `Chat Message to ${contact.name || contact.phone_number}`,
      body: isImage ? "[Image]" : message,
      mediaUrl: isImage ? message : null,
      replyTo,
      config,
      send: (cfg) =>
        isImage
          ? sendMediaMessage(contact.phone_number, message, "image", cfg, { replyTo })
          : sendTextMessage(contact.phone_number, message, cfg, { replyTo }),
    });
  } catch (err) {
    sendError(res, err, "Failed to send message.");
  }
});

/**
 * POST /api/messages/:contactId/template
 * Send approved Meta template to contact (works outside 24h window)
 */
router.post("/:contactId/template", async (req, res) => {
  try {
    const { contact } = req;
    const { language_code = "en_US" } = req.body || {};
    const components = Array.isArray(req.body?.components) ? req.body.components : [];
    const templateName = typeof req.body?.template_name === "string" ? req.body.template_name.trim() : "";
    if (!templateName) return res.status(400).json({ error: "template_name is required" });

    const ownerId = getThreadOwner(req);
    const saved = await db.query(
      `SELECT ct.category, ch.id AS channel_id
       FROM public.client_templates ct
       LEFT JOIN public.user_whatsapp_channels ch
         ON ch.user_id = ct.user_id AND ch.kind = 'meta' AND (ch.phone_number_id = ct.phone_number_id OR ch.waba_id = ct.waba_id)
       WHERE ct.user_id = $1 AND LOWER(ct.template_name) = LOWER($2)
       ORDER BY (ch.phone_number_id = ct.phone_number_id) DESC NULLS LAST
       LIMIT 1`,
      [ownerId, templateName]
    );
    const category = (saved.rows[0]?.category || "marketing").toLowerCase();

    if (contact.is_opted_out && category === "marketing") {
      return res.status(409).json({ error: "This contact replied STOP, so marketing templates cannot be sent to them." });
    }

    const picked = req.body?.channel_id || req.body?.sender_channel_id || req.headers["x-channel-id"];
    const explicit = picked === "official" ? null : picked;
    const config =
      !explicit && saved.rows[0]?.channel_id
        ? await getTenantMetaConfig(ownerId, saved.rows[0].channel_id)
        : await resolveReplyConfig(req, ownerId, await getLastInbound(contact.id, getScopeUserId(req)), { template: true });
    if (config?.kind === "web") {
      return res.status(400).json({ error: "Templates can only be sent from an official Meta number." });
    }

    const bodyParams = (components.find((c) => c?.type?.toLowerCase() === "body")?.parameters || []).map((p) => String(p?.text ?? ""));
    const header = components.find((c) => c?.type?.toLowerCase() === "header");
    const media = header?.parameters?.find((p) => ["image", "video", "document"].includes(p?.type?.toLowerCase()));

    await deliver(req, res, {
      ownerId,
      category,
      description: `Template "${templateName}" to ${contact.name || contact.phone_number}`,
      body: `[Template: ${templateName}]`,
      templateParams: bodyParams.length ? bodyParams : null,
      mediaUrl: media?.[media.type.toLowerCase()]?.link || null,
      config,
      send: async (primary) => {
        const attempt = (cfg) => sendTemplateMessage(contact.phone_number, templateName, language_code, components, cfg);
        const first = await attempt(primary);
        const missing = !first.success && /does not exist|132001/.test(first.error || "");
        if (!missing) return first;

        // The template may be approved on another of this workspace's numbers
        const others = await db.query(
          "SELECT id FROM public.user_whatsapp_channels WHERE user_id = $1 AND id IS DISTINCT FROM $2 AND kind = 'meta'",
          [ownerId, primary?.channelId || null]
        );
        for (const { id } of others.rows) {
          const alt = await getTenantMetaConfig(ownerId, id);
          const result = await attempt(alt);
          if (result.success) return { ...result, config: alt };
        }
        return first;
      },
    });
  } catch (err) {
    sendError(res, err, "Failed to dispatch template message.");
  }
});

const describeFile = (mimetype) => {
  if (mimetype.startsWith("image/")) return { type: "image", body: "[Image]" };
  if (mimetype.startsWith("video/")) return { type: "video", body: "[Video]" };
  if (mimetype.startsWith("audio/")) return { type: "audio", body: "[Audio]" };
  return { type: "document", body: "[Document]" };
};

/**
 * POST /api/messages/:contactId/media
 */
router.post("/:contactId/media", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file provided" });

    const { contact } = req;
    const lastInbound = await getLastInbound(contact.id, getScopeUserId(req));
    const ownerId = getThreadOwner(req);
    const config = await resolveReplyConfig(req, ownerId, lastInbound);
    const closed = config?.kind === "web" ? null : assertWindowOpen(lastInbound);
    if (closed) return res.status(403).json(closed);

    const { type, body } = describeFile(req.file.mimetype);
    const caption = type !== "audio" && typeof req.body?.caption === "string" ? req.body.caption.trim().slice(0, 1024) : "";
    const replyTo = await resolveQuote(req);
    const mediaUrl = await uploadFileToServer(req.file.path, "direct", type);

    await deliver(req, res, {
      ownerId,
      category: "service",
      description: `Media (${type}) to ${contact.name || contact.phone_number}`,
      body: caption || body,
      mediaUrl,
      replyTo,
      config,
      send: async (cfg) => {
        const metaMediaId = await uploadMediaToMeta(req.file.path, req.file.mimetype, cfg);
        return metaMediaId
          ? sendMediaById(contact.phone_number, metaMediaId, type, cfg, { replyTo, caption })
          : sendMediaMessage(contact.phone_number, mediaUrl, type, cfg, { replyTo, caption });
      },
    });
  } catch (err) {
    sendError(res, err, "Failed to process and send media file.");
  } finally {
    if (req.file) fs.promises.unlink(req.file.path).catch(() => {});
  }
});

/**
 * DELETE /api/messages/:messageId
 */
router.delete("/:messageId", async (req, res) => {
  try {
    const { messageId } = req.params;
    if (!isValidUuid(messageId)) return res.status(400).json({ error: "Invalid message ID format." });

    const scopeUserId = getScopeUserId(req);
    const result = await db.query(
      `DELETE FROM messages m USING contacts c
       WHERE m.id = $1 AND c.id = m.contact_id
         ${scopeUserId ? `AND ${contactAccessSql("c", "$2::uuid")} AND ${messageAccessSql("m", "$2::uuid")}` : ""}
       RETURNING m.id, m.contact_id, COALESCE(m.user_id, c.user_id) AS owner_id`,
      scopeUserId ? [messageId, scopeUserId] : [messageId]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: "Message not found" });

    invalidateDashboardCache();
    emitToTenant(req.app.get("io"), result.rows[0].owner_id, "message_deleted", { id: messageId, contact_id: result.rows[0].contact_id });
    res.json({ success: true, id: messageId });
  } catch (err) {
    sendError(res, err, "Failed to delete message.");
  }
});

module.exports = router;
