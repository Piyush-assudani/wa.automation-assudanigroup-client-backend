/**
 * What happens when a customer writes or a tick changes. Shared by the official
 * number (Meta webhook) and by linked WhatsApp Web numbers, so both behave the same.
 */
const db = require("../db");
const { emitToTenant } = require("./realtime");
const { settleClaim } = require("./campaignClaims");

const STATUS_PRIORITY = { failed: 0, sent: 1, delivered: 2, read: 3 };
const OPT_OUT = ["stop", "unsubscribe", "stop promotions", "stoppromotions", "opt out", "optout", "roko", "band karo"];
const OPT_IN = ["start", "unstop", "subscribe", "opt in", "optin", "chalu karo"];

const clearDashboard = () => require("../routes/dashboard").invalidateDashboardCache();

/** Saves (or finds) the person. A name the client saved is never replaced by a profile name. */
const upsertContact = async (phone, name, tenantId) => {
  const result = await db.query(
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
    [phone, name || null, tenantId]
  );
  return result.rows[0];
};

/**
 * Saves a message that did not start in this panel: one from a customer, or one the
 * owner typed on their own phone (`direction: "outbound"`, linked numbers only).
 */
const saveIncoming = async (io, m) => {
  const outbound = m.direction === "outbound";
  const contact = await upsertContact(m.from, m.contactName, m.tenantId);

  if (!outbound) {
    const text = (m.body || "").trim().toLowerCase();
    if (OPT_OUT.includes(text)) {
      await db.query("UPDATE contacts SET is_opted_out = TRUE, opted_out_at = NOW() WHERE id = $1", [contact.id]);
    } else if (OPT_IN.includes(text)) {
      await db.query("UPDATE contacts SET is_opted_out = FALSE, opted_out_at = NULL WHERE id = $1", [contact.id]);
    }
  }

  const status = outbound ? "sent" : "delivered";
  const result = await db.query(
    `INSERT INTO messages (contact_id, direction, message_body, media_url, meta_message_id, status, timestamp,
       sender_phone_number_id, sender_phone_number, user_id, reply_to_meta_id)
     VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7::numeric), $8, $9, $10, $11)
     RETURNING *`,
    [
      contact.id, outbound ? "outbound" : "inbound", m.body, m.mediaUrl || null, m.messageId, status,
      m.timestamp, m.phoneId, m.phone, m.tenantId, m.replyTo || null,
    ]
  );
  const saved = result.rows[0];

  clearDashboard();
  emitToTenant(io, m.tenantId, "new_message", {
    id: saved.id,
    contact_id: contact.id,
    contact_phone: contact.phone_number,
    contact_name: contact.name,
    contact_user_id: m.tenantId || contact.user_id,
    direction: saved.direction,
    message_body: saved.message_body,
    media_url: saved.media_url,
    meta_message_id: saved.meta_message_id,
    reply_to_meta_id: saved.reply_to_meta_id,
    sender_phone_number_id: saved.sender_phone_number_id,
    sender_phone_number: saved.sender_phone_number,
    status,
    timestamp: saved.timestamp,
  });
  return saved;
};

const refundFailed = async (io, message, reason) => {
  try {
    const tx = await db.query(
      `SELECT id, user_id FROM public.wallet_transactions
       WHERE message_id = $1 AND type = 'debit' AND status = 'completed' LIMIT 1`,
      [message.id]
    );
    if (!tx.rows[0]) return;
    const { refundMessageFund } = require("../routes/billing");
    await refundMessageFund(tx.rows[0].user_id, tx.rows[0].id, reason || "WhatsApp delivery failed");
    emitToTenant(io, tx.rows[0].user_id, "wallet_updated", { user_id: tx.rows[0].user_id, type: "refund" });
  } catch (err) {
    console.warn("Refund skipped:", err.message);
  }
};

/**
 * Applies a tick. `ref` is our own message id, which Meta sends back to us; it finds
 * messages whose WhatsApp id we never received because the connection broke.
 */
const applyStatus = async (io, { messageId, status, error = null, phoneId = null, ref = null, retryLookup = true }) => {
  if (!(status in STATUS_PRIORITY)) return false;
  const find = async () => {
    const result = await db.query(
      `SELECT m.id, m.status, m.contact_id, m.campaign_id, COALESCE(m.user_id, cmp.user_id, c.user_id) AS owner_id,
              c.phone_number
       FROM messages m
       LEFT JOIN campaigns cmp ON cmp.id = m.campaign_id
       LEFT JOIN contacts c ON c.id = m.contact_id
       WHERE m.direction = 'outbound' AND (m.meta_message_id = $1 OR (m.id = $3::uuid AND m.meta_message_id IS NULL))
         AND ($2::text IS NULL OR m.sender_phone_number_id = $2)
       LIMIT 1`,
      [messageId, phoneId, ref]
    );
    return result.rows[0];
  };
  let message = await find();
  if (!message && retryLookup) {
    // A status can arrive before our own insert has finished
    await new Promise((resolve) => setTimeout(resolve, 1500));
    message = await find();
  }
  if (!message) return false;

  const current = STATUS_PRIORITY[message.status] ?? -1;
  // Ticks only move forward, and a message that has arrived can no longer fail
  if (status === "failed" ? message.status !== "sent" : STATUS_PRIORITY[status] <= current) return false;

  const updated = await db.query(
    `UPDATE messages SET status = $1, error_message = $3, meta_message_id = COALESCE(meta_message_id, $4)
     WHERE id = $2 AND status = $5 RETURNING id`,
    [status, message.id, status === "failed" ? error : null, messageId, message.status]
  );
  if (!updated.rowCount) return applyStatus(io, { messageId, status, error, phoneId, ref, retryLookup: false });

  if (message.campaign_id) {
    if (status === "failed") await settleClaim(message.campaign_id, message.contact_id, "failed");
    else if (message.status === "failed") await settleClaim(message.campaign_id, message.contact_id, "sent");
  }
  if (status === "failed") {
    await refundFailed(io, message, error);
    if (message.campaign_id && /rate limit|throughput|130429|131048/i.test(error || "")) {
      require("./campaignProcessor").slowDown(message.campaign_id);
    }
  }

  clearDashboard();
  emitToTenant(io, message.owner_id, "message_status", {
    meta_message_id: messageId,
    contact_id: message.contact_id,
    campaign_id: message.campaign_id,
    status,
    error_message: status === "failed" ? error : null,
    recipient: message.phone_number,
  });
  return true;
};

module.exports = { saveIncoming, applyStatus, upsertContact };
