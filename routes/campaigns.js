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
  reserveCampaign,
  releaseCampaign,
  pauseCampaign,
  isCampaignActive,
  isCampaignBusy,
} = require("../services/campaignProcessor");
const {
  listIdsSql,
  remainingSql,
  waitingSql, waitingUntilSql,
  getAudienceCounts,
  messagedElsewhereSql,
  fetchRemainingContacts,
  inspectTemplate,
  buildMessages,
  resolveSender,
  resolveCampaignSender,
  checkWallet,
} = require("../services/campaignService");
const { uploadFileToServer } = require("../services/localStorageService");
const { closedUntil } = require("../services/webPace");
const { getIdempotentResponse, saveIdempotentResponse } = require("../services/idempotency");
const { validateCampaignGuardrails, validateMetaContent } = require("../services/metaPolicyGuard");
const { uploadMediaToMeta } = require("../services/metaApi");
const { authenticate } = require("../middleware/authMiddleware");
const { isValidUuid, isMasterAdmin, getScopeUserId, getOwnerUserId, loadOwned } = require("../services/tenancy");
const { emitToTenant } = require("../services/realtime");
const { isReplySql, replyCountsSql } = require("../services/campaignReplies");
const { liveState, peopleTotalsSql, bestRowsSql, getRounds, estimateCampaignEta } = require("../services/campaignStats");
const webWhatsApp = require("../services/webWhatsApp");

// Campaigns from a linked number have the client's own text instead of a Meta template
const OWN_MESSAGE = "own_message";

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
    let templateName = typeof req.body?.template_name === "string" ? req.body.template_name.trim() : "";
    const messageText = typeof req.body?.message_text === "string" ? req.body.message_text.trim() : "";

    if (!name) return res.status(400).json({ error: "Campaign name is required." });
    if (!templateName && !messageText) return res.status(400).json({ error: "Template name is required." });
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
    const isWeb = sender.config?.kind === "web";
    if (isWeb) {
      templateName = OWN_MESSAGE;
      if (!messageText) return res.status(400).json({ error: "Write the message to send from your linked number." });
      if (messageText.length > 4096) return res.status(400).json({ error: "The message can have at most 4096 characters." });
      const textCheck = validateMetaContent(messageText, "Message");
      if (!textCheck.compliant) return res.status(400).json({ error: textCheck.error });
      const blockedReason = scheduledFor ? null : await webWhatsApp.sendingBlocked(sender.config);
      if (blockedReason) return res.status(409).json({ error: blockedReason });
    } else if (!templateName) {
      return res.status(400).json({ error: "An official Meta number can only start a campaign with an approved template." });
    }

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
    if (req.file && (isWeb || !template?.found || headerFormat)) {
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
      if (!isWeb) mediaId = await uploadMediaToMeta(req.file.path, req.file.mimetype, sender.config);
      if (!mediaId && !isWeb) return res.status(422).json({ error: "Failed to upload media to WhatsApp Meta API." });
      try {
        mediaUrl = await uploadFileToServer(req.file.path, "campaigns", mediaType);
        await db.query(
          `INSERT INTO media_assets (user_id, original_name, media_url, meta_media_id, resource_type)
           VALUES ($1, $2, $3, $4, $5)`,
          [tenantId, req.file.originalname.slice(0, 255), mediaUrl, mediaId, mediaType]
        );
      } catch (uploadErr) {
        if (isWeb && !mediaUrl) return res.status(500).json({ error: "The file could not be saved. Try again." });
        console.warn("Media library copy skipped, proceeding with Meta ID:", uploadErr.message);
      }
    }

    const inserted = await db.query(
      `INSERT INTO campaigns (
         name, template_name, contact_list_id, contact_list_ids, media_id, media_type, media_url, total_sent,
         user_id, scheduled_at, status, sender_channel_id, sender_phone_number_id, sender_phone_number,
         sender_name, language_code, template_category, batch_size, skip_already_sent, max_consecutive_failures, message_text
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
       RETURNING *`,
      [
        name.slice(0, 255), templateName, listIds[0], listIds, mediaId, mediaType, mediaUrl,
        tenantId, scheduledFor ? scheduledFor.toISOString() : null, scheduledFor ? "scheduled" : "in_progress",
        sender.channelId, sender.phoneId, sender.phone, sender.name, languageCode, category,
        batchSize, skipAlreadySent, maxFailures, isWeb ? messageText : null,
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

    const ignoreHours = isTrue(req.body.send_now) || isTrue(req.body.ignore_hours);
    const responseBody = {
      message: scheduledFor
        ? `Campaign scheduled for ${scheduledFor.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })} IST for ${people}.${skippedNote}`
        : leftover > 0
          ? `Campaign started for batch of ${recipients.length} (${leftover} remaining for later).${skippedNote}`
          : `Campaign started for ${people}.${skippedNote}${isWeb && !ignoreHours && closedUntil() ? " WhatsApp Web campaigns go out between 9 AM and 8 PM, so it begins in the morning." : ""}`,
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
        buildMessages(recipients, template?.paramCount || 0, campaign.message_text),
        campaign.id, templateName, languageCode, req.app.get("io"),
        mediaId, mediaType, mediaUrl, sender.config, sender.phoneId, sender.phone,
        { maxConsecutiveFailures: maxFailures, partial: leftover > 0, ignoreHours }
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
        COALESCE(ms.total_reached, 0) as total_reached,
        COALESCE(ms.repeated_people, 0) as repeated_people,
        COALESCE(ms.total_tries, 0) as total_tries,
        COALESCE(aud.total_recipients, 0) as total_recipients,
        COALESCE(aud.waiting_count, 0) as waiting_count,
        aud.waiting_until,
        COALESCE(aud.remaining_count, 0) as remaining_count,
        COALESCE(aud.never_attempted_count, 0) as never_attempted_count,
        COALESCE(aud.remaining_count - aud.never_attempted_count, 0) as retryable_failed_count,
        ms.last_try_at,
        ch.kind as channel_kind,
        ch.daily_limit as channel_daily_limit,
        ch.created_at as channel_linked_at,
        COALESCE(wt.sent_today, 0)::int as channel_sent_today
      FROM public.campaigns c
      LEFT JOIN public.users u ON c.user_id = u.id
      LEFT JOIN public.user_whatsapp_channels ch ON c.sender_channel_id = ch.id
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int as sent_today
        FROM public.messages m_t
        WHERE ch.id IS NOT NULL
          AND m_t.sender_phone_number_id = ch.phone_number_id
          AND m_t.direction = 'outbound'
          AND m_t.timestamp >= (date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')
      ) wt ON true
      LEFT JOIN LATERAL (${peopleTotalsSql("c")}) ms ON true
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*) as total_recipients,
          COUNT(*) FILTER (WHERE ${remainingSql("c", "ct")})::int as remaining_count,
          COUNT(*) FILTER (WHERE ${remainingSql("c", "ct", { includeFailed: false })})::int as never_attempted_count,
          COUNT(*) FILTER (WHERE ${waitingSql("c", "ct")} AND ${remainingSql("c", "ct", { ignoreWait: true })})::int as waiting_count,
          ${waitingUntilSql("c", "ct")} as waiting_until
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
      result.rows.map((c) => {
        const state = liveState(c, { active: isCampaignActive(c.id), lastTryAt: c.last_try_at, remaining: c.never_attempted_count });
        const eta = estimateCampaignEta({
          remaining: c.remaining_count,
          isWeb: c.message_text != null || c.channel_kind === "web",
          dailyLimitValue: c.channel_daily_limit,
          linkedAt: c.channel_linked_at,
          sentToday: c.channel_sent_today,
          scheduledAt: state.status === "scheduled" ? c.scheduled_at : null,
        });
        return {
          ...c,
          ...state,
          ...eta,
          media_url: publicUrl(c.media_url),
        };
      })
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
    const [stats, senders, counts, replies, rounds, totals, channelMeta] = await Promise.all([
      db.query(`SELECT status, COUNT(*) as count FROM (${bestRowsSql}) m GROUP BY status`, [campaign.id]),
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
         FROM (${bestRowsSql}) m
         JOIN campaigns c ON m.campaign_id = c.id
         GROUP BY 1, 2, 3
         ORDER BY total_messages DESC`,
        [campaign.id]
      ),
      getAudienceCounts(campaign.id),
      db.query(`SELECT rp.* FROM campaigns c CROSS JOIN LATERAL (${replyCountsSql("c")}) rp WHERE c.id = $1`, [campaign.id]),
      getRounds(campaign.id),
      db.query(`SELECT t.* FROM campaigns c CROSS JOIN LATERAL (${peopleTotalsSql("c")}) t WHERE c.id = $1`, [campaign.id]),
      campaign.sender_channel_id
        ? db.query(
            `SELECT ch.kind, ch.daily_limit, ch.created_at,
                    (SELECT COUNT(*)::int FROM public.messages m_t
                     WHERE m_t.sender_phone_number_id = ch.phone_number_id
                       AND m_t.direction = 'outbound'
                       AND m_t.timestamp >= (date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')) AS sent_today
             FROM public.user_whatsapp_channels ch WHERE ch.id = $1`,
            [campaign.sender_channel_id]
          ).catch(() => ({ rows: [] }))
        : Promise.resolve({ rows: [] }),
    ]);
    const state = liveState(campaign, { active: isCampaignActive(campaign.id), lastTryAt: totals.rows[0].last_try_at, remaining: counts.never_attempted });
    const chRow = channelMeta.rows[0];
    const eta = estimateCampaignEta({
      remaining: counts.remaining,
      isWeb: campaign.message_text != null || chRow?.kind === "web",
      dailyLimitValue: chRow?.daily_limit,
      linkedAt: chRow?.created_at,
      sentToday: chRow?.sent_today || 0,
      scheduledAt: state.status === "scheduled" ? campaign.scheduled_at : null,
    });
    res.json({
      ...campaign,
      media_url: publicUrl(campaign.media_url),
      ...state,
      ...eta,
      stats: stats.rows,
      ...replies.rows[0],
      sender_breakdown: senders.rows,
      total_in_list: counts.total,
      already_sent_count: totals.rows[0].total_reached,
      people: totals.rows[0],
      rounds,
      waiting_count: counts.waiting,
      waiting_until: counts.waiting_until || null,
      unconfirmed_count: counts.unconfirmed,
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
      `SELECT m.id, m.contact_id, m.meta_message_id, m.tries, m.first_try_at, rep.message_body AS reply_body, rep.timestamp AS replied_at,
              c.phone_number, c.name, m.status, m.timestamp, m.error_message,
              COALESCE(m.sender_phone_number, 'Default') as sender_phone_number,
              m.sender_phone_number_id
       FROM (${bestRowsSql}) m
       JOIN contacts c ON m.contact_id = c.id
       JOIN campaigns cp ON cp.id = m.campaign_id
       LEFT JOIN LATERAL (
         SELECT r.message_body, r.timestamp FROM messages r
         WHERE m.status <> 'failed' AND ${isReplySql("r", "m", "cp")}
         ORDER BY r.timestamp LIMIT 1
       ) rep ON true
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
 * Sends one more round of the same campaign to people who have not received it.
 * `onlyContacts` limits the round to some of them. Returns { status, body }.
 */
const startRound = async (
  req,
  {
    onlyContacts = null,
    includeFailed = true,
    batchSize = null,
    maxFailures = null,
    ignoreHours = false,
    senderChannelId = null,
    overrideTemplateName = null,
    overrideMessageText = null,
  } = {}
) => {
  const { campaign } = req;
  // Reserved before the first await, so two clicks cannot both start sending
  if (!reserveCampaign(campaign.id)) {
    return {
      status: 409,
      body: {
        error: isCampaignActive(campaign.id)
          ? "Campaign is already actively running."
          : "The campaign is still finishing its last message. Try again in a few seconds.",
      },
    };
  }
  let handedOver = false;
  try {
    let remaining = await fetchRemainingContacts(campaign.id, { includeFailed });
    if (onlyContacts) remaining = remaining.filter((c) => onlyContacts.has(c.id));
    if (remaining.length === 0) {
      const counts = await getAudienceCounts(campaign.id);
      if (counts.remaining === 0 && counts.waiting === 0) {
        await db.query("UPDATE campaigns SET status = 'completed' WHERE id = $1", [campaign.id]);
      }
      const people = `${counts.waiting} ${counts.waiting === 1 ? "person has" : "people have"}`;
      return {
        status: 200,
        body: {
          success: true,
          message: counts.waiting
            ? `Nobody can be messaged right now. ${people} reached WhatsApp's marketing limit and can be tried again after 24 hours.`
            : "Nobody left to message: everyone has received it, opted out, or is not on WhatsApp.",
          resumed_count: 0,
          retried: 0,
          remaining_after_batch: 0,
          waiting_count: counts.waiting,
        },
      };
    }

    const batch = batchSize ? remaining.slice(0, batchSize) : remaining;
    const guard = validateCampaignGuardrails(batch.length);
    if (!guard.allowed) return { status: 400, body: { error: guard.error } };

    // Use chosen sender override (WhatsApp Web <-> Meta API switch on resume) or keep the campaign's original sender
    const switching = !!senderChannelId;
    if (switching && senderChannelId !== "company" && !isValidUuid(senderChannelId)) {
      return { status: 400, body: { error: "Selected WhatsApp number is invalid." } };
    }
    const sender = switching
      ? await resolveSender(campaign.user_id, senderChannelId)
      : await resolveCampaignSender(campaign);

    if (switching && senderChannelId !== "company" && !sender.channelId) {
      return { status: 404, body: { error: "Selected WhatsApp number was not found for this account." } };
    }

    const isWeb = sender.config?.kind === "web";
    if (isWeb) {
      const blocked = await webWhatsApp.sendingBlocked(sender.config);
      if (blocked) return { status: 409, body: { error: blocked } };
    }

    const activeMessageText = isWeb
      ? (overrideMessageText !== null && overrideMessageText !== undefined ? String(overrideMessageText).trim() : String(campaign.message_text || "").trim())
      : null;

    if (isWeb && !activeMessageText && !campaign.media_url) {
      return { status: 400, body: { error: "Please enter a message to send via WhatsApp Web." } };
    }

    const activeTemplateName = isWeb
      ? OWN_MESSAGE
      : (overrideTemplateName ? String(overrideTemplateName).trim() : (campaign.template_name && campaign.template_name !== OWN_MESSAGE ? campaign.template_name : ""));

    if (!isWeb && !activeTemplateName) {
      return { status: 400, body: { error: "Please select an approved Meta template to resume via Meta API." } };
    }

    let template;
    try {
      template = await inspectTemplate(sender.config, activeTemplateName, campaign.language_code);
    } catch (e) {
      return { status: 422, body: { error: `Could not read the template from Meta: ${e.message}` } };
    }
    if (!isWeb && !template.found) {
      return { status: 400, body: { error: `Template "${activeTemplateName}" was not found on this Meta API account.` } };
    }
    if (!isWeb && !template.approved) {
      return { status: 400, body: { error: `Template "${activeTemplateName}" is not approved yet (${template.status}).` } };
    }
    if (!isWeb && template.headerFormat && !campaign.media_id && !campaign.media_url) {
      return { status: 400, body: { error: `Template "${activeTemplateName}" requires a ${template.headerFormat} header, which this campaign does not have.` } };
    }

    const category = isWeb ? "web" : (template.category || campaign.template_category || "marketing");
    const resolvedLanguage = isWeb ? null : (template.language || campaign.language_code || "en_US");
    const walletError = await checkWallet(campaign.user_id, batch.length, category);
    if (walletError) return { status: 402, body: walletError };

    if (switching || overrideTemplateName || overrideMessageText !== null) {
      await db.query(
        `UPDATE campaigns
         SET sender_channel_id = $1,
             sender_phone_number_id = $2,
             sender_phone_number = $3,
             sender_name = $4,
             template_name = $5,
             language_code = $6,
             template_category = $7,
             message_text = $8
         WHERE id = $9`,
        [
          sender.channelId,
          sender.phoneId,
          sender.phone,
          sender.name,
          activeTemplateName,
          resolvedLanguage,
          category,
          isWeb ? activeMessageText : null,
          campaign.id,
        ]
      );
    } else {
      await db.query("UPDATE campaigns SET template_category = $1 WHERE id = $2", [category, campaign.id]);
    }

    handedOver = true;
    processCampaign(
      buildMessages(batch, template.paramCount, isWeb ? activeMessageText : null), campaign.id, activeTemplateName,
      resolvedLanguage || "en_US", req.app.get("io"),
      isWeb ? null : campaign.media_id, campaign.media_type || template.headerFormat, campaign.media_url,
      sender.config, sender.phoneId, sender.phone,
      { maxConsecutiveFailures: maxFailures || campaign.max_consecutive_failures || 3, partial: batch.length < remaining.length || !!onlyContacts, ignoreHours }
    ).catch((err) => console.error("❌ Background campaign round error:", err.message));

    const again = batch.filter((c) => c.was_failed).length;
    const fresh = batch.length - again;
    const left = remaining.length - batch.length;
    const modeLabel = isWeb ? "WhatsApp Web" : "Meta API";
    const parts = [fresh && `${fresh} for the first time`, again && `${again} again after a failed try`].filter(Boolean).join(", ");
    return {
      status: 200,
      body: {
        success: true,
        mode: isWeb ? "web" : "meta",
        sender_phone: sender.phone,
        message: `Sending via ${modeLabel} (${sender.phone || "default"}) to ${batch.length} ${batch.length === 1 ? "person" : "people"}: ${parts}.${left > 0 ? ` ${left} more remain after this batch.` : ""}`,
        resumed_count: batch.length,
        retried: again,
        total_remaining_before: remaining.length,
        remaining_after_batch: left,
      },
    };
  } finally {
    if (!handedOver) releaseCampaign(campaign.id);
  }
};

/**
 * POST /api/campaigns/:id/retry
 * Tries failed people again inside this same campaign: one (`message_id`), some, or one kind of failure.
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

    const failed = await db.query(
      `SELECT m.contact_id FROM (${bestRowsSql}) m WHERE m.status = 'failed' ${filter}`,
      params
    );
    const result = await startRound(req, { onlyContacts: new Set(failed.rows.map((r) => r.contact_id)) });
    res.status(result.status).json(result.body);
  } catch (err) {
    sendError(res, err, "Failed to retry campaign messages.");
  }
});

/**
 * POST /api/campaigns/:id/resume
 * Continues with everyone who has not received this campaign yet, first-timers first.
 */
router.post("/:id/resume", async (req, res) => {
  try {
    const { campaign } = req;
    if (!campaign.contact_list_id && !campaign.contact_list_ids?.length) {
      return res.status(400).json({ error: "Campaign does not have an associated contact list to resume." });
    }
    const result = await startRound(req, {
      includeFailed: req.body?.include_failed !== false,
      batchSize: positiveInt(req.body?.batch_size),
      maxFailures: positiveInt(req.body?.max_consecutive_failures),
      ignoreHours: isTrue(req.body?.send_now) || isTrue(req.body?.ignore_hours),
      senderChannelId: typeof req.body?.sender_channel_id === "string" && req.body.sender_channel_id.trim() ? req.body.sender_channel_id.trim() : null,
      overrideTemplateName: typeof req.body?.template_name === "string" && req.body.template_name.trim() ? req.body.template_name.trim() : null,
      overrideMessageText: typeof req.body?.message_text === "string" ? req.body.message_text : null,
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    sendError(res, err, "Failed to resume campaign.");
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
      `SELECT m.id, c.name, c.phone_number, m.status, m.error_message, m.timestamp, m.tries, rep.message_body AS reply_body,
              COALESCE(m.sender_phone_number, $2::text, 'Default') as sender_phone_number,
              COALESCE(m.sender_phone_number_id, $3::text, '') as sender_phone_number_id
       FROM (${bestRowsSql}) m
       JOIN contacts c ON m.contact_id = c.id
       JOIN campaigns cp ON cp.id = m.campaign_id
       LEFT JOIN LATERAL (
         SELECT r.message_body, r.timestamp FROM messages r
         WHERE m.status <> 'failed' AND ${isReplySql("r", "m", "cp")}
         ORDER BY r.timestamp LIMIT 1
       ) rep ON true
       ORDER BY m.timestamp DESC`,
      [campaign.id, campaign.sender_phone_number, campaign.sender_phone_number_id]
    );

    const rows = result.rows.map((r, index) => {
      let derivedStatus = r.status ? r.status.toUpperCase() : "PENDING";
      let failureCategory = "N/A";
      const err = (r.error_message || "").toLowerCase();

      if (r.status === "failed") {
        if (/^not confirmed|^read e|^write e|socket hang up|econnreset|^timeout of/.test(err)) {
          derivedStatus = "NOT CONFIRMED";
          failureCategory = "WhatsApp never confirmed it. It may have arrived, so it is not sent again.";
        } else if (err.includes("undeliverable") || err.includes("not on whatsapp")) {
          derivedStatus = "NOT ON WHATSAPP";
          failureCategory = "This number is not on WhatsApp";
        } else if (err.includes("ecosystem") || err.includes("spam") || err.includes("re-engagement")) {
          derivedStatus = "WHATSAPP LIMIT";
          failureCategory = "WhatsApp's limit on marketing messages per person. Try again after 24 hours.";
        } else if (err.includes("rate limit") || err.includes("throughput")) {
          derivedStatus = "RATE LIMIT";
          failureCategory = "Too many messages were sent at once";
        } else {
          derivedStatus = "FAILED";
          failureCategory = "WhatsApp did not accept the message";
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
        "Times Tried": r.tries,
        "First Reply": r.reply_body || "",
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
      { wch: 12 }, // Times Tried
      { wch: 30 }, // First Reply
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
