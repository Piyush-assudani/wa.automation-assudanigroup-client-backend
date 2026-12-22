const db = require("../db");
const { sendTemplateMessage } = require("./metaApi");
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
 * Sends one campaign message: opt-out check, wallet debit, send, save, refund on failure.
 * Pass `existingMessageId` to retry a failed message in place.
 */
const sendCampaignMessage = async (ctx, message, existingMessageId = null) => {
  const { campaign, templateName, languageCode, header, mediaUrl, config, senderPhoneId, senderPhone, category, io } = ctx;
  const { to, contactId, bodyParams } = message;

  const save = async (status, metaId, error) => {
    const result = existingMessageId
      ? await db.query(
          `UPDATE messages
           SET status = $1, meta_message_id = $2, error_message = $3, timestamp = NOW(),
               user_id = COALESCE(user_id, $4), sender_phone_number_id = $5, sender_phone_number = $6
           WHERE id = $7 RETURNING *`,
          [status, metaId, error, campaign.user_id, senderPhoneId, senderPhone, existingMessageId]
        )
      : await db.query(
          `INSERT INTO messages (campaign_id, contact_id, user_id, direction, message_body, media_url,
             meta_message_id, status, error_message, timestamp, sender_phone_number_id, sender_phone_number)
           VALUES ($1, $2, $3, 'outbound', $4, $5, $6, $7, $8, NOW(), $9, $10)
           RETURNING *`,
          [
            campaign.id, contactId, campaign.user_id, `[Template: ${templateName}]`, mediaUrl || null,
            metaId, status, error, senderPhoneId, senderPhone,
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

  const contact = await db.query("SELECT is_opted_out FROM contacts WHERE id = $1", [contactId]);
  if (contact.rows[0]?.is_opted_out) {
    await save("failed", null, "Skipped: Recipient opted out of marketing (STOP)");
    progress(false, "Recipient opted out (STOP)");
    return { outcome: "skipped" };
  }

  let txId = null;
  if (campaign.user_id) {
    const fund = await checkAndDeductMessageFund(campaign.user_id, {
      category,
      recipientPhone: to,
      campaignId: campaign.id,
      customDescription: `Campaign "${campaign.name}" to ${to}`,
    });
    if (!fund.allowed) return { outcome: "no_funds", error: fund.error };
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

  let result;
  try {
    const components = [...header];
    if (bodyParams?.length) components.push({ type: "body", parameters: bodyParams });
    result = await sendTemplateMessage(to, templateName, languageCode, components, config);
  } catch (err) {
    result = { success: false, error: err.message || "Unexpected dispatch error" };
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
        result.success ? null : result.error || "Failed to send template message via Meta API"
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
    message_body: `[Template: ${templateName}]`,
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

  try {
    const campRes = await db.query("SELECT * FROM campaigns WHERE id = $1", [campaignId]);
    if (!campRes.rows[0]) return;
    campaign = campRes.rows[0];
    if (!run.stop) await setStatus(campaign, io, "in_progress");

    const ctx = createSendContext(campaign, {
      templateName, languageCode, io, mediaId, mediaType, mediaUrl, config: customMetaConfig, senderPhoneId, senderPhone,
    });
    let consecutiveFailures = 0;

    for (let i = 0; i < messages.length; i++) {
      if (run.stop) return await pause("manual", `Campaign "${campaign.name}" paused.`);

      const message = messages[i];
      const already = await db.query(
        `SELECT 1 FROM messages
         WHERE campaign_id = $1 AND contact_id = $2 AND status IN ('sent', 'delivered', 'read') LIMIT 1`,
        [campaignId, message.contactId]
      );
      if (already.rows.length > 0) continue;

      const { outcome, result } = await sendCampaignMessage(ctx, message);

      if (outcome === "no_funds") {
        return await pause(
          "insufficient_funds",
          `Auto-paused: Wallet balance insufficient before sending to ${message.to}. Remaining recipients are safely unsent so you can resume after recharge.`
        );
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

      if (i < messages.length - 1) {
        const delay = (i + 1) % 100 === 0 ? 500 : 100 + Math.floor(Math.random() * 100);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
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
  isCampaignActive,
  isCampaignBusy,
};
