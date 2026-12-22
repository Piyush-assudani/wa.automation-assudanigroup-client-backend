/**
 * /api/v1: lets other software send and read WhatsApp messages with an API key.
 * A key acts as one workspace through one number, and everything it does is saved in
 * the panel like any other message.
 */
const express = require("express");
const router = express.Router();
const rateLimit = require("express-rate-limit");
const db = require("../db");
const { loadSessionUser, getTenantMetaConfig } = require("../middleware/authMiddleware");
const { isValidUuid } = require("../services/tenancy");
const { findKey } = require("../services/apiAccess");
const { deliverMessage } = require("../services/outbound");
const { inspectTemplate } = require("../services/campaignService");
const { getTemplates, sendTextMessage, sendTemplateMessage, sendMediaMessage } = require("../services/metaApi");
const { waitForApiTurn } = require("../services/webPace");
const { getIdempotentResponse, saveIdempotentResponse } = require("../services/idempotency");
const { validateMetaContent } = require("../services/metaPolicyGuard");
const { assertPublicUrl } = require("../services/safeDownload");
const webWhatsApp = require("../services/webWhatsApp");

const DAY_MS = 24 * 60 * 60 * 1000;
const MEDIA_TYPES = ["image", "video", "document", "audio"];

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const handle = (work) => async (req, res) => {
  try {
    await work(req, res);
  } catch (err) {
    if (err.status && err.status < 500) {
      return res.status(err.status).json({ error: { code: err.code || "invalid_request", message: err.message } });
    }
    console.error("❌ API error:", err);
    res.status(500).json({ error: { code: "server_error", message: "Something went wrong. Try again." } });
  }
};

const badKeys = rateLimit({
  windowMs: 15 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
  message: { error: { code: "too_many_requests", message: "Too many requests with a wrong key." } },
});
const perKey = rateLimit({
  windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => req.apiKey.id,
  message: { error: { code: "too_many_requests", message: "This key can make 120 requests a minute. Slow down." } },
});

router.use(async (req, res, next) => {
  try {
    const bearer = String(req.headers.authorization || "").match(/^Bearer (.+)$/)?.[1];
    req.apiKey = await findKey((bearer || req.headers["x-api-key"] || "").trim());
    if (!req.apiKey) {
      return badKeys(req, res, () =>
        res.status(401).json({ error: { code: "invalid_key", message: "The API key is missing, wrong or stopped." } })
      );
    }
    const session = await loadSessionUser({ id: req.apiKey.user_id });
    if (session.error) {
      return res.status(403).json({ error: { code: "workspace_inactive", message: "This workspace is not active." } });
    }
    next();
  } catch (err) {
    console.error("API key check failed:", err.message);
    res.status(503).json({ error: { code: "unavailable", message: "Service is temporarily unavailable. Try again." } });
  }
}, perKey);

/** The key's own number. If it was removed the key stops, instead of switching to another number. */
const loadSender = async (key) => {
  if (key.sender_kind === "company") return null;
  if (!key.channel_id) throw refuse(409, "sender_removed", "The number of this key was removed. Create a new key.");
  try {
    return await getTenantMetaConfig(key.user_id, key.channel_id);
  } catch (err) {
    throw refuse(409, "sender_unavailable", err.message);
  }
};
const senderPhoneId = (config) => config?.phoneId || process.env.WHATSAPP_PHONE_NUMBER_ID || null;

const templateCache = new Map();
const findTemplate = async (config, name, language) => {
  const cacheKey = `${config?.wabaId || "company"}:${name}:${language || ""}`;
  const hit = templateCache.get(cacheKey);
  if (hit && Date.now() - hit.time < 5 * 60 * 1000) return hit.template;
  const template = await inspectTemplate(config, name, language);
  if (templateCache.size > 1000) templateCache.clear();
  if (template.found) templateCache.set(cacheKey, { template, time: Date.now() });
  return template;
};

const text = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const show = (m) => ({
  id: m.id,
  direction: m.direction,
  phone: m.phone_number,
  text: m.message_body,
  media_url: m.media_url || null,
  status: m.direction === "inbound" ? "received" : m.status,
  error: m.error_message || null,
  created_at: m.timestamp,
});

const readPhone = (value) => {
  const digits = String(value || "").replace(/\D/g, "").replace(/^0+/, "");
  const full = digits.length === 10 ? `91${digits}` : digits;
  if (full.length < 11 || full.length > 15) throw refuse(400, "invalid_phone", "`to` must be a phone number with its country code.");
  return full;
};

/** Checks the request against the number's own rules and returns what to send. */
const buildMessage = async (req, config, contact) => {
  const body = req.body || {};
  const isWeb = config?.kind === "web";
  const type = body.type || (body.template ? "template" : body.media_url ? "media" : "text");

  if (type === "template") {
    if (isWeb) throw refuse(400, "not_supported", "Templates work only with keys of official Meta numbers.");
    const name = text(body.template?.name, 512);
    if (!name) throw refuse(400, "invalid_request", "`template.name` is required.");
    let template;
    try {
      template = await findTemplate(config, name, body.template.language);
    } catch (err) {
      throw refuse(424, "meta_unavailable", `Could not read the template from Meta: ${err.message}`);
    }
    if (!template.found || !template.approved) throw refuse(400, "template_not_ready", `The template "${name}" does not exist or is not approved yet.`);
    if (contact.is_opted_out && template.category === "marketing") throw refuse(409, "opted_out", "This person replied STOP, so marketing messages cannot be sent.");
    const params = (Array.isArray(body.template.params) ? body.template.params : []).map((p) => String(p));
    if (params.length !== template.paramCount) throw refuse(400, "invalid_params", `This template needs ${template.paramCount} value(s) in \`template.params\`.`);
    const components = [];
    const mediaUrl = body.media_url ? assertPublicUrl(body.media_url).href : null;
    if (template.headerFormat) {
      if (!mediaUrl) throw refuse(400, "media_required", `This template needs a ${template.headerFormat} in \`media_url\`.`);
      components.push({ type: "header", parameters: [{ type: template.headerFormat, [template.headerFormat]: { link: mediaUrl } }] });
    }
    if (params.length) components.push({ type: "body", parameters: params.map((p) => ({ type: "text", text: p })) });
    return {
      category: template.category || "marketing",
      body: `[Template: ${name}]`,
      templateParams: params.length ? params : null,
      mediaUrl: template.headerFormat ? mediaUrl : null,
      send: (cfg) => sendTemplateMessage(contact.phone_number, name, template.language, components, cfg),
    };
  }

  const words = text(type === "media" ? body.caption : body.text, 4096);
  if (words) {
    const check = validateMetaContent(words, "Message");
    if (!check.compliant) throw refuse(400, "content_blocked", check.error);
  }
  const last = await db.query(
    `SELECT MAX(timestamp) AS at FROM messages
     WHERE contact_id = $1 AND user_id = $2 AND direction = 'inbound' AND sender_phone_number_id IS NOT DISTINCT FROM $3`,
    [contact.id, req.apiKey.user_id, senderPhoneId(config)]
  );
  const open = last.rows[0].at && Date.now() - new Date(last.rows[0].at).getTime() < DAY_MS;
  if (!isWeb && !open) {
    throw refuse(409, "window_closed", "This person has not written in the last 24 hours. Send an approved template instead.");
  }
  if (isWeb && !open && contact.is_opted_out) throw refuse(409, "opted_out", "This person replied STOP.");
  if (isWeb) {
    const blocked = await webWhatsApp.sendingBlocked(config);
    if (blocked) throw refuse(409, "sender_not_ready", blocked);
    if (!(await waitForApiTurn(config.channelId))) {
      throw refuse(429, "too_fast", "Too many messages are waiting for this WhatsApp Web number. Send one about every 10 seconds.");
    }
  }

  if (type === "media") {
    const mediaType = MEDIA_TYPES.includes(body.media_type) ? body.media_type : "image";
    if (!body.media_url) throw refuse(400, "invalid_request", "`media_url` is required.");
    let url;
    try {
      url = assertPublicUrl(body.media_url).href;
    } catch (err) {
      throw refuse(400, "invalid_media_url", err.message);
    }
    return {
      category: "service", body: words || `[${mediaType[0].toUpperCase()}${mediaType.slice(1)}]`, mediaUrl: url,
      send: (cfg) => sendMediaMessage(contact.phone_number, url, mediaType, cfg, { caption: words }),
    };
  }
  if (type !== "text") throw refuse(400, "invalid_request", "`type` must be text, media or template.");
  if (!words) throw refuse(400, "invalid_request", "`text` is required.");
  return { category: "service", body: words, send: (cfg) => sendTextMessage(contact.phone_number, words, cfg) };
};

/** GET /api/v1/me: which workspace and number this key uses. */
router.get("/me", handle(async (req, res) => {
  const config = await loadSender(req.apiKey);
  const user = (await db.query("SELECT username, wallet_balance FROM public.users WHERE id = $1", [req.apiKey.user_id])).rows[0];
  const isWeb = config?.kind === "web";
  res.json({
    workspace: user.username,
    key_name: req.apiKey.name,
    sender: {
      type: isWeb ? "whatsapp_web" : "meta_api",
      phone: config?.displayPhone || process.env.COMPANY_WHATSAPP_NUMBER || null,
      connected: isWeb ? webWhatsApp.isConnected(config.channelId) : true,
    },
    wallet_balance: Number(user.wallet_balance || 0),
  });
}));

// Requests being answered now, so the same Idempotency-Key cannot send twice at once
const inFlight = new Set();

/** POST /api/v1/messages */
router.post("/messages", handle(async (req, res) => {
  const { apiKey } = req;
  const reference = text(req.headers["idempotency-key"] || req.body?.reference, 200);
  const idempotencyKey = reference ? `api:${apiKey.id}:${reference}` : null;
  if (idempotencyKey) {
    if (inFlight.has(idempotencyKey)) throw refuse(409, "in_progress", "This message is already being sent.");
    inFlight.add(idempotencyKey);
  }
  try {
    if (idempotencyKey) {
      const earlier = await getIdempotentResponse(idempotencyKey, apiKey.user_id, "/api/v1/messages");
      if (earlier) return res.status(earlier.status).json(earlier.body);
    }
    const phone = readPhone(req.body?.to);
    const config = await loadSender(apiKey);
    const contact = (await db.query(
      `WITH added AS (
         INSERT INTO contacts (phone_number, name, user_id) VALUES ($1, $2, $3)
         ON CONFLICT (phone_number) DO NOTHING RETURNING *
       ) SELECT * FROM added UNION ALL SELECT * FROM contacts WHERE phone_number = $1 LIMIT 1`,
      [phone, text(req.body?.name, 255) || null, apiKey.user_id]
    )).rows[0];

    const message = await buildMessage(req, config, contact);
    const result = await deliverMessage(req.app.get("io"), {
      ...message, contact, config, ownerId: apiKey.user_id, payerId: apiKey.user_id, apiKeyId: apiKey.id,
      description: `API (${apiKey.name}) to ${phone}`,
    });
    const ok = result.status === 201;
    const reply = ok
      ? show({ ...result.body, phone_number: phone })
      : {
          error: {
            code: result.status === 402 ? "low_balance" : result.body.uncertain ? "not_confirmed" : "send_failed",
            message: result.body.details || result.body.error,
          },
        };
    // "Not confirmed" is remembered too: repeating it could send the message twice
    if (idempotencyKey && (ok || result.body.uncertain)) {
      await saveIdempotentResponse(idempotencyKey, apiKey.user_id, "/api/v1/messages", result.status, reply);
    }
    res.status(result.status).json(reply);
  } finally {
    if (idempotencyKey) inFlight.delete(idempotencyKey);
  }
}));

/** GET /api/v1/messages?direction=inbound&phone=&since=&limit= : this key's number only, oldest first. */
router.get("/messages", handle(async (req, res) => {
  const config = await loadSender(req.apiKey);
  const params = [req.apiKey.user_id, senderPhoneId(config)];
  const where = ["m.user_id = $1", "m.sender_phone_number_id = $2"];
  const { direction, phone, since } = req.query;
  if (direction) {
    if (!["inbound", "outbound"].includes(direction)) throw refuse(400, "invalid_request", "`direction` must be inbound or outbound.");
    where.push(`m.direction = $${params.push(direction)}`);
  }
  if (phone) where.push(`c.phone_number = $${params.push(readPhone(phone))}`);
  if (since) {
    const at = new Date(since);
    if (Number.isNaN(at.getTime())) throw refuse(400, "invalid_request", "`since` must be a date and time.");
    where.push(`m.timestamp > $${params.push(at.toISOString())}`);
  }
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  // With `since` the oldest come first, so nothing is skipped while catching up
  const result = await db.query(
    `SELECT m.*, c.phone_number FROM messages m JOIN contacts c ON c.id = m.contact_id
     WHERE ${where.join(" AND ")} ORDER BY m.timestamp ${since ? "ASC" : "DESC"}, m.id LIMIT ${limit}`,
    params
  );
  const rows = since ? result.rows : result.rows.reverse();
  res.json({ messages: rows.map(show) });
}));

/** GET /api/v1/messages/:id */
router.get("/messages/:id", handle(async (req, res) => {
  if (!isValidUuid(req.params.id)) throw refuse(400, "invalid_request", "The message ID is not valid.");
  const config = await loadSender(req.apiKey);
  const result = await db.query(
    `SELECT m.*, c.phone_number FROM messages m JOIN contacts c ON c.id = m.contact_id
     WHERE m.id = $1 AND m.user_id = $2 AND m.sender_phone_number_id = $3`,
    [req.params.id, req.apiKey.user_id, senderPhoneId(config)]
  );
  if (!result.rows[0]) throw refuse(404, "not_found", "Message not found.");
  res.json(show(result.rows[0]));
}));

/** GET /api/v1/templates */
router.get("/templates", handle(async (req, res) => {
  const config = await loadSender(req.apiKey);
  if (config?.kind === "web") return res.json({ templates: [] });
  let list;
  try {
    list = await getTemplates(config);
  } catch (err) {
    throw refuse(424, "meta_unavailable", err.message);
  }
  res.json({
    templates: list.filter((t) => ["APPROVED", "ACTIVE"].includes(t.status)).map((t) => ({
      name: t.name, language: t.language, category: t.category,
      text: t.components?.find((c) => c.type === "BODY")?.text || "",
    })),
  });
}));

router.use((req, res) => res.status(404).json({ error: { code: "not_found", message: "This address does not exist." } }));

module.exports = router;
