/**
 * Rules shared by launch, resume, retry and the scheduler: who still has to be
 * messaged, from which number, with which template settings, and at what price.
 */
const db = require("../db");
const { getTemplates } = require("./metaApi");
const { getTenantMetaConfig } = require("../middleware/authMiddleware");
const { isMasterAdmin } = require("./tenancy");
const { getRate } = require("../routes/billing");

const DELIVERED = "('sent', 'delivered', 'read')";

/** SQL: failures that will fail again however often they are retried. */
const permanentFailureSql = (alias) => `(
  LOWER(COALESCE(${alias}.error_message, '')) LIKE '%undeliverable%'
  OR LOWER(COALESCE(${alias}.error_message, '')) LIKE '%not on whatsapp%'
  OR LOWER(COALESCE(${alias}.error_message, '')) LIKE '%131026%'
  OR LOWER(COALESCE(${alias}.error_message, '')) LIKE '%opted out%'
)`;

/** SQL: every list of campaign `c`. Older campaigns stored only one. */
const listIdsSql = (c) => `COALESCE(${c}.contact_list_ids, ARRAY[${c}.contact_list_id])`;

/** SQL condition: contact `ct` was already messaged by this tenant outside campaign `c`. */
const messagedElsewhereSql = (c, ct) => `EXISTS (
  SELECT 1 FROM public.messages pm
  LEFT JOIN public.campaigns pc ON pc.id = pm.campaign_id
  WHERE pm.contact_id = ${ct}.id
    AND pm.direction = 'outbound'
    AND pm.status IN ${DELIVERED}
    AND pm.campaign_id IS DISTINCT FROM ${c}.id
    AND COALESCE(pm.user_id, pc.user_id, ${c}.user_id) IS NOT DISTINCT FROM ${c}.user_id
)`;

/** SQL condition: contact `ct` of campaign `c` still has to be messaged. */
const remainingSql = (c, ct, { includeFailed = true } = {}) => `(
  COALESCE(${ct}.is_opted_out, false) = false
  AND NOT EXISTS (
    SELECT 1 FROM public.messages rm
    WHERE rm.campaign_id = ${c}.id AND rm.contact_id = ${ct}.id
      AND ${
        includeFailed
          ? `(rm.status IN ${DELIVERED} OR (rm.status = 'failed' AND ${permanentFailureSql("rm")}))`
          : "TRUE"
      }
  )
  AND NOT (COALESCE(${c}.skip_already_sent, false) AND ${messagedElsewhereSql(c, ct)})
)`;

const fetchRemainingContacts = async (campaignId, options = {}) => {
  const result = await db.query(
    `SELECT ct.id, ct.phone_number, ct.name, ct.city,
            EXISTS (
              SELECT 1 FROM public.messages fm
              WHERE fm.campaign_id = c.id AND fm.contact_id = ct.id AND fm.status = 'failed'
            ) AS was_failed
     FROM public.campaigns c
     JOIN public.contacts ct ON ct.id IN (
       SELECT clm.contact_id FROM public.contact_list_members clm
       WHERE clm.list_id = ANY(${listIdsSql("c")})
     )
     WHERE c.id = $1 AND ${remainingSql("c", "ct", options)}
     ORDER BY was_failed DESC, ct.id ASC`,
    [campaignId]
  );
  return result.rows;
};

const countRemainingContacts = async (campaignId) => (await fetchRemainingContacts(campaignId)).length;

/** Template details from Meta. `found: false` means Meta answered but has no such template. */
const inspectTemplate = async (config, name, language = null) => {
  const matches = ((await getTemplates(config)) || []).filter((t) => t.name === name);
  const isLive = (t) => ["APPROVED", "ACTIVE"].includes(t.status);
  const tpl =
    matches.find((t) => t.language === language && isLive(t)) ||
    matches.find(isLive) ||
    matches[0];
  if (!tpl) return { found: false, paramCount: 0, headerFormat: null, category: null, language: null, approved: false };

  const header = tpl.components?.find((c) => c.type === "HEADER");
  const body = tpl.components?.find((c) => c.type === "BODY");
  const params = body?.text?.match(/\{\{\d+\}\}/g) || [];
  return {
    found: true,
    approved: !tpl.status || isLive(tpl),
    status: tpl.status,
    language: tpl.language || null,
    category: tpl.category ? String(tpl.category).toLowerCase() : null,
    headerFormat: ["IMAGE", "VIDEO", "DOCUMENT"].includes(header?.format) ? header.format.toLowerCase() : null,
    paramCount: new Set(params).size,
  };
};

/** Template body values: {{1}} is the name, {{2}} the city, anything after that a neutral filler. */
const buildMessages = (members, paramCount) =>
  members.map((member) => ({
    to: member.phone_number ? String(member.phone_number).replace(/\D/g, "") : "",
    contactId: member.contact_id || member.id,
    bodyParams: Array.from({ length: paramCount }, (_, i) => ({
      type: "text",
      text: i === 0 ? member.name || "Customer" : i === 1 ? member.city || "Valued Client" : "Update",
    })),
  }));

/** Resolves which WhatsApp number sends, plus the label saved on the campaign. */
const resolveSender = async (tenantId, channelId = null) => {
  const config = await getTenantMetaConfig(tenantId, channelId);
  if (config) {
    return {
      config,
      channelId: config.channelId || null,
      phoneId: config.phoneId,
      phone: config.displayPhone || config.phoneId,
      name: config.verifiedName || "Personal WhatsApp",
    };
  }
  return {
    config: null,
    channelId: null,
    phoneId: process.env.WHATSAPP_PHONE_NUMBER_ID || null,
    phone: process.env.COMPANY_WHATSAPP_NUMBER || process.env.META_DISPLAY_PHONE_NUMBER || null,
    name: "Company WhatsApp Central",
  };
};

/** Sender for an existing campaign: the number it was launched from, while that number is still connected. */
const resolveCampaignSender = async (campaign) => {
  if (campaign.sender_channel_id) return resolveSender(campaign.user_id, campaign.sender_channel_id);
  const companyPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (campaign.sender_phone_number_id && campaign.sender_phone_number_id === companyPhoneId) {
    return resolveSender(campaign.user_id, "company");
  }
  return resolveSender(campaign.user_id);
};

/** Returns null when affordable, otherwise the body of a 402 response. */
const checkWallet = async (tenantId, count, category) => {
  if (!tenantId) return null;
  const result = await db.query("SELECT id, role, username, wallet_balance FROM public.users WHERE id = $1", [tenantId]);
  const user = result.rows[0];
  if (isMasterAdmin(user)) return null;

  const rate = getRate(category);
  const balance = parseFloat(user?.wallet_balance || 0);
  const required = Math.round(count * rate * 10000) / 10000;
  if (balance >= required) return null;

  const affordable = Math.floor(balance / rate);
  return {
    error:
      `Insufficient wallet balance. ${count} recipient(s) need ₹${required.toFixed(2)} (₹${rate} per message), ` +
      `but the available balance is ₹${balance.toFixed(2)}. ` +
      (affordable > 0
        ? `Set Batch Size to ${affordable} to send what the balance covers.`
        : "Please recharge the wallet first."),
    required,
    balance,
    max_affordable: affordable,
  };
};

module.exports = {
  permanentFailureSql,
  listIdsSql,
  remainingSql,
  messagedElsewhereSql,
  fetchRemainingContacts,
  countRemainingContacts,
  inspectTemplate,
  buildMessages,
  resolveSender,
  resolveCampaignSender,
  checkWallet,
};
