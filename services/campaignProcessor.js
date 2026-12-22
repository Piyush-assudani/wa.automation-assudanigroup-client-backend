const db = require("../db");
const crypto = require("crypto");
const { sendTemplateMessage, sendTextMessage, sendMediaMessage } = require("./metaApi");
const webPace = require("./webPace");
const { claimRecipient, settleClaim } = require("./campaignClaims");
const { emitToTenant } = require("./realtime");
const { checkAndDeductMessageFund, refundMessageFund, linkFundToMessage } = require("../routes/billing");

let campaignQueue = null;
let campaignWorker = null;

/**
 * Campaigns this process is sending right now: id -> { stop }.
 * An entry stays until the loop has really ended, so a campaign that was paused
 * and instantly resumed can never have two loops messaging the same people.
 */
const runs = new Map();

const isCampaignBusy = (id) => runs.has(String(id));
const isCampaignActive = (id) => runs.has(String(id)) && !runs.get(String(id)).stop;

/** Claims a campaign before any async work. Returns false when it is already running. */
const reserveCampaign = (id) => {
  const key = String(id);
  if (runs.has(key)) return false;
  runs.set(key, { stop: false });
  return true;
};
const releaseCampaign = (id) => runs.delete(String(id));

const MIN_GAP_MS = 150;
const MAX_GAP_MS = 5000;
const RATE_LIMIT_WAITS_MS = process.env.NODE_ENV === "test" ? [10, 10] : [3000, 8000, 20000];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** WhatsApp says we are too fast: leave more time between messages for the rest of this run. */
const slowDown = (id) => {
  const run = runs.get(String(id));
  if (run) run.gap = Math.min((run.gap || MIN_GAP_MS) * 2, MAX_GAP_MS);
};
const isRateLimit = (result) =>
  [130429, 131048, 131056, 80007, 4].includes(Number(result?.errorCode)) || /rate limit|throughput/i.test(result?.error || "");

const pauseCampaign = (id) => {
  const run = runs.get(String(id));
  if (run) run.stop = true;
  return !!run;
};

const isFatalPaymentOrAccountError = (result) => {
  if ([131042, 131031, 190, 10, 131045].includes(Number(result?.errorCode))) return true;
  const msg = String(result?.error || "").toLowerCase();
  return [
    "payment", "billing", "paid message account", "business eligibility", "account locked",
    "account has been locked", "account is locked", "insufficient", "credit line", "session has expired",
    "token expired", "oauthexception", "account suspended", "account disabled",
  ].some((part) => msg.includes(part));
};

const isNonWhatsAppError = (result) => {
  if (Number(result?.errorCode) === 131026) return true;
  const msg = String(result?.error || "").toLowerCase();
  return msg.includes("undeliverable") || msg.includes("not on whatsapp") || msg.includes("131026");
};

const setStatus = async (campaign, io, status, extra = {}) => {
  await db.query("UPDATE campaigns SET status = $1 WHERE id = $2", [status, campaign.id]);
  emitToTenant(io, campaign.user_id, "campaign_status_changed", { campaignId: campaign.id, status, ...extra });
};

const buildHeader = (mediaType, mediaId, mediaUrl) => {
  if (!mediaType || !(mediaId || mediaUrl)) return [];
  const type = mediaType.toLowerCase();
  return [{ type: "header", parameters: [{ type, [type]: mediaId ? { id: mediaId } : { link: mediaUrl } }] }];
};

/**
 * Sends one campaign message: opt-out check, claim, wallet debit, send, save, refund on
 * failure. Every try is saved as its own row, so the report can show first sends and repeats.
 */
const sendCampaignMessage = async (ctx, message) => {
  const { campaign, templateName, languageCode, header, mediaUrl, mediaType, config, senderPhoneId, senderPhone, category, io } = ctx;
  const { to, contactId, bodyParams, text } = message;
  const isWeb = config?.kind === "web";
  const messageId = crypto.randomUUID();
  const body = isWeb ? text || "[Image]" : `[Template: ${templateName}]`;

  // The row and the claim change together, so they can never disagree
  const save = async (status, metaId, error, claim) => {
    const result = await db.query(
      `WITH settled AS (
         UPDATE campaign_claims SET state = $12 WHERE campaign_id = $2 AND contact_id = $3
       )
       INSERT INTO messages (id, campaign_id, contact_id, user_id, direction, message_body, media_url,
         meta_message_id, status, error_message, timestamp, sender_phone_number_id, sender_phone_number)
       VALUES ($1, $2, $3, $4, 'outbound', $5, $6, $7, $8, $9, NOW(), $10, $11)
       RETURNING *`,
      [
        messageId, campaign.id, contactId, campaign.user_id, body, mediaUrl || null,
        metaId, status, error, senderPhoneId, senderPhone, claim,
      ]
    );
    return result.rows[0];
  };

  const progress = (success, error) =>
    emitToTenant(io, campaign.user_id, "campaign_progress", {
      campaignId: campaign.id,
      phone: to,
      sender_phone: senderPhone,
      sender_phone_id: senderPhoneId,
      success,
      error: error || null,
    });

  if (!(await claimRecipient(campaign.id, contactId))) return { outcome: "already" };

  const contact = await db.query("SELECT is_opted_out FROM contacts WHERE id = $1", [contactId]);
  if (contact.rows[0]?.is_opted_out) {
    await save("failed", null, "Skipped: Recipient opted out of marketing (STOP)", "failed");
    progress(false, "Recipient opted out (STOP)");
    return { outcome: "skipped" };
  }

  let txId = null;
  if (campaign.user_id && !isWeb) {
    const fund = await checkAndDeductMessageFund(campaign.user_id, {
      category,
      recipientPhone: to,
      campaignId: campaign.id,
      customDescription: `Campaign "${campaign.name}" to ${to}`,
    });
    if (!fund.allowed) {
      await settleClaim(campaign.id, contactId, "failed");
      return { outcome: "no_funds", error: fund.error };
    }
    txId = fund.txId;
    emitToTenant(io, campaign.user_id, "wallet_updated", {
      user_id: campaign.user_id,
      new_balance: fund.newBalance,
      cost: fund.cost,
      category,
      type: "debit",
    });
  }

  const refund = async (reason) => {
    if (!txId) return;
    await refundMessageFund(campaign.user_id, txId, reason);
    emitToTenant(io, campaign.user_id, "wallet_updated", { user_id: campaign.user_id, type: "refund" });
  };

  const components = [...header];
  if (bodyParams?.length) components.push({ type: "body", parameters: bodyParams });
  const dispatch = () => {
    if (!isWeb) return sendTemplateMessage(to, templateName, languageCode, components, config, { ref: messageId });
    return mediaUrl
      ? sendMediaMessage(to, mediaUrl, mediaType || "image", config, { caption: text })
      : sendTextMessage(to, text, config);
  };

  let result;
  try {
    result = await dispatch();
    // "Too fast" means it was not sent: wait and try the same person again, without a new row
    for (const wait of RATE_LIMIT_WAITS_MS) {
      if (result.success || result.uncertain || !isRateLimit(result)) break;
      slowDown(campaign.id);
      await sleep(wait);
      result = await dispatch();
    }
  } catch (err) {
    result = { success: false, error: err.message || "Unexpected dispatch error" };
  }

  if (result.offline) {
    await settleClaim(campaign.id, contactId, "failed");
    await refund(result.error);
    return { outcome: "offline", error: result.error };
  }

  if (!result.success) await refund(result.error || "Meta dispatch failed");

  // From here the message may already be on the customer's phone, so a database
  // hiccup must not be recorded as a failed send: that would message them again.
  let saved = null;
  for (let attempt = 0; attempt < 3 && !saved; attempt++) {
    try {
      saved = await save(
        result.success ? "sent" : "failed",
        result.messageId || null,
        result.success ? null : result.error || "WhatsApp did not accept the message",
        result.success ? "sent" : result.uncertain ? "unknown" : "failed"
      );
    } catch (err) {
      console.error(`Could not save message to ${to} (attempt ${attempt + 1}):`, err.message);
      if (attempt === 2) throw err;
      await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }

  if (result.success) {
    await linkFundToMessage(txId, saved.id).catch((err) => console.error("Could not link wallet entry:", err.message));
    await db
      .query("UPDATE campaigns SET total_sent = total_sent + 1 WHERE id = $1", [campaign.id])
      .catch((err) => console.error("Could not update campaign counter:", err.message));
  }

  require("../routes/dashboard").invalidateDashboardCache();
  progress(result.success, result.error);
  emitToTenant(io, campaign.user_id, "new_message", {
    id: saved.id,
    contact_id: contactId,
    contact_phone: to,
    sender_phone_number: senderPhone,
    sender_phone_number_id: senderPhoneId,
    contact_name: null,
    contact_user_id: campaign.user_id,
    campaign_id: campaign.id,
    campaign_name: campaign.name,
    direction: "outbound",
    message_body: body,
    media_url: mediaUrl,
    meta_message_id: result.messageId,
    status: saved.status,
    timestamp: saved.timestamp,
  });

  return { outcome: result.success ? "sent" : "failed", result };
};

const createSendContext = (campaign, fields) => ({
  campaign,
  templateName: fields.templateName || campaign.template_name,
  languageCode: fields.languageCode || campaign.language_code,
  header: buildHeader(fields.mediaType, fields.mediaId, fields.mediaUrl),
  mediaUrl: fields.mediaUrl || null,
  mediaType: fields.mediaType || null,
  config: fields.config || null,
  senderPhoneId: fields.senderPhoneId || null,
  senderPhone: fields.senderPhone || null,
  category: fields.category || campaign.template_category || "marketing",
  io: fields.io || null,
});

const processInMemory = async (
  messages, campaignId, templateName, languageCode, io,
  mediaId = null, mediaType = null, mediaUrl = null, customMetaConfig = null,
  senderPhoneId = null, senderPhone = null, options = {}
) => {
  const id = String(campaignId);
  if (!runs.has(id)) runs.set(id, { stop: false });
  const run = runs.get(id);
  const maxFailures = Number(options.maxConsecutiveFailures) > 0 ? Number(options.maxConsecutiveFailures) : 3;
  let campaign = { id: campaignId, user_id: null, name: "Campaign" };

  const pause = (reason, message) => setStatus(campaign, io, "paused", { reason, message });

  /** Night, or the day's limit is used up: the scheduler continues by itself in the morning. */
  const continueAt = async (at, reason) => {
    // A batch ends where the person said, and without the scheduler nobody would wake it up
    if (options.partial || process.env.ENABLE_SCHEDULER === "false") return pause("web_number", `${reason} Resume it tomorrow.`);
    const updated = await db.query(
      "UPDATE campaigns SET status = 'scheduled', scheduled_at = $2 WHERE id = $1 AND status = 'in_progress' RETURNING id",
      [campaign.id, at]
    );
    if (updated.rows.length === 0) return undefined; // paused by hand meanwhile
    emitToTenant(io, campaign.user_id, "campaign_status_changed", {
      campaignId: campaign.id, status: "scheduled", scheduled_at: at, reason: "web_number", message: `${reason} It continues by itself in the morning.`,
    });
    return undefined;
  };

  try {
    const campRes = await db.query("SELECT * FROM campaigns WHERE id = $1", [campaignId]);
    if (!campRes.rows[0]) return;
    campaign = campRes.rows[0];
    if (!run.stop) {
      await db.query("UPDATE campaigns SET status = 'in_progress', scheduled_at = NULL WHERE id = $1", [campaign.id]);
      emitToTenant(io, campaign.user_id, "campaign_status_changed", { campaignId: campaign.id, status: "in_progress" });
    }

    const ctx = createSendContext(campaign, {
      templateName, languageCode, io, mediaId, mediaType, mediaUrl, config: customMetaConfig, senderPhoneId, senderPhone,
    });
    let consecutiveFailures = 0;
    const isWeb = customMetaConfig?.kind === "web";
    const web = isWeb ? require("./webWhatsApp") : null;
    let tried = 0;
    let notOnWhatsApp = 0;

    for (let i = 0; i < messages.length; i++) {
      if (run.stop) return await pause("manual", `Campaign "${campaign.name}" paused.`);

      const message = messages[i];
      if (isWeb) {
        const closed = options.ignoreHours ? null : webPace.closedUntil();
        if (closed) return await continueAt(closed, "WhatsApp Web campaigns go out between 9 AM and 8 PM.");
        await webPace.waitForTurn(customMetaConfig.channelId, () => run.stop);
        if (run.stop) return await pause("manual", `Campaign "${campaign.name}" paused.`);
        if (await web.limitReached(customMetaConfig)) {
          return await continueAt(webPace.nextMorning(), `Today's limit of ${customMetaConfig.dailyLimit} messages is used up.`);
        }
        const blocked = await web.sendingBlocked(customMetaConfig);
        if (blocked) return await pause("web_number", blocked);
      }

      const { outcome, result, error } = await sendCampaignMessage(ctx, message);
      if (outcome === "already") continue;
      if (outcome === "offline") return await pause("web_number", error);

      if (outcome === "no_funds") {
        return await pause(
          "insufficient_funds",
          `Auto-paused: Wallet balance insufficient before sending to ${message.to}. Remaining recipients are safely unsent so you can resume after recharge.`
        );
      }
      // Many dead numbers mean an old or bought list, the quickest way to lose the number
      if (isWeb && outcome !== "skipped") {
        tried += 1;
        if (outcome === "failed" && isNonWhatsAppError(result)) notOnWhatsApp += 1;
        if (tried >= 10 && notOnWhatsApp / tried > 0.3) {
          return await pause("web_number", `Stopped to protect your number: ${notOnWhatsApp} of the last ${tried} people are not on WhatsApp. Clean the list, then resume.`);
        }
      }
      if (outcome === "sent") consecutiveFailures = 0;
      if (outcome === "failed") {
        if (isFatalPaymentOrAccountError(result)) {
          return await pause(
            "meta_payment_error",
            `Auto-paused due to Meta payment/account error: ${result.error || "Payment or auth issue"}. Remaining contacts are untouched so you can resume once resolved.`
          );
        }
        if (!isNonWhatsAppError(result) && ++consecutiveFailures >= maxFailures) {
          return await pause(
            "consecutive_failures",
            `Auto-paused after ${consecutiveFailures} consecutive failures (latest: ${result.error || "Unknown error"}). You can resume and retry failed recipients when ready.`
          );
        }
      }

      if (!isWeb && i < messages.length - 1) await sleep(run.gap || MIN_GAP_MS);
    }

    const remaining = await require("./campaignService").countRemainingContacts(campaignId);
    if (remaining > 0) {
      await pause("batch_complete", `Batch complete! ${remaining} recipient(s) still remaining. Click Resume to continue.`);
    } else {
      await setStatus(campaign, io, "completed");
    }
  } catch (err) {
    console.error(`Campaign ${campaignId} stopped unexpectedly:`, err);
    await pause("error", "Campaign paused because of a server error. Resume it to continue with the remaining recipients.").catch(() => {});
  } finally {
    runs.delete(id);
  }
};

const processCampaign = async (...args) => {
  const [messages, campaignId, templateName, languageCode, io, ...rest] = args;
  reserveCampaign(campaignId);

  if (campaignQueue) {
    try {
      await campaignQueue.add(
        "run-campaign",
        { messages, campaignId, templateName, languageCode, rest },
        { attempts: 1, removeOnComplete: true, removeOnFail: 100 }
      );
      return;
    } catch (err) {
      console.warn("Queue unavailable, sending from this process instead:", err.message);
    }
  }
  await processInMemory(messages, campaignId, templateName, languageCode, io, ...rest);
};

/**
 * Optional Redis queue. It runs the same loop as the in-memory path, so wallet,
 * opt-out and pause rules are identical in both modes.
 */
const initBullMQ = (io) => {
  if (process.env.USE_REDIS !== "true") {
    console.log("ℹ️ Redis queue disabled (USE_REDIS is not true). Campaigns run in this process.");
    return false;
  }
  try {
    const { Queue, Worker } = require("bullmq");
    const IORedis = require("ioredis");
    const connection = new IORedis(process.env.REDIS_URL || "redis://localhost:6379", {
      maxRetriesPerRequest: null,
      retryStrategy: () => null,
    });
    connection.on("error", (err) => {
      console.warn("⚠️ Redis connection error, campaigns will run in this process:", err.message);
      campaignQueue = null;
    });
    campaignQueue = new Queue("campaign-runs", { connection });
    campaignWorker = new Worker(
      "campaign-runs",
      ({ data }) =>
        processInMemory(data.messages, data.campaignId, data.templateName, data.languageCode, io, ...data.rest),
      { connection, concurrency: 5 }
    );
    campaignWorker.on("failed", (job, err) => console.error(`Campaign job ${job?.id} failed:`, err.message));
    return true;
  } catch (err) {
    console.warn("⚠️ Redis queue unavailable, campaigns will run in this process:", err.message);
    campaignQueue = null;
    return false;
  }
};

module.exports = {
  initBullMQ,
  processCampaign,
  processInMemory,
  sendCampaignMessage,
  createSendContext,
  reserveCampaign,
  releaseCampaign,
  pauseCampaign,
  slowDown,
  isCampaignActive,
  isCampaignBusy,
};
