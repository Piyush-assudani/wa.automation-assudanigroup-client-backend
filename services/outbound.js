/** One message to one person, whether it was typed in Chats or came through the API. */
const db = require("../db");
const { emitToTenant } = require("./realtime");
const { checkAndDeductMessageFund, refundMessageFund, linkFundToMessage } = require("../routes/billing");
const { invalidateDashboardCache } = require("../routes/dashboard");

/**
 * Charge, send, refund if it fails, save, and tell the workspace.
 * Linked WhatsApp Web numbers cost nothing per message, so the wallet is left alone.
 * Returns { status, body } for the HTTP reply.
 */
const deliverMessage = async (io, {
  contact, ownerId, payerId, category, description, body, mediaUrl = null, config, send,
  replyTo = null, templateParams = null, clientRef, apiKeyId = null,
}) => {
  const isWeb = config?.kind === "web";
  let fund = { allowed: true, txId: null };
  if (!isWeb) {
    fund = await checkAndDeductMessageFund(payerId, {
      category,
      recipientPhone: contact.phone_number,
      recipientName: contact.name,
      customDescription: description,
    });
    if (!fund.allowed) {
      return {
        status: 402,
        body: { error: fund.error || "Insufficient wallet balance. Please recharge funds.", balance: fund.balance },
      };
    }
    emitToTenant(io, payerId, "wallet_updated", {
      user_id: payerId, new_balance: fund.newBalance, cost: fund.cost, category, type: "debit",
    });
  }

  let result;
  let usedConfig = config;
  try {
    result = await send(config);
    usedConfig = result.config || config;
  } catch (err) {
    result = { success: false, error: err.message };
  }

  if (!result.success) {
    if (fund.txId) {
      await refundMessageFund(payerId, fund.txId, result.error || "WhatsApp send failed");
      emitToTenant(io, payerId, "wallet_updated", { user_id: payerId, type: "refund" });
    }
    return {
      // Never 502 or 504: Cloudflare swaps those answers for its own page and the real reason is lost
      status: result.offline ? 409 : 422,
      body: {
        error: result.offline ? result.error : isWeb ? "WhatsApp did not accept the message." : "Failed to send message via Meta API",
        details: result.error,
        ...(result.uncertain ? { uncertain: true } : {}),
      },
    };
  }

  const inserted = await db.query(
    `INSERT INTO messages (contact_id, user_id, direction, message_body, media_url, meta_message_id, status,
       timestamp, sender_phone_number_id, sender_phone_number, reply_to_meta_id, template_params, api_key_id)
     VALUES ($1, $2, 'outbound', $3, $4, $5, 'sent', NOW(), $6, $7, $8, $9, $10)
     RETURNING *`,
    [
      contact.id, ownerId, body, mediaUrl, result.messageId,
      usedConfig?.phoneId || process.env.WHATSAPP_PHONE_NUMBER_ID || null,
      usedConfig?.displayPhone || null,
      replyTo,
      templateParams && JSON.stringify(templateParams),
      apiKeyId,
    ]
  );
  const saved = inserted.rows[0];
  await linkFundToMessage(fund.txId, saved.id).catch((err) => console.error("Could not link wallet entry:", err.message));

  invalidateDashboardCache();
  emitToTenant(io, ownerId, "new_message", {
    id: saved.id,
    contact_id: contact.id,
    contact_phone: contact.phone_number,
    contact_name: contact.name,
    contact_user_id: ownerId,
    direction: "outbound",
    message_body: body,
    media_url: mediaUrl,
    meta_message_id: result.messageId,
    reply_to_meta_id: replyTo,
    template_params: templateParams,
    sender_phone_number_id: saved.sender_phone_number_id,
    sender_phone_number: saved.sender_phone_number,
    status: "sent",
    timestamp: saved.timestamp,
    client_ref: clientRef,
  });
  return { status: 201, body: saved };
};

module.exports = { deliverMessage };
