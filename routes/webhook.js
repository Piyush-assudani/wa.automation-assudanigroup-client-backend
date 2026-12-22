const express = require("express");
const router = express.Router();
const db = require("../db");
const { downloadMediaFromMeta } = require("../services/metaApi");
const { uploadBufferToServer } = require("../services/localStorageService");
const { emitToTenant } = require("../services/realtime");
const crypto = require("crypto");
const { invalidateDashboardCache } = require("./dashboard");

// Status hierarchy — higher number = more progressed
const STATUS_PRIORITY = {
  failed: 0,
  sent: 1,
  delivered: 2,
  read: 3,
};

// Messages being handled right now (Meta re-sends a webhook it thinks was missed)
const inFlight = new Set();

/** Checks Meta's signature when META_APP_SECRET is configured. */
const hasValidSignature = (req) => {
  const secret = process.env.META_APP_SECRET;
  if (!secret) return true;
  const expected = Buffer.from(
    "sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody || "").digest("hex")
  );
  const received = Buffer.from(String(req.headers["x-hub-signature-256"] || ""));
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
};

/**
 * Credentials and possible owners of the number a customer wrote to.
 * An empty owner list means it is the shared company number.
 */
const resolveReceiver = async (phoneId) => {
  if (!phoneId) return { owners: [], config: null };
  const result = await db.query(
    `SELECT user_id, phone_number_id, access_token FROM public.user_whatsapp_channels WHERE phone_number_id = $1
     UNION ALL
     SELECT id, meta_phone_number_id, meta_access_token FROM public.users
     WHERE meta_phone_number_id = $1 AND meta_access_token IS NOT NULL AND whatsapp_mode = 'personal'`,
    [phoneId]
  );
  return {
    owners: [...new Set(result.rows.map((r) => r.user_id))],
    config: result.rows[0] ? { phoneId, token: result.rows[0].access_token.trim() } : null,
  };
};

/** Decides which workspace an inbound message belongs to. */
const resolveTenant = async (phone, contact, owners) => {
  if (owners.length === 1) return owners[0];
  const allowed = (id) => id && (owners.length === 0 || owners.includes(id));

  // Shared number: whoever messaged this person last is who they are replying to
  if (contact) {
    const last = await db.query(
      `SELECT COALESCE(m.user_id, cmp.user_id) AS user_id
       FROM messages m LEFT JOIN campaigns cmp ON cmp.id = m.campaign_id
       WHERE m.contact_id = $1 AND m.direction = 'outbound' AND m.status <> 'failed'
         AND COALESCE(m.user_id, cmp.user_id) IS NOT NULL
         AND ($2::uuid[] = '{}' OR COALESCE(m.user_id, cmp.user_id) = ANY($2::uuid[]))
       ORDER BY m.timestamp DESC NULLS LAST LIMIT 1`,
      [contact.id, owners]
    );
    if (last.rows[0]) return last.rows[0].user_id;
    if (allowed(contact.user_id)) return contact.user_id;

    const list = await db.query(
      `SELECT cl.user_id FROM contact_list_members clm
       JOIN contact_lists cl ON cl.id = clm.list_id
       WHERE clm.contact_id = $1 AND cl.user_id IS NOT NULL
         AND ($2::uuid[] = '{}' OR cl.user_id = ANY($2::uuid[]))
       ORDER BY cl.created_at DESC LIMIT 1`,
      [contact.id, owners]
    );
    if (list.rows[0]) return list.rows[0].user_id;
  }
  return owners[0] || null;
};



router.get("/", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.WEBHOOK_VERIFY_TOKEN) {
    console.log("✅ Webhook verified successfully");
    return res.status(200).send(challenge);
  }

  console.warn("❌ Webhook verification failed");
  return res.status(403).json({ error: "Verification failed" });
});



router.post("/", async (req, res) => {
  if (!hasValidSignature(req)) return res.status(401).json({ error: "Invalid signature" });

  // Always respond 200 immediately to Meta
  res.status(200).json({ status: "received" });

  try {
    const body = req.body;

    // Log the entire webhook payload for debugging
    try {
      await db.query('INSERT INTO webhook_logs (payload) VALUES ($1)', [JSON.stringify(body)]);
    } catch (logErr) {
      console.error("Failed to insert webhook log:", logErr);
    }

    if (!body?.object || !Array.isArray(body.entry)) {
      return;
    }

    // Process ALL entries and ALL changes (not just the first one)
    for (const entry of body.entry) {
      if (!entry.changes) continue;

      for (const change of entry.changes) {
        const value = change.value;
        if (!value) continue;

        // ─── Handle incoming messages ───
        if (value.messages && value.messages.length > 0) {
          const destPhoneId = value.metadata?.phone_number_id || null;
          const destPhone = value.metadata?.display_phone_number || null;
          const receiver = await resolveReceiver(destPhoneId);

          for (const message of value.messages) {
            let claimed = false;
            try {
              const from = message.from;
              const wamid = message.id;
              if (wamid) {
                if (inFlight.has(wamid)) continue;
                inFlight.add(wamid);
                claimed = true;
                const seen = await db.query("SELECT 1 FROM messages WHERE meta_message_id = $1 LIMIT 1", [wamid]);
                if (seen.rows.length > 0) continue;
              }
              const suppliedTimestamp = Number(message.timestamp);
              const timestamp =
                Number.isFinite(suppliedTimestamp) && suppliedTimestamp > 0
                  ? suppliedTimestamp >= 1e12
                    ? suppliedTimestamp / 1000
                    : suppliedTimestamp
                  : Date.now() / 1000;

              if (!Number.isFinite(suppliedTimestamp) || suppliedTimestamp <= 0) {
                console.warn(`⚠️ Invalid inbound timestamp for ${wamid}; using webhook receive time`);
              }

              let messageBody = "";
              let mediaUrl = null;
              let mediaIdToDownload = null;
              let resourceType = "auto";

              if (message.type === "text" && message.text) {
                messageBody = message.text.body;
              } else if (message.type === "image") {
                messageBody = message.image.caption || "[Image]";
                mediaIdToDownload = message.image.id;
                resourceType = "image";
              } else if (message.type === "video") {
                messageBody = message.video.caption || "[Video]";
                mediaIdToDownload = message.video.id;
                resourceType = "video";
              } else if (message.type === "audio") {
                messageBody = "[Audio]";
                mediaIdToDownload = message.audio.id;
                resourceType = "video";
              } else if (message.type === "document") {
                messageBody = message.document.caption || "[Document]";
                mediaIdToDownload = message.document.id;
                resourceType = "raw";
              } else if (message.type === "location") {
                messageBody = "[Location]";
              } else if (message.type === "sticker") {
                messageBody = "[Sticker]";
                mediaIdToDownload = message.sticker.id;
                resourceType = "image";
              } else if (message.type === "interactive") {
                if (message.interactive.type === "button_reply") {
                  messageBody = message.interactive.button_reply.title || message.interactive.button_reply.id;
                } else if (message.interactive.type === "list_reply") {
                  messageBody = message.interactive.list_reply.title || message.interactive.list_reply.id;
                } else {
                  messageBody = "[Interactive Response]";
                }
              } else if (message.type === "button") {
                messageBody = message.button?.text || message.button?.payload || "Thank You";
              } else if (message.type === "reaction") {
                messageBody = message.reaction?.emoji || "👍";
              } else {
                messageBody = `[${message.type || "Unknown"}]`;
              }

              // Download & upload media if present
              if (mediaIdToDownload) {
                try {
                  const mediaData = await downloadMediaFromMeta(mediaIdToDownload, receiver.config);
                  if (mediaData && mediaData.buffer) {
                    mediaUrl = await uploadBufferToServer(mediaData.buffer, "inbound", mediaData.mimeType || resourceType);
                  }
                } catch (mediaErr) {
                  console.error("❌ Failed to process inbound media:", mediaErr);
                }
              }

              // Get contact name from webhook payload
              let contactName = null;
              if (value.contacts && value.contacts.length > 0) {
                const contactInfo = value.contacts.find((c) => c.wa_id === from);
                if (contactInfo && contactInfo.profile) {
                  contactName = contactInfo.profile.name;
                }
              }

              const existingContact = await db.query(
                "SELECT id, name, user_id FROM contacts WHERE phone_number = $1",
                [from]
              );
              const tenantId = await resolveTenant(from, existingContact.rows[0], receiver.owners);

              // Never overwrite a name the client saved with the customer's own profile name
              const contactResult = await db.query(
                `INSERT INTO contacts (phone_number, name, user_id)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (phone_number)
                 DO UPDATE SET
                   name = CASE
                     WHEN contacts.name IS NULL OR contacts.name IN ('', 'Unknown') OR contacts.name ~ '^Contact [0-9]{4}$'
                     THEN COALESCE(EXCLUDED.name, contacts.name)
                     ELSE contacts.name
                   END,
                   user_id = COALESCE(contacts.user_id, EXCLUDED.user_id)
                 RETURNING id, phone_number, name, user_id`,
                [from, contactName, tenantId]
              );
              const contact = contactResult.rows[0];

              // Meta Marketing Opt-Out (STOP) & Opt-In (START) Detection
              const cleanText = (messageBody || "").trim().toLowerCase();
              const OPT_OUT_KEYWORDS = ["stop", "unsubscribe", "stop promotions", "stoppromotions", "opt out", "optout", "roko", "band karo"];
              const OPT_IN_KEYWORDS = ["start", "unstop", "subscribe", "opt in", "optin", "chalu karo"];

              if (OPT_OUT_KEYWORDS.includes(cleanText)) {
                await db.query(
                  "UPDATE contacts SET is_opted_out = TRUE, opted_out_at = NOW() WHERE id = $1",
                  [contact.id]
                );
                console.log(`🛑 Contact ${from} requested Opt-Out (STOP). Marked as opted-out.`);
              } else if (OPT_IN_KEYWORDS.includes(cleanText)) {
                await db.query(
                  "UPDATE contacts SET is_opted_out = FALSE, opted_out_at = NULL WHERE id = $1",
                  [contact.id]
                );
                console.log(`✅ Contact ${from} requested Opt-In (START). Resumed.`);
              }

              // Save the message with receiver phone number details
              const msgResult = await db.query(
                `INSERT INTO messages (contact_id, direction, message_body, media_url, meta_message_id, status, timestamp, sender_phone_number_id, sender_phone_number, user_id, reply_to_meta_id)
                 VALUES ($1, 'inbound', $2, $3, $4, 'delivered', to_timestamp($5::numeric), $6, $7, $8, $9)
                 RETURNING *`,
                [contact.id, messageBody, mediaUrl, wamid, timestamp, destPhoneId, destPhone, tenantId, message.context?.id || message.reaction?.message_id || null]
              );

              const savedMessage = msgResult.rows[0];

              // Emit via Socket.IO with multi-tenant contact_user_id
              const io = req.app.get("io");
              if (io) {
                invalidateDashboardCache();
                emitToTenant(io, tenantId, "new_message", {
                  id: savedMessage.id,
                  contact_id: contact.id,
                  contact_phone: contact.phone_number,
                  contact_name: contact.name,
                  contact_user_id: tenantId || contact.user_id,
                  direction: "inbound",
                  message_body: messageBody,
                  media_url: mediaUrl,
                  meta_message_id: wamid,
                  reply_to_meta_id: savedMessage.reply_to_meta_id,
                  status: "delivered",
                  timestamp: savedMessage.timestamp,
                });
              }

              console.log(`📥 Inbound ${message.type} message saved (${savedMessage.id})`);
            } catch (msgErr) {
              console.error("❌ Error processing individual inbound message:", msgErr);
            } finally {
              if (claimed) inFlight.delete(message.id);
            }
          }
        }

        // ─── Handle status updates (sent / delivered / read / failed) ───
        if (value.statuses && value.statuses.length > 0) {
          for (const status of value.statuses) {
            try {
              const metaMessageId = status.id;
              const newStatus = status.status;
              const recipientId = status.recipient_id;

              if (!["sent", "delivered", "read", "failed"].includes(newStatus)) {
                console.log(`⚠️ Unknown status "${newStatus}" for ${metaMessageId}, skipping`);
                continue;
              }

              // Only upgrade status, never downgrade
              // e.g., don't go from "read" back to "delivered"
              const findMessage = () =>
                db.query(
                  `SELECT m.status, m.contact_id, m.campaign_id, COALESCE(m.user_id, cmp.user_id, c.user_id) AS owner_id
                   FROM messages m
                   LEFT JOIN campaigns cmp ON cmp.id = m.campaign_id
                   LEFT JOIN contacts c ON c.id = m.contact_id
                   WHERE m.meta_message_id = $1`,
                  [metaMessageId]
                );
              let existing = await findMessage();
              if (existing.rows.length === 0) {
                // Meta can report a status before our own insert has finished
                await new Promise((resolve) => setTimeout(resolve, 1500));
                existing = await findMessage();
              }

              if (existing.rows.length === 0) {
                console.log(`⚠️ No message found for wamid ${metaMessageId} (status: ${newStatus})`);
                continue;
              }

              const currentStatus = existing.rows[0].status;
              const currentPriority = STATUS_PRIORITY[currentStatus] ?? -1;
              const newPriority = STATUS_PRIORITY[newStatus] ?? -1;

              // Special case: "failed" always overrides
              if (newStatus !== "failed" && newPriority <= currentPriority) {
                console.log(`ℹ️ Skipping status downgrade: ${currentStatus} → ${newStatus} for ${metaMessageId}`);
                continue;
              }

              // Extract error message if failed
              let errorMsg = null;
              if (newStatus === "failed" && status.errors && status.errors.length > 0) {
                const errObj = status.errors[0];
                const details = errObj.error_data?.details;
                const baseMsg = errObj.message || errObj.title || "Unknown error";
                errorMsg = details ? `${baseMsg} (${details})` : baseMsg;
              }

              await db.query(
                `UPDATE messages SET status = $1, error_message = COALESCE($3, error_message) WHERE meta_message_id = $2`,
                [newStatus, metaMessageId, errorMsg]
              );

              // Auto-refund message fund if message delivery failed at Meta
              if (newStatus === "failed") {
                try {
                  const txCheck = await db.query(
                    `SELECT wt.id, wt.user_id 
                     FROM public.wallet_transactions wt
                     JOIN public.messages m ON wt.message_id = m.id
                     WHERE m.meta_message_id = $1 AND wt.type = 'debit' AND wt.status = 'completed'
                     LIMIT 1`,
                    [metaMessageId]
                  );
                  if (txCheck.rows.length > 0) {
                    const { refundMessageFund } = require("./billing");
                    await refundMessageFund(txCheck.rows[0].user_id, txCheck.rows[0].id, errorMsg || "Meta delivery failed");
                    emitToTenant(req.app.get("io"), txCheck.rows[0].user_id, "wallet_updated", {
                      user_id: txCheck.rows[0].user_id,
                      type: "refund",
                    });
                    console.log(`💰 Auto-refunded wallet transaction for failed message ${metaMessageId}`);
                  }
                } catch (rErr) {
                  console.warn("Notice: refund hook skipped:", rErr.message);
                }
              }

              console.log(`📊 Status updated: ${currentStatus} → ${newStatus} for ${recipientId} (${metaMessageId})${errorMsg ? ` [${errorMsg}]` : ''}`);

              // Emit via Socket.IO for real-time tick updates
              const io = req.app.get("io");
              if (io) {
                invalidateDashboardCache();
                emitToTenant(io, existing.rows[0].owner_id, "message_status", {
                  meta_message_id: metaMessageId,
                  contact_id: existing.rows[0].contact_id,
                  campaign_id: existing.rows[0].campaign_id,
                  status: newStatus,
                  error_message: errorMsg,
                  recipient: recipientId,
                });
              }
            } catch (statusErr) {
              console.error("❌ Error processing individual status update:", statusErr);
            }
          }
        }
      }
    }
  } catch (err) {
    console.error("❌ Webhook processing error:", err);
  }
});


module.exports = router;
