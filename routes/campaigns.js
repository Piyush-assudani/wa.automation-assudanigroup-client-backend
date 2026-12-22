const express = require("express");
const router = express.Router();
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const path = require("path");
const multer = require("multer");
const xlsx = require("xlsx");
const db = require("../db");
const {
  processCampaign,
  sendCampaignMessage,
  createSendContext,
  reserveCampaign,
  releaseCampaign,
  pauseCampaign,
  isCampaignActive,
  isCampaignBusy,
} = require("../services/campaignProcessor");
const {
  listIdsSql,
  remainingSql,
  messagedElsewhereSql,
  fetchRemainingContacts,
  inspectTemplate,
  buildMessages,
  resolveSender,
  resolveCampaignSender,
  checkWallet,
} = require("../services/campaignService");
const { uploadFileToServer } = require("../services/localStorageService");
const { getIdempotentResponse, saveIdempotentResponse } = require("../services/idempotency");
const { validateCampaignGuardrails, validateMetaContent } = require("../services/metaPolicyGuard");
const { uploadMediaToMeta } = require("../services/metaApi");
const { authenticate } = require("../middleware/authMiddleware");
const { isValidUuid, isMasterAdmin, getScopeUserId, getOwnerUserId, loadOwned } = require("../services/tenancy");
const { emitToTenant } = require("../services/realtime");
const { isReplySql, replyCountsSql } = require("../services/campaignReplies");

router.use(authenticate);

const uploadMedia = multer({
  storage: multer.diskStorage({
    destination: os.tmpdir(),
    filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: 64 * 1024 * 1024 }, // 64MB limit for video/image promo assets
});

const isTrue = (value) => ["true", "1"].includes(String(value).toLowerCase());
const positiveInt = (value) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const publicUrl = (url) => {
  const base = (process.env.BASE_URL || process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
  return base && url ? url.replace(/http:\/\/localhost:\d+/g, base) : url;
};

const sendError = (res, err, fallback) => {
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  console.error(`❌ ${fallback}`, err);
  return res.status(500).json({ error: fallback });
};

/** Every /:id route goes through this: the campaign must exist in the caller's workspace. */
router.param("id", async (req, res, next, id) => {
  if (!isValidUuid(id)) return res.status(400).json({ error: "Invalid campaign ID format." });
  try {
    req.campaign = await loadOwned(db, "campaigns", id, getScopeUserId(req));
    if (!req.campaign) return res.status(404).json({ error: "Campaign not found" });
    next();
  } catch (err) {
    sendError(res, err, "Failed to load campaign.");
  }
});

// Launch requests in progress, so a double click cannot start the same campaign twice
const launchesInFlight = new Set();

/**
 * POST /api/campaigns
 * Launch or schedule a broadcast across one or more contact lists
 */
router.post("/", uploadMedia.single("mediaFile"), async (req, res) => {
  const idempotencyKey = req.headers["idempotency-key"];
  const flightKey = idempotencyKey ? `${req.user.id}:${idempotencyKey}` : null;
  let holdsFlight = false;
  try {
    if (idempotencyKey) {
      const cached = await getIdempotentResponse(idempotencyKey, req.user.id, "/api/campaigns");
      if (cached) return res.status(cached.status).json(cached.body);
      if (launchesInFlight.has(flightKey)) {
        return res.status(409).json({ error: "This campaign is already being launched." });
      }
      launchesInFlight.add(flightKey);
      holdsFlight = true;
    }

    const { language_code, contact_list_ids, scheduled_at, sender_channel_id } = req.body || {};
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const templateName = typeof req.body?.template_name === "string" ? req.body.template_name.trim() : "";

    if (!name) return res.status(400).json({ error: "Campaign name is required." });
    if (!templateName) return res.status(400).json({ error: "Template name is required." });
    if (!contact_list_ids) return res.status(400).json({ error: "At least one contact list must be selected." });

    let requestedLists;
    try {
      requestedLists = typeof contact_list_ids === "string" ? JSON.parse(contact_list_ids) : contact_list_ids;
    } catch (e) {
      requestedLists = contact_list_ids;
    }
    const listIds = [...new Set([].concat(requestedLists))].filter(isValidUuid);
    if (listIds.length === 0) return res.status(400).json({ error: "No valid contact lists were selected." });

    const nameCheck = validateMetaContent(name, "Campaign Name");
    if (!nameCheck.compliant) return res.status(400).json({ error: nameCheck.error });

    // A bad or past date must never turn into an immediate blast
    let scheduledFor = null;
    if (scheduled_at) {
      scheduledFor = new Date(scheduled_at);
      if (Number.isNaN(scheduledFor.getTime())) return res.status(400).json({ error: "The schedule date is not valid." });
      if (scheduledFor.getTime() <= Date.now()) {
        return res.status(400).json({ error: "The schedule time has already passed. Pick a future time or send now." });
      }
    }

    const tenantId = getOwnerUserId(req);
    const scopeUserId = getScopeUserId(req);
    const owned = await db.query(
      `SELECT id FROM public.contact_lists WHERE id = ANY($1::uuid[]) ${scopeUserId ? "AND user_id = $2" : ""}`,
      scopeUserId ? [listIds, scopeUserId] : [listIds]
    );
    if (owned.rows.length !== listIds.length) {
      return res.status(400).json({ error: "One or more selected contact lists are no longer available." });
    }

    // Sender first: templates and uploaded media belong to the sending WhatsApp account
    const sender = await resolveSender(tenantId, sender_channel_id || null);

    let template = null;
    try {
      template = await inspectTemplate(sender.config, templateName, language_code);
    } catch (err) {
      console.warn("Could not fetch templates to check params:", err.message);
    }
    if (template?.found && !template.approved) {
      return res.status(400).json({
        error: `Template "${templateName}" is not approved by Meta yet (status: ${template.status}). Choose an approved template.`,
      });
    }
    const headerFormat = template?.headerFormat || null;
    const languageCode = template?.language || language_code || "en_US";
    const category = template?.category || "marketing";

    const incomingUrl = req.body.media_url || req.body.existing_media_url || null;
    let mediaId = req.body.media_id || null;
    let mediaUrl = publicUrl(incomingUrl);
    let mediaType = mediaId || mediaUrl ? req.body.media_type || headerFormat || "image" : null;

    if (headerFormat && !req.file && !incomingUrl && !mediaId) {
      return res.status(400).json({
        error: `Template "${templateName}" requires a ${headerFormat} header. Please attach a ${headerFormat} file or select from Media Gallery before launching.`,
      });
    }

    // Audience
    const skipAlreadySent = isTrue(req.body.skip_already_sent);
    const batchSize = positiveInt(req.body.batch_size);
    const maxFailures = positiveInt(req.body.max_consecutive_failures) || 3;

    const audience = await db.query(
      `SELECT ct.id, ct.phone_number, ct.name, ct.city
       FROM (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS id, $2::uuid AS user_id) c, public.contacts ct
       WHERE ct.id IN (SELECT contact_id FROM public.contact_list_members WHERE list_id = ANY($1::uuid[]))
         AND COALESCE(ct.is_opted_out, false) = false
         AND NOT ($3::boolean AND ${messagedElsewhereSql("c", "ct")})
       ORDER BY ct.id ASC`,
      [listIds, tenantId, skipAlreadySent]
    );
    if (audience.rows.length === 0) {
      return res.status(400).json({
        error: skipAlreadySent
          ? "All contacts in the selected list(s) have already received a message or opted out."
          : "Selected contact lists have no eligible recipients or are empty.",
      });
    }
    const recipients = batchSize ? audience.rows.slice(0, batchSize) : audience.rows;

    const guard = validateCampaignGuardrails(recipients.length);
    if (!guard.allowed) return res.status(400).json({ error: guard.error });

    const walletError = await checkWallet(tenantId, recipients.length, category);
    if (walletError) return res.status(402).json(walletError);

    // Upload last, once everything else is known to be valid
    if (req.file && (!template?.found || headerFormat)) {
      mediaType = req.file.mimetype.startsWith("image/")
        ? "image"
        : req.file.mimetype.startsWith("video/")
          ? "video"
          : "document";
      if (headerFormat && mediaType !== headerFormat) {
        return res.status(400).json({
          error: `Template "${templateName}" requires a ${headerFormat} header, but a ${mediaType} file was uploaded.`,
        });
      }
      mediaId = await uploadMediaToMeta(req.file.path, req.file.mimetype, sender.config);
      if (!mediaId) return res.status(502).json({ error: "Failed to upload media to WhatsApp Meta API." });
      try {
        mediaUrl = await uploadFileToServer(req.file.path, "campaigns", mediaType);
        await db.query(
          `INSERT INTO media_assets (user_id, original_name, media_url, meta_media_id, resource_type)
           VALUES ($1, $2, $3, $4, $5)`,
          [tenantId, req.file.originalname.slice(0, 255), mediaUrl, mediaId, mediaType]
        );
      } catch (uploadErr) {
        console.warn("Media library copy skipped, proceeding with Meta ID:", uploadErr.message);
      }
    }

    const inserted = await db.query(
      `INSERT INTO campaigns (
         name, template_name, contact_list_id, contact_list_ids, media_id, media_type, media_url, total_sent,
         user_id, scheduled_at, status, sender_channel_id, sender_phone_number_id, sender_phone_number,
         sender_name, language_code, template_category, batch_size, skip_already_sent, max_consecutive_failures
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
       RETURNING *`,
      [
        name.slice(0, 255), templateName, listIds[0], listIds, mediaId, mediaType, mediaUrl,
        tenantId, scheduledFor ? scheduledFor.toISOString() : null, scheduledFor ? "scheduled" : "in_progress",
        sender.channelId, sender.phoneId, sender.phone, sender.name, languageCode, category,
        batchSize, skipAlreadySent, maxFailures,
      ]
    );
    const campaign = inserted.rows[0];
    const leftover = audience.rows.length - recipients.length;
    const listed = await db.query(
      "SELECT COUNT(DISTINCT contact_id)::int AS n FROM public.contact_list_members WHERE list_id = ANY($1::uuid[])",
      [listIds]
    );
    // Say it when the list is longer than the audience, so nobody wonders where the rest went
    const skipped = Math.max(0, listed.rows[0].n - audience.rows.length);
    const people = `${recipients.length} ${recipients.length === 1 ? "person" : "people"}`;
    const skippedNote = skipped > 0
      ? ` ${skipped} skipped: ${skipAlreadySent ? "already messaged before, or opted out" : "opted out"}.`
      : "";

    const responseBody = {
      message: scheduledFor
        ? `Campaign scheduled for ${scheduledFor.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })} IST for ${people}.${skippedNote}`
        : leftover > 0
          ? `Campaign started for batch of ${recipients.length} (${leftover} remaining for later).${skippedNote}`
          : `Campaign started for ${people}.${skippedNote}`,
      campaign: {
        id: campaign.id,
        name: campaign.name,
        template_name: campaign.template_name,
        total_recipients: recipients.length,
        total_eligible: audience.rows.length,
        remaining_after_batch: leftover,
        skipped,
        scheduled_at: campaign.scheduled_at,
        status: campaign.status,
        created_at: campaign.created_at,
      },
    };
    if (idempotencyKey) {
      await saveIdempotentResponse(idempotencyKey, req.user.id, "/api/campaigns", 201, responseBody);
    }

    if (!scheduledFor) {
      processCampaign(
        buildMessages(recipients, template?.paramCount || 0),
        campaign.id, templateName, languageCode, req.app.get("io"),
        mediaId, mediaType, mediaUrl, sender.config, sender.phoneId, sender.phone,
        { maxConsecutiveFailures: maxFailures }
      ).catch((err) => console.error("❌ Background campaign processing error:", err.message));
    }

    res.status(201).json(responseBody);
  } catch (err) {
    sendError(res, err, "Failed to create and dispatch campaign.");
  } finally {
    if (holdsFlight) launchesInFlight.delete(flightKey);
    if (req.file) fs.promises.unlink(req.file.path).catch(() => {});
  }
});

/**
 * GET /api/campaigns
 * List campaigns with aggregate delivery metrics (scoped to active tenant)
 */
router.get("/", async (req, res) => {
  try {
    const scopeUserId = getScopeUserId(req);
    const result = await db.query(
      `SELECT
        c.*,
        u.username as client_username,
        COALESCE(rp.reply_count, 0) as reply_count,
        COALESCE(rp.unread_reply_count, 0) as unread_reply_count,
        COALESCE(ms.total_messages, 0) as total_messages,
        COALESCE(ms.total_delivered, 0) as total_delivered,
        COALESCE(ms.total_read, 0) as total_read,
        COALESCE(ms.total_failed, 0) as total_failed,
        COALESCE(aud.total_recipients, 0) as total_recipients,
        COALESCE(aud.remaining_count, 0) as remaining_count
      FROM public.campaigns c
      LEFT JOIN public.users u ON c.user_id = u.id
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*) as total_messages,
          COUNT(*) FILTER (WHERE status = 'delivered') as total_delivered,
          COUNT(*) FILTER (WHERE status = 'read') as total_read,
          COUNT(*) FILTER (WHERE status = 'failed') as total_failed
        FROM public.messages m
        WHERE m.campaign_id = c.id
      ) ms ON true
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*) as total_recipients,
          COUNT(*) FILTER (WHERE ${remainingSql("c", "ct")})::int as remaining_count
        FROM public.contacts ct
        WHERE ct.id IN (
          SELECT clm.contact_id FROM public.contact_list_members clm WHERE clm.list_id = ANY(${listIdsSql("c")})
        )
      ) aud ON true
      LEFT JOIN LATERAL (${replyCountsSql("c")}) rp ON true
      ${scopeUserId ? "WHERE c.user_id = $1" : ""}
      ORDER BY c.created_at DESC`,
      scopeUserId ? [scopeUserId] : []
    );
    res.json(
      result.rows.map((c) => ({
        ...c,
        is_running: isCampaignActive(c.id) || c.status === "in_progress",
        media_url: publicUrl(c.media_url),
      }))
    );
  } catch (err) {
    sendError(res, err, "Failed to list campaigns.");
  }
});

/**
 * GET /api/campaigns/:id
 */
router.get("/:id", async (req, res) => {
  try {
    const { campaign } = req;
    const [stats, senders, audience, replies] = await Promise.all([
      db.query("SELECT status, COUNT(*) as count FROM messages WHERE campaign_id = $1 GROUP BY status", [campaign.id]),
      db.query(
        `SELECT
          COALESCE(m.sender_phone_number, c.sender_phone_number, 'Default Channel') as sender_phone_number,
          COALESCE(m.sender_phone_number_id, c.sender_phone_number_id, 'default') as sender_phone_number_id,
          COALESCE(c.sender_name, 'WhatsApp Channel') as sender_name,
          COUNT(*) as total_messages,
          COUNT(*) FILTER (WHERE m.status IN ('sent', 'delivered', 'read')) as total_successful,
          COUNT(*) FILTER (WHERE m.status = 'delivered') as delivered_count,
          COUNT(*) FILTER (WHERE m.status = 'read') as read_count,
          COUNT(*) FILTER (WHERE m.status = 'sent') as sent_count,
          COUNT(*) FILTER (WHERE m.status = 'failed') as failed_count
         FROM messages m
         JOIN campaigns c ON m.campaign_id = c.id
         WHERE m.campaign_id = $1
         GROUP BY 1, 2, 3
         ORDER BY total_messages DESC`,
        [campaign.id]
      ),
      db.query(
        `SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE EXISTS (
            SELECT 1 FROM messages m
            WHERE m.campaign_id = c.id AND m.contact_id = ct.id AND m.status IN ('sent', 'delivered', 'read')
          ))::int AS already_sent,
          COUNT(*) FILTER (WHERE ${remainingSql("c", "ct")})::int AS remaining,
          COUNT(*) FILTER (WHERE ${remainingSql("c", "ct", { includeFailed: false })})::int AS never_attempted
         FROM campaigns c
         JOIN contacts ct ON ct.id IN (
           SELECT clm.contact_id FROM contact_list_members clm WHERE clm.list_id = ANY(${listIdsSql("c")})
         )
         WHERE c.id = $1`,
        [campaign.id]
      ),
      db.query(`SELECT rp.* FROM campaigns c CROSS JOIN LATERAL (${replyCountsSql("c")}) rp WHERE c.id = $1`, [campaign.id]),
    ]);

    const counts = audience.rows[0] || { total: 0, already_sent: 0, remaining: 0, never_attempted: 0 };
    res.json({
      ...campaign,
      media_url: publicUrl(campaign.media_url),
      is_running: isCampaignActive(campaign.id) || campaign.status === "in_progress",
      stats: stats.rows,
      ...replies.rows[0],
      sender_breakdown: senders.rows,
      total_in_list: counts.total,
      already_sent_count: counts.already_sent,
      retryable_failed_count: counts.remaining - counts.never_attempted,
      never_attempted_count: counts.never_attempted,
      unsent_count: counts.remaining,
    });
  } catch (err) {
    sendError(res, err, "Failed to fetch campaign details.");
  }
});

/**
 * GET /api/campaigns/:id/recipients
 */
router.get("/:id/recipients", async (req, res) => {
  try {
    const result = await db.query(
      `SELECT m.id, m.contact_id, m.meta_message_id, rep.message_body AS reply_body, rep.timestamp AS replied_at,
              c.phone_number, c.name, m.status, m.timestamp, m.error_message,
              COALESCE(m.sender_phone_number, 'Default') as sender_phone_number,
              m.sender_phone_number_id
       FROM messages m
       JOIN contacts c ON m.contact_id = c.id
       JOIN campaigns cp ON cp.id = m.campaign_id
       LEFT JOIN LATERAL (
         SELECT r.message_body, r.timestamp FROM messages r
         WHERE m.status <> 'failed' AND ${isReplySql("r", "m", "cp")}
         ORDER BY r.timestamp LIMIT 1
       ) rep ON true
       WHERE m.campaign_id = $1
       ORDER BY m.timestamp DESC`,
      [req.campaign.id]
    );
    res.json(result.rows);
  } catch (err) {
    sendError(res, err, "Failed to fetch campaign recipient list.");
  }
});

/**
 * DELETE /api/campaigns/:id
 * Removes the campaign. Its messages stay in each customer's chat history.
 */
router.delete("/:id", async (req, res) => {
  const { campaign } = req;
  if (isCampaignBusy(campaign.id)) {
    return res.status(409).json({ error: "This campaign is still sending. Pause it first, then delete it." });
  }
  const client = await db.getClient();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE messages SET user_id = COALESCE(user_id, $2) WHERE campaign_id = $1", [
      campaign.id,
      campaign.user_id,
    ]);
    await client.query("DELETE FROM campaigns WHERE id = $1", [campaign.id]);
    await client.query("COMMIT");
    res.json({ message: "Campaign deleted successfully" });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    sendError(res, err, "Failed to delete campaign.");
  } finally {
    client.release();
  }
});

const errorLike = (...parts) =>
  `(${parts.map((p) => `LOWER(COALESCE(m.error_message, '')) LIKE '%${p}%'`).join(" OR ")})`;
const FAILURE_FILTERS = {
  "not-on-whatsapp": errorLike("undeliverable", "not on whatsapp"),
  "spam-filtered": errorLike("ecosystem", "spam", "re-engagement"),
  "rate-limit": errorLike("rate limit", "throughput", "tier"),
  "template-mismatch": errorLike("header", "parameter", "template"),
};
FAILURE_FILTERS["other-failed"] = `NOT (${Object.values(FAILURE_FILTERS).join(" OR ")})`;

/**
 * POST /api/campaigns/:id/retry
 * One message (`message_id`) is retried in place. Anything wider becomes a new campaign.
 */
router.post("/:id/retry", async (req, res) => {
  try {
    const { campaign } = req;
    const { category, message_id, message_ids } = req.body || {};

    let filter = "";
    const params = [campaign.id];
    if (message_id) {
      if (!isValidUuid(message_id)) return res.status(400).json({ error: "Invalid message ID format." });
      filter = "AND m.id = $2";
      params.push(message_id);
    } else if (Array.isArray(message_ids) && message_ids.length > 0) {
      const validIds = message_ids.filter(isValidUuid);
      if (validIds.length === 0) return res.status(400).json({ error: "No valid recipients were selected." });
      filter = "AND m.id = ANY($2::uuid[])";
      params.push(validIds);
    } else if (category && !["all", "failed"].includes(category)) {
      if (!FAILURE_FILTERS[category]) return res.status(400).json({ error: "Unknown failure category." });
      filter = `AND ${FAILURE_FILTERS[category]}`;
    }

    // One row per person, leaving out anyone who opted out or who has already
    // received this template since the failure (for example through an earlier retry).
    const failed = await db.query(
      `SELECT DISTINCT ON (m.contact_id) m.id, m.contact_id, ct.phone_number, ct.name, ct.city
       FROM messages m
       JOIN campaigns c ON c.id = m.campaign_id
       JOIN contacts ct ON ct.id = m.contact_id
       WHERE m.campaign_id = $1 AND m.status = 'failed' ${filter}
         AND COALESCE(ct.is_opted_out, false) = false
         AND NOT EXISTS (
           SELECT 1 FROM messages ok
           JOIN campaigns okc ON okc.id = ok.campaign_id
           WHERE ok.contact_id = m.contact_id
             AND ok.status IN ('sent', 'delivered', 'read')
             AND (ok.campaign_id = c.id OR (
               okc.template_name = c.template_name
               AND okc.user_id IS NOT DISTINCT FROM c.user_id
               AND ok.timestamp >= m.timestamp
             ))
         )
       ORDER BY m.contact_id, m.timestamp DESC`,
      params
    );
    const toRetry = failed.rows;
    if (toRetry.length === 0) {
      return res.json({
        success: true,
        message: "Nobody left to retry: matching recipients have already received this message or opted out.",
        retried: 0,
        successful: 0,
        failed: 0,
      });
    }

    const sender = await resolveCampaignSender(campaign);
    let template = null;
    try {
      template = await inspectTemplate(sender.config, campaign.template_name, campaign.language_code);
    } catch (e) {
      return res.status(502).json({ error: `Could not read the template from Meta: ${e.message}` });
    }
    const languageCode = template.language || campaign.language_code || "en_US";
    const messageCategory = template.category || campaign.template_category || "marketing";
    const mediaType = template.headerFormat || campaign.media_type;
    const io = req.app.get("io");
    const messages = buildMessages(toRetry, template.paramCount);

    const walletError = await checkWallet(campaign.user_id, toRetry.length, messageCategory);
    if (walletError) return res.status(402).json(walletError);

    if (message_id) {
      if (!reserveCampaign(campaign.id)) {
        return res.status(409).json({ error: "This campaign is still sending. Try again when it has finished." });
      }
      try {
        const ctx = createSendContext(campaign, {
          languageCode, io, mediaId: campaign.media_id, mediaType, mediaUrl: campaign.media_url,
          config: sender.config, senderPhoneId: sender.phoneId, senderPhone: sender.phone, category: messageCategory,
        });
        const { outcome, result, error } = await sendCampaignMessage(ctx, messages[0], toRetry[0].id);
        if (outcome === "no_funds") return res.status(402).json({ error });
        const ok = outcome === "sent";
        return res.json({
          success: ok,
          message: ok ? "Message sent successfully." : `Retry failed: ${result?.error || "recipient opted out"}`,
          retried: 1,
          successful: ok ? 1 : 0,
          failed: ok ? 0 : 1,
        });
      } finally {
        releaseCampaign(campaign.id);
      }
    }

    const time = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
    const suffix = ` (Retry, ${time})`;
    const newName = campaign.name.slice(0, 255 - suffix.length) + suffix;

    const client = await db.getClient();
    let newCampaign;
    try {
      await client.query("BEGIN");
      const list = await client.query("INSERT INTO contact_lists (name, user_id) VALUES ($1, $2) RETURNING id", [
        `${campaign.name.slice(0, 200)} - Failed Recipients (${toRetry.length})`,
        campaign.user_id,
      ]);
      await client.query(
        `INSERT INTO contact_list_members (list_id, contact_id)
         SELECT $1, UNNEST($2::uuid[]) ON CONFLICT DO NOTHING`,
        [list.rows[0].id, toRetry.map((m) => m.contact_id)]
      );
      const created = await client.query(
        `INSERT INTO campaigns (
           name, template_name, contact_list_id, contact_list_ids, media_id, media_type, media_url, total_sent,
           user_id, status, sender_channel_id, sender_phone_number_id, sender_phone_number, sender_name,
           language_code, template_category, max_consecutive_failures
         ) VALUES ($1, $2, $3, ARRAY[$3::uuid], $4, $5, $6, 0, $7, 'in_progress', $8, $9, $10, $11, $12, $13, $14)
         RETURNING *`,
        [
          newName, campaign.template_name, list.rows[0].id, campaign.media_id, mediaType, campaign.media_url,
          campaign.user_id, sender.channelId, sender.phoneId, sender.phone, sender.name, languageCode,
          messageCategory, campaign.max_consecutive_failures || 3,
        ]
      );
      newCampaign = created.rows[0];
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    processCampaign(
      messages, newCampaign.id, newCampaign.template_name, languageCode, io,
      newCampaign.media_id, newCampaign.media_type, newCampaign.media_url,
      sender.config, sender.phoneId, sender.phone,
      { maxConsecutiveFailures: newCampaign.max_consecutive_failures }
    ).catch((err) => console.error("❌ Background retry campaign processing error:", err.message));

    return res.json({
      success: true,
      message: `Created new retry campaign "${newCampaign.name}" with ${toRetry.length} failed recipients.`,
      new_campaign_id: newCampaign.id,
      new_campaign: newCampaign,
      retried: toRetry.length,
    });
  } catch (err) {
    sendError(res, err, "Failed to retry campaign messages.");
  }
});

/**
 * POST /api/campaigns/:id/resume
 * Continues with everyone who has not received this campaign yet
 */
router.post("/:id/resume", async (req, res) => {
  const { campaign } = req;
  // Reserved before the first await, so two clicks cannot both start sending
  if (!reserveCampaign(campaign.id)) {
    return res.status(409).json({
      error: isCampaignActive(campaign.id)
        ? "Campaign is already actively running."
        : "The campaign is still finishing its last message. Try again in a few seconds.",
    });
  }
  let handedOver = false;
  try {
    const batchSize = positiveInt(req.body?.batch_size);
    const maxFailures = positiveInt(req.body?.max_consecutive_failures) || campaign.max_consecutive_failures || 3;

    if (!campaign.contact_list_id && !campaign.contact_list_ids?.length) {
      return res.status(400).json({ error: "Campaign does not have an associated contact list to resume." });
    }

    const remaining = await fetchRemainingContacts(campaign.id, { includeFailed: req.body?.include_failed !== false });
    if (remaining.length === 0) {
      await db.query("UPDATE campaigns SET status = 'completed' WHERE id = $1", [campaign.id]);
      return res.json({
        success: true,
        message: "All eligible recipients in this list have already been sent to.",
        resumed_count: 0,
        remaining_after_batch: 0,
      });
    }

    const batch = batchSize ? remaining.slice(0, batchSize) : remaining;
    const guard = validateCampaignGuardrails(batch.length);
    if (!guard.allowed) return res.status(400).json({ error: guard.error });

    const sender = await resolveCampaignSender(campaign);
    let template;
    try {
      template = await inspectTemplate(sender.config, campaign.template_name, campaign.language_code);
    } catch (e) {
      return res.status(502).json({ error: `Could not read the template from Meta: ${e.message}` });
    }
    const category = template.category || campaign.template_category || "marketing";
    const walletError = await checkWallet(campaign.user_id, batch.length, category);
    if (walletError) return res.status(402).json(walletError);
    await db.query("UPDATE campaigns SET template_category = $1 WHERE id = $2", [category, campaign.id]);

    handedOver = true;
    processCampaign(
      buildMessages(batch, template.paramCount), campaign.id, campaign.template_name,
      template.language || campaign.language_code || "en_US", req.app.get("io"),
      campaign.media_id, campaign.media_type, campaign.media_url,
      sender.config, sender.phoneId, sender.phone, { maxConsecutiveFailures: maxFailures }
    ).catch((err) => console.error("❌ Background resume campaign processing error:", err.message));

    const left = remaining.length - batch.length;
    return res.json({
      success: true,
      message:
        left > 0
          ? `Resumed batch of ${batch.length} recipient(s) for "${campaign.name}" (${left} more remaining after this batch).`
          : `Resumed campaign "${campaign.name}" for ${batch.length} remaining recipient(s).`,
      resumed_count: batch.length,
      total_remaining_before: remaining.length,
      remaining_after_batch: left,
    });
  } catch (err) {
    sendError(res, err, "Failed to resume campaign.");
  } finally {
    if (!handedOver) releaseCampaign(campaign.id);
  }
});

/**
 * POST /api/campaigns/:id/pause
 */
router.post("/:id/pause", async (req, res) => {
  try {
    const { campaign } = req;
    pauseCampaign(campaign.id);
    const updated = await db.query(
      `UPDATE campaigns SET status = 'paused'
       WHERE id = $1 AND status IN ('in_progress', 'processing', 'scheduled', 'paused') RETURNING id`,
      [campaign.id]
    );
    if (updated.rows.length === 0) {
      return res.status(409).json({ error: "Only a running or scheduled campaign can be paused." });
    }
    emitToTenant(req.app.get("io"), campaign.user_id, "campaign_status_changed", { campaignId: campaign.id, status: "paused" });
    return res.json({ success: true, message: "Campaign paused successfully." });
  } catch (err) {
    sendError(res, err, "Failed to pause campaign.");
  }
});

/**
 * GET /api/campaigns/:id/export
 * Recipient delivery report as Excel, for administrators only
 */
router.get("/:id/export", async (req, res) => {
  try {
    if (!isMasterAdmin(req.user) && req.user.role !== "admin") {
      return res.status(403).json({ error: "Access denied. Only Administrators can export campaign data to Excel." });
    }
    const { campaign } = req;
    const result = await db.query(
      `SELECT m.id, c.name, c.phone_number, m.status, m.error_message, m.timestamp,
              COALESCE(m.sender_phone_number, $2::text, 'Default') as sender_phone_number,
              COALESCE(m.sender_phone_number_id, $3::text, '') as sender_phone_number_id
       FROM messages m
       JOIN contacts c ON m.contact_id = c.id
       JOIN campaigns cp ON cp.id = m.campaign_id
       LEFT JOIN LATERAL (
         SELECT r.message_body, r.timestamp FROM messages r
         WHERE m.status <> 'failed' AND ${isReplySql("r", "m", "cp")}
         ORDER BY r.timestamp LIMIT 1
       ) rep ON true
       WHERE m.campaign_id = $1
       ORDER BY m.timestamp DESC`,
      [campaign.id, campaign.sender_phone_number, campaign.sender_phone_number_id]
    );

    const rows = result.rows.map((r, index) => {
      let derivedStatus = r.status ? r.status.toUpperCase() : "PENDING";
      let failureCategory = "N/A";
      const err = (r.error_message || "").toLowerCase();

      if (r.status === "failed") {
        if (err.includes("undeliverable") || err.includes("not on whatsapp")) {
          derivedStatus = "NOT ON WHATSAPP";
          failureCategory = "Invalid / Non-WhatsApp Number (131026)";
        } else if (err.includes("ecosystem") || err.includes("spam") || err.includes("re-engagement")) {
          derivedStatus = "SPAM / BLOCKED";
          failureCategory = "Meta Ecosystem / Spam Rate Limit (131047)";
        } else if (err.includes("rate limit") || err.includes("throughput")) {
          derivedStatus = "RATE LIMIT";
          failureCategory = "Cloud API Rate Limit / Tier Threshold (130429)";
        } else {
          derivedStatus = "FAILED";
          failureCategory = "Meta Dispatch Rejection";
        }
      }

      return {
        "S.No": index + 1,
        "Campaign Name": campaign.name,
        "Template Name": campaign.template_name,
        "Sender Number": r.sender_phone_number,
        "Sender Phone ID": r.sender_phone_number_id,
        "Recipient Name": r.name || "N/A",
        "Phone Number": `+${r.phone_number}`,
        "Delivery Status": derivedStatus,
        "Error Category": failureCategory,
        "Detailed Error Message": r.error_message || "",
        "Last Status Timestamp": r.timestamp ? new Date(r.timestamp).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "N/A",
      };
    });

    const wb = xlsx.utils.book_new();
    const ws = xlsx.utils.json_to_sheet(rows);

    // Auto-fit column widths
    const colWidths = [
      { wch: 6 },  // S.No
      { wch: 22 }, // Campaign Name
      { wch: 20 }, // Template Name
      { wch: 20 }, // Sender Number
      { wch: 20 }, // Sender Phone ID
      { wch: 22 }, // Recipient Name
      { wch: 18 }, // Phone Number
      { wch: 18 }, // Delivery Status
      { wch: 30 }, // Error Category
      { wch: 45 }, // Detailed Error Message
      { wch: 24 }, // Last Status Timestamp
    ];
    ws["!cols"] = colWidths;

    xlsx.utils.book_append_sheet(wb, ws, "Campaign Analytics");

    const buffer = xlsx.write(wb, { type: "buffer", bookType: "xlsx" });

    const safeName = campaign.name.replace(/[^a-zA-Z0-9_-]/g, "_");
    const filename = `${safeName}_analytics_${Date.now()}.xlsx`;

    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    return res.send(buffer);
  } catch (err) {
    console.error("❌ Export campaign error:", err);
    res.status(500).json({ error: "Failed to export campaign report to Excel." });
  }
});

module.exports = router;
