const db = require("../db");
const { sendTemplateMessage } = require("./metaApi");
const { checkAndDeductMessageFund, refundMessageFund } = require("../routes/billing");

let bullmqAvailable = false;
let Queue, Worker;


try {
  const bullmq = require("bullmq");
  Queue = bullmq.Queue;
  Worker = bullmq.Worker;
  bullmqAvailable = true;
} catch (err) {
  console.warn("⚠️  BullMQ not available, using in-memory queue fallback");
}





let campaignQueue = null;
let campaignWorker = null;

const activeCampaigns = new Set();
const pausedCampaigns = new Set();

const isCampaignActive = (campaignId) => activeCampaigns.has(String(campaignId));

const pauseCampaign = (campaignId) => {
  const strId = String(campaignId);
  pausedCampaigns.add(strId);
  activeCampaigns.delete(strId);
};

const resumeCampaignState = (campaignId) => {
  const strId = String(campaignId);
  pausedCampaigns.delete(strId);
  activeCampaigns.add(strId);
};

const initBullMQ = (io) => {
  if (!bullmqAvailable || process.env.USE_REDIS !== "true") {
    console.log("ℹ️ BullMQ/Redis disabled (set USE_REDIS=true to enable). Using in-memory queue fallback.");
    bullmqAvailable = false;
    return false;
  }

  try {
    const IORedis = require("ioredis");
    const connection = new IORedis(process.env.REDIS_URL || "redis://localhost:6379", {
      maxRetriesPerRequest: null,
      retryStrategy: () => null, 
    });

    connection.on("error", (err) => {
      console.warn("⚠️ Redis connection error (will fallback to in-memory):", err.message);
      bullmqAvailable = false;
    });

    campaignQueue = new Queue("campaign-messages", { connection });

    campaignWorker = new Worker(
      "campaign-messages",
      async (job) => {
        const { to, templateName, languageCode, campaignId, contactId, mediaId, mediaType, mediaUrl, senderPhoneId, senderPhone } = job.data;

        let components = [];
        if (mediaType && (mediaId || mediaUrl)) {
          const cleanMediaType = mediaType.toLowerCase();
          components.push({
            type: "header",
            parameters: [
              {
                type: cleanMediaType,
                [cleanMediaType]: mediaId ? { id: mediaId } : { link: mediaUrl },
              },
            ],
          });
        }
        
        if (job.data.bodyParams && job.data.bodyParams.length > 0) {
          components.push({
            type: "body",
            parameters: job.data.bodyParams
          });
        }

        const result = await sendTemplateMessage(to, templateName, languageCode, components, job.data.customMetaConfig || null);

        const msgRes = await db.query(
          `INSERT INTO messages (campaign_id, contact_id, direction, message_body, media_url, meta_message_id, status, error_message, timestamp, sender_phone_number_id, sender_phone_number)
           VALUES ($1, $2, 'outbound', $3, $4, $5, $6, $7, NOW(), $8, $9)
           RETURNING *`,
          [
            campaignId,
            contactId,
            `[Template: ${templateName}]`,
            mediaUrl || null,
            result.messageId || null,
            result.success ? "sent" : "failed",
            result.success ? null : (result.error || "Failed to send template message via Meta API"),
            senderPhoneId || null,
            senderPhone || null,
          ]
        );
        const savedMsg = msgRes.rows[0];

        const campRes = await db.query("SELECT user_id FROM campaigns WHERE id = $1", [campaignId]);
        const campaignOwnerId = campRes.rows[0]?.user_id || null;

        if (campaignOwnerId) {
          await db.query(
            `UPDATE contacts SET user_id = $1 WHERE id = $2 AND (user_id IS NULL OR user_id = $1)`,
            [campaignOwnerId, contactId]
          );
        }

        if (result.success) {
          await db.query(
            `UPDATE campaigns SET total_sent = total_sent + 1 WHERE id = $1`,
            [campaignId]
          );
        }

        if (io) {
          io.emit("campaign_progress", {
            campaignId,
            phone: to,
            sender_phone: senderPhone || null,
            sender_phone_id: senderPhoneId || null,
            success: result.success,
            error: result.error || null,
          });

          io.emit("new_message", {
            id: savedMsg?.id,
            contact_id: contactId,
            contact_phone: to,
            sender_phone_number: senderPhone || null,
            sender_phone_number_id: senderPhoneId || null,
            contact_name: null,
            contact_user_id: campaignOwnerId,
            direction: "outbound",
            message_body: `[Template: ${templateName}]`,
            media_url: mediaUrl,
            meta_message_id: result.messageId,
            status: result.success ? "sent" : "failed",
            timestamp: savedMsg?.timestamp || new Date().toISOString(),
          });
        }

        return result;
      },
      {
        connection,
        limiter: {
          max: 1,
          duration: 2000, 
        },
      }
    );

    campaignWorker.on("failed", (job, err) => {
      console.error(`❌ Campaign job ${job.id} failed:`, err.message);
    });

    console.log("✅ BullMQ campaign worker initialized");
    return true;
  } catch (err) {
    console.warn("⚠️  Redis connection failed, falling back to in-memory queue:", err.message);
    bullmqAvailable = false;
    return false;
  }
};





const isFatalPaymentOrAccountError = (result) => {
  const code = Number(result?.errorCode);
  if ([131042, 131031, 190, 10, 131045].includes(code)) {
    return true;
  }
  const msg = String(result?.error || "").toLowerCase();
  return (
    msg.includes("payment") ||
    msg.includes("billing") ||
    msg.includes("paid message account") ||
    msg.includes("business eligibility") ||
    msg.includes("account locked") ||
    msg.includes("account has been locked") ||
    msg.includes("account is locked") ||
    msg.includes("insufficient") ||
    msg.includes("credit line") ||
    msg.includes("session has expired") ||
    msg.includes("token expired") ||
    msg.includes("oauthexception") ||
    msg.includes("account suspended") ||
    msg.includes("account disabled")
  );
};

const isNonWhatsAppError = (result) => {
  const code = Number(result?.errorCode);
  if (code === 131026) return true;
  const msg = String(result?.error || "").toLowerCase();
  return msg.includes("undeliverable") || msg.includes("not on whatsapp") || msg.includes("131026");
};

const emitPausedState = async (campaignId, io, reason, message) => {
  const strCampaignId = String(campaignId);
  activeCampaigns.delete(strCampaignId);
  pausedCampaigns.delete(strCampaignId);
  await db.query("UPDATE campaigns SET status = 'paused' WHERE id = $1", [campaignId]).catch(() => {});
  if (io) {
    io.emit("campaign_status_changed", {
      campaignId,
      status: "paused",
      reason: reason || "manual",
      message: message || "Campaign paused.",
    });
  }
};

const processInMemory = async (
  messages,
  campaignId,
  templateName,
  languageCode,
  io,
  mediaId = null,
  mediaType = null,
  mediaUrl = null,
  customMetaConfig = null,
  senderPhoneId = null,
  senderPhone = null,
  options = {}
) => {
  const strCampaignId = String(campaignId);
  const maxConsecutiveFailures = Number(options.maxConsecutiveFailures) > 0 ? Number(options.maxConsecutiveFailures) : 3;
  const skipAlreadySentInCampaign = options.skipAlreadySentInCampaign !== false;
  let consecutiveFailures = 0;

  activeCampaigns.add(strCampaignId);
  pausedCampaigns.delete(strCampaignId);

  await db.query("UPDATE campaigns SET status = 'in_progress' WHERE id = $1", [campaignId]).catch(() => {});
  if (io) {
    io.emit("campaign_status_changed", { campaignId, status: "in_progress" });
  }

  const campRes = await db.query("SELECT user_id, name, contact_list_id FROM campaigns WHERE id = $1", [campaignId]);
  const campaignOwnerId = campRes.rows[0]?.user_id || null;
  const campaignName = campRes.rows[0]?.name || "Campaign";
  const contactListId = campRes.rows[0]?.contact_list_id || null;

  let components = [];
  if (mediaType && (mediaId || mediaUrl)) {
    const cleanMediaType = mediaType.toLowerCase();
    components.push({
      type: "header",
      parameters: [
        {
          type: cleanMediaType,
          [cleanMediaType]: mediaId ? { id: mediaId } : { link: mediaUrl },
        },
      ],
    });
  }

  for (let i = 0; i < messages.length; i++) {
    // Check if campaign was requested to pause
    if (pausedCampaigns.has(strCampaignId)) {
      console.log(`⏸️ Campaign "${campaignName}" (${campaignId}) paused manually.`);
      await emitPausedState(campaignId, io, "manual", `Campaign "${campaignName}" paused.`);
      return;
    }

    const { to, contactId, bodyParams } = messages[i];

    // Hard guarantee: never send twice to a contact who already received this campaign
    if (skipAlreadySentInCampaign) {
      const alreadySentCheck = await db.query(
        `SELECT 1 FROM messages
         WHERE campaign_id = $1 AND contact_id = $2 AND status IN ('sent', 'delivered', 'read')
         LIMIT 1`,
        [campaignId, contactId]
      );
      if (alreadySentCheck.rows.length > 0) {
        console.log(`⏩ Skipping ${to} - Already sent in campaign "${campaignName}".`);
        continue;
      }
    }

    // Check if contact has opted out (STOP)
    const optCheck = await db.query("SELECT is_opted_out FROM contacts WHERE id = $1", [contactId]);
    if (optCheck.rows[0]?.is_opted_out) {
      console.log(`⏩ Skipping ${to} - Contact has opted out of marketing (STOP).`);
      await db.query(
        `INSERT INTO messages (campaign_id, contact_id, direction, message_body, media_url, meta_message_id, status, error_message, timestamp)
         VALUES ($1, $2, 'outbound', $3, NULL, NULL, 'failed', 'Skipped: Recipient opted out of marketing (STOP)', NOW())`,
        [campaignId, contactId, `[Template: ${templateName}]`]
      );
      if (io) {
        io.emit("campaign_progress", {
          campaignId,
          phone: to,
          success: false,
          error: "Recipient opted out (STOP)",
        });
      }
      continue;
    }

    // Check & deduct per-message fund
    let fundTxId = null;
    if (campaignOwnerId) {
      const fundCheck = await checkAndDeductMessageFund(campaignOwnerId, {
        category: "marketing",
        recipientPhone: to,
        campaignId,
        customDescription: `Campaign "${campaignName}" to ${to}`,
      });

      if (!fundCheck.allowed) {
        const stopMsg = `Auto-paused: Wallet balance insufficient before sending to ${to}. Remaining recipients are safely unsent so you can resume after recharge.`;
        console.warn(`⏸️ ${stopMsg}`);
        await emitPausedState(campaignId, io, "insufficient_funds", stopMsg);
        return;
      }
      fundTxId = fundCheck.txId;

      if (io) {
        io.emit("wallet_updated", {
          user_id: campaignOwnerId,
          new_balance: fundCheck.newBalance,
          cost: fundCheck.cost,
          category: "marketing",
          type: "debit",
        });
      }
    }
    
    let messageComponents = [...components];
    if (bodyParams && bodyParams.length > 0) {
      messageComponents.push({
        type: "body",
        parameters: bodyParams
      });
    }

    try {
      const result = await sendTemplateMessage(to, templateName, languageCode, messageComponents, customMetaConfig);

      if (!result.success && campaignOwnerId && fundTxId) {
        await refundMessageFund(campaignOwnerId, fundTxId, result.error || "Meta Dispatch Failed");
        if (io) {
          io.emit("wallet_updated", {
            user_id: campaignOwnerId,
            type: "refund",
          });
        }
      }

      const msgRes = await db.query(
        `INSERT INTO messages (campaign_id, contact_id, direction, message_body, media_url, meta_message_id, status, error_message, timestamp, sender_phone_number_id, sender_phone_number)
         VALUES ($1, $2, 'outbound', $3, $4, $5, $6, $7, NOW(), $8, $9)
         RETURNING *`,
        [
          campaignId,
          contactId,
          `[Template: ${templateName}]`,
          mediaUrl || null,
          result.messageId || null,
          result.success ? "sent" : "failed",
          result.success ? null : (result.error || "Failed to send template message via Meta API"),
          senderPhoneId || null,
          senderPhone || null,
        ]
      );
      const savedMsg = msgRes.rows[0];

      if (campaignOwnerId) {
        await db.query(
          `UPDATE contacts SET user_id = $1 WHERE id = $2 AND (user_id IS NULL OR user_id = $1)`,
          [campaignOwnerId, contactId]
        );
      }

      if (result.success) {
        consecutiveFailures = 0;
        await db.query(
          `UPDATE campaigns SET total_sent = total_sent + 1 WHERE id = $1`,
          [campaignId]
        );
      }

      if (io) {
        try {
          const { invalidateDashboardCache } = require("../routes/dashboard");
          invalidateDashboardCache();
        } catch (e) {}

        io.emit("campaign_progress", {
          campaignId,
          phone: to,
          sender_phone: senderPhone || null,
          sender_phone_id: senderPhoneId || null,
          success: result.success,
          error: result.error || null,
        });

        io.emit("new_message", {
          id: savedMsg?.id,
          contact_id: contactId,
          contact_phone: to,
          sender_phone_number: senderPhone || null,
          sender_phone_number_id: senderPhoneId || null,
          contact_name: null,
          contact_user_id: campaignOwnerId,
          direction: "outbound",
          message_body: `[Template: ${templateName}]`,
          media_url: mediaUrl,
          meta_message_id: result.messageId,
          status: result.success ? "sent" : "failed",
          timestamp: savedMsg?.timestamp || new Date().toISOString(),
        });
      }

      if (!result.success) {
        if (isFatalPaymentOrAccountError(result)) {
          const stopMsg = `Auto-paused due to Meta payment/account error: ${result.error || "Payment or auth issue"}. Remaining contacts are untouched so you can resume once resolved.`;
          console.warn(`⏸️ ${stopMsg}`);
          await emitPausedState(campaignId, io, "meta_payment_error", stopMsg);
          return;
        }
        if (!isNonWhatsAppError(result)) {
          consecutiveFailures += 1;
          if (consecutiveFailures >= maxConsecutiveFailures) {
            const stopMsg = `Auto-paused after ${consecutiveFailures} consecutive failures (latest: ${result.error || "Unknown error"}). You can resume and retry failed recipients when ready.`;
            console.warn(`⏸️ ${stopMsg}`);
            await emitPausedState(campaignId, io, "consecutive_failures", stopMsg);
            return;
          }
        }
      }
    } catch (error) {
      console.error(`Error sending message to ${to}:`, error);
      if (campaignOwnerId && fundTxId) {
        await refundMessageFund(campaignOwnerId, fundTxId, error.message || "Unexpected dispatch error").catch(() => {});
      }
      await db.query(
        `INSERT INTO messages (campaign_id, contact_id, direction, message_body, media_url, meta_message_id, status, error_message, timestamp, sender_phone_number_id, sender_phone_number)
         VALUES ($1, $2, 'outbound', $3, $4, NULL, 'failed', $5, NOW(), $6, $7)`,
        [
          campaignId,
          contactId,
          `[Template: ${templateName}]`,
          mediaUrl || null,
          error.message || "Unexpected error while sending template message",
          senderPhoneId || null,
          senderPhone || null,
        ]
      ).catch(() => {});

      consecutiveFailures += 1;
      if (consecutiveFailures >= maxConsecutiveFailures) {
        const stopMsg = `Auto-paused after ${consecutiveFailures} consecutive errors (latest: ${error.message || "Unexpected error"}).`;
        console.warn(`⏸️ ${stopMsg}`);
        await emitPausedState(campaignId, io, "consecutive_failures", stopMsg);
        return;
      }
    }

    
    if (i < messages.length - 1) {
      // Ultra-fast turbo pacing: 100ms-200ms dynamic jitter (~5-10 msgs/sec), 500ms breather every 100 messages
      if ((i + 1) % 100 === 0) {
        console.log(`⚡ Campaign turbo pacing: 500ms breather after 100 messages (processed ${i + 1}/${messages.length})...`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      } else {
        const dynamicDelay = 100 + Math.floor(Math.random() * 100);
        await new Promise((resolve) => setTimeout(resolve, dynamicDelay));
      }
    }
  }

  // Finished this batch — check if more unsent/retryable contacts remain in the list
  let remainingCount = 0;
  if (contactListId) {
    try {
      const remRes = await db.query(
        `SELECT COUNT(*)::int AS cnt
         FROM contact_list_members clm
         JOIN contacts c ON clm.contact_id = c.id
         WHERE clm.list_id = $1
           AND COALESCE(c.is_opted_out, false) = false
           AND NOT EXISTS (
             SELECT 1 FROM messages m
             WHERE m.campaign_id = $2
               AND m.contact_id = c.id
               AND m.status IN ('sent', 'delivered', 'read')
           )
           AND NOT EXISTS (
             SELECT 1 FROM messages m
             WHERE m.campaign_id = $2
               AND m.contact_id = c.id
               AND m.status = 'failed'
               AND (
                 LOWER(COALESCE(m.error_message, '')) LIKE '%undeliverable%'
                 OR LOWER(COALESCE(m.error_message, '')) LIKE '%not on whatsapp%'
                 OR LOWER(COALESCE(m.error_message, '')) LIKE '%131026%'
                 OR LOWER(COALESCE(m.error_message, '')) LIKE '%opted out%'
               )
           )`,
        [contactListId, campaignId]
      );
      remainingCount = remRes.rows[0]?.cnt || 0;
    } catch (e) {}
  }

  if (remainingCount > 0) {
    await emitPausedState(
      campaignId,
      io,
      "batch_complete",
      `Batch complete! ${remainingCount} recipient(s) still remaining — click Resume to continue.`
    );
  } else {
    activeCampaigns.delete(strCampaignId);
    pausedCampaigns.delete(strCampaignId);
    await db.query("UPDATE campaigns SET status = 'completed' WHERE id = $1", [campaignId]).catch(() => {});
    if (io) {
      io.emit("campaign_status_changed", { campaignId, status: "completed" });
    }
  }
};





const processCampaign = async (
  messages,
  campaignId,
  templateName,
  languageCode,
  io,
  mediaId = null,
  mediaType = null,
  mediaUrl = null,
  customMetaConfig = null,
  senderPhoneId = null,
  senderPhone = null,
  options = {}
) => {
  if (bullmqAvailable && campaignQueue) {
    console.log(`📨 Enqueueing ${messages.length} messages via BullMQ`);
    for (const msg of messages) {
      await campaignQueue.add("send-template", {
        to: msg.to,
        contactId: msg.contactId,
        templateName,
        languageCode,
        campaignId,
        mediaId,
        mediaType,
        mediaUrl,
        bodyParams: msg.bodyParams,
        customMetaConfig,
        senderPhoneId,
        senderPhone,
      });
    }
  } else {
    console.log(`📨 Processing ${messages.length} messages in-memory`);
    processInMemory(
      messages,
      campaignId,
      templateName,
      languageCode,
      io,
      mediaId,
      mediaType,
      mediaUrl,
      customMetaConfig,
      senderPhoneId,
      senderPhone,
      options
    ).catch((err) => {
      console.error("❌ In-memory campaign processing error:", err);
    });
  }
};

module.exports = {
  initBullMQ,
  processCampaign,
  processInMemory,
  pauseCampaign,
  resumeCampaignState,
  isCampaignActive,
};
