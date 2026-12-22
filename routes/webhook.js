const express = require("express");
const router = express.Router();
const db = require("../db");
const { downloadMediaFromMeta } = require("../services/metaApi");
const { uploadBufferToServer } = require("../services/localStorageService");
const { saveIncoming, applyStatus } = require("../services/deliveryEvents");
const { isValidUuid } = require("../services/tenancy");
const crypto = require("crypto");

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
 * `shared` means several workspaces send from it: the company number, even when a client has also saved it as their own.
 */
const resolveReceiver = async (phoneId) => {
  if (!phoneId) return { owners: [], shared: true, config: null };
  const result = await db.query(
    `SELECT user_id, phone_number_id, access_token FROM public.user_whatsapp_channels WHERE phone_number_id = $1 AND kind = 'meta'
     UNION ALL
     SELECT id, meta_phone_number_id, meta_access_token FROM public.users
     WHERE meta_phone_number_id = $1 AND meta_access_token IS NOT NULL AND whatsapp_mode = 'personal'`,
    [phoneId]
  );
  return {
    owners: [...new Set(result.rows.map((r) => r.user_id))],
    shared: phoneId === process.env.WHATSAPP_PHONE_NUMBER_ID,
    // For the company number the server's own token is the current one
    config: result.rows[0] && phoneId !== process.env.WHATSAPP_PHONE_NUMBER_ID ? { phoneId, token: result.rows[0].access_token.trim() } : null,
  };
};

/** Decides which workspace an inbound message belongs to. */
const resolveTenant = async (contact, { owners: numberOwners, shared }) => {
  if (numberOwners.length === 1 && !shared) return numberOwners[0];
  const owners = shared ? [] : numberOwners;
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
  return numberOwners[0] || null;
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
              const tenantId = await resolveTenant(existingContact.rows[0], receiver);

              const savedMessage = await saveIncoming(req.app.get("io"), {
                from,
                contactName,
                messageId: wamid,
                timestamp,
                body: messageBody,
                mediaUrl,
                replyTo: message.context?.id || message.reaction?.message_id || null,
                phoneId: destPhoneId,
                phone: destPhone,
                tenantId,
              });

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
              const failure = status.status === "failed" ? status.errors?.[0] : null;
              const reason = failure && (failure.message || failure.title || "Unknown error");
              const details = failure?.error_data?.details;
              const changed = await applyStatus(req.app.get("io"), {
                messageId: status.id,
                status: status.status,
                error: failure ? (details ? `${reason} (${details})` : reason) : null,
                ref: isValidUuid(status.biz_opaque_callback_data) ? status.biz_opaque_callback_data : null,
              });
              if (changed) console.log(`📊 ${status.id} is now ${status.status}`);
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
