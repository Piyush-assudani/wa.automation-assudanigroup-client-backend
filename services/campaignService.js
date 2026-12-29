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
  OR LOWER(COALESCE(${alias}.error_message, '')) LIKE '%part of an experiment%'
)`;

/** SQL: the connection broke before WhatsApp answered, so the message may have arrived. Never sent again. */
const unconfirmedSql = (alias) => `(
  COALESCE(${alias}.error_message, '') LIKE 'Not confirmed%'
  OR COALESCE(${alias}.error_message, '') ~* '(^read E[A-Z]+|^write E[A-Z]+|socket hang up|ECONNRESET|^timeout of )'
)`;

/** SQL: Meta's limit on marketing messages per person. Trying again sooner fails again and hurts the number. */
const cappedSql = (alias) => `(
  LOWER(COALESCE(${alias}.error_message, '')) LIKE '%ecosystem%'
  OR COALESCE(${alias}.error_message, '') LIKE '%131049%'
)`;
const CAP_WAIT = "INTERVAL '24 hours'";

/** SQL condition: contact `ct` hit Meta's per-person limit in campaign `c` less than a day ago. */
const waitingSql = (c, ct) => `EXISTS (
  SELECT 1 FROM public.messages wm
  WHERE wm.campaign_id = ${c}.id AND wm.contact_id = ${ct}.id AND wm.status = 'failed'
    AND ${cappedSql("wm")} AND wm.timestamp > NOW() - ${CAP_WAIT}
)`;

/** SQL aggregate over the audience `ct` of campaign `c`: when the first waiting person may be tried again. */
const waitingUntilSql = (c, ct) => `(MIN((
  SELECT MAX(wu.timestamp) FROM public.messages wu
  WHERE wu.campaign_id = ${c}.id AND wu.contact_id = ${ct}.id AND wu.status = 'failed' AND ${cappedSql("wu")}
)) FILTER (WHERE ${waitingSql(c, ct)} AND ${remainingSql(c, ct, { ignoreWait: true })}) + ${CAP_WAIT})`;

/** SQL condition: `ct` got this same message through another campaign after failing here (older "Retry" campaigns). */
const gotItLaterSql = (c, ct) => `EXISTS (
  SELECT 1 FROM public.messages fm
  JOIN public.messages ok ON ok.contact_id = fm.contact_id AND ok.campaign_id <> fm.campaign_id
    AND ok.direction = 'outbound' AND ok.status IN ${DELIVERED} AND ok.timestamp >= fm.timestamp
  JOIN public.campaigns okc ON okc.id = ok.campaign_id AND okc.template_name = ${c}.template_name
    AND okc.message_text IS NOT DISTINCT FROM ${c}.message_text AND okc.user_id IS NOT DISTINCT FROM ${c}.user_id
  WHERE fm.campaign_id = ${c}.id AND fm.contact_id = ${ct}.id AND fm.status = 'failed'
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
const remainingSql = (c, ct, { includeFailed = true, ignoreWait = false } = {}) => `(
  COALESCE(${ct}.is_opted_out, false) = false
  AND NOT EXISTS (
    SELECT 1 FROM public.messages rm
    WHERE rm.campaign_id = ${c}.id AND rm.contact_id = ${ct}.id
      AND ${
        includeFailed
          ? `(rm.status IN ${DELIVERED} OR (rm.status = 'failed' AND (${permanentFailureSql("rm")} OR ${unconfirmedSql("rm")})))`
          : "TRUE"
      }
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.campaign_claims k
    WHERE k.campaign_id = ${c}.id AND k.contact_id = ${ct}.id AND k.state <> 'failed'
  )
  ${includeFailed && !ignoreWait ? `AND NOT ${waitingSql(c, ct)}` : ""}
  ${includeFailed ? `AND NOT ${gotItLaterSql(c, ct)}` : ""}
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
     ORDER BY was_failed ASC, ct.id ASC`,
    [campaignId]
  );
  return result.rows;
};

/** Everyone in campaign $1's lists, sorted into what can happen to them next. */
const getAudienceCounts = async (campaignId) => {
  const result = await db.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE ${remainingSql("c", "ct")})::int AS remaining,
            COUNT(*) FILTER (WHERE ${remainingSql("c", "ct", { includeFailed: false })})::int AS never_attempted,
            COUNT(*) FILTER (WHERE ${waitingSql("c", "ct")} AND ${remainingSql("c", "ct", { ignoreWait: true })})::int AS waiting,
            ${waitingUntilSql("c", "ct")} AS waiting_until,
            COUNT(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM campaign_claims k WHERE k.campaign_id = c.id AND k.contact_id = ct.id
                AND (k.state = 'unknown' OR (k.state = 'sending' AND k.claimed_at < NOW() - INTERVAL '2 minutes'))
            ) OR (
              EXISTS (SELECT 1 FROM messages um WHERE um.campaign_id = c.id AND um.contact_id = ct.id AND um.status = 'failed' AND ${unconfirmedSql("um")})
              AND NOT EXISTS (SELECT 1 FROM messages gm WHERE gm.campaign_id = c.id AND gm.contact_id = ct.id AND gm.status IN ${DELIVERED})
            ))::int AS unconfirmed
     FROM campaigns c
     JOIN contacts ct ON ct.id IN (SELECT clm.contact_id FROM contact_list_members clm WHERE clm.list_id = ANY(${listIdsSql("c")}))
     WHERE c.id = $1`,
    [campaignId]
  );
  return result.rows[0] || { total: 0, remaining: 0, never_attempted: 0, waiting: 0, waiting_until: null, unconfirmed: 0 };
};

const countRemainingContacts = async (campaignId) => (await fetchRemainingContacts(campaignId)).length;

/** Template details from Meta. `found: false` means Meta answered but has no such template. */
const inspectTemplate = async (config, name, language = null) => {
  // A linked WhatsApp Web number sends the client's own text, so there is no template to look up
  if (config?.kind === "web") {
    return { found: true, approved: true, paramCount: 0, headerFormat: null, category: "web", language: null };
  }
  const matches = ((await getTemplates(config)) || []).filter((t) => t.name === name);
  const isLive = (t) => ["APPROVED", "ACTIVE"].includes(t.status);
  const tpl =
    matches.find((t) => t.language === language && isLive(t)) ||
    matches.find(isLive) ||
    matches[0];
  if (!tpl) return { found: false, paramCount: 0, headerFormat: null, category: null, language: null, approved: false };

  const header = tpl.components?.find((c) => c.type === "HEADER");
  const body = tpl.components?.find((c) => c.type === "BODY");
  const buttonsComp = tpl.components?.find((c) => c.type === "BUTTONS");
  const buttons = Array.isArray(buttonsComp?.buttons) ? buttonsComp.buttons : [];
  const otpButtonIndex = buttons.findIndex(
    (b) =>
      b.type === "OTP" ||
      (b.type === "URL" && typeof b.url === "string" && (b.url.includes("otp_type=") || /\{\{1\}\}/.test(b.url) && String(tpl.category || "").toUpperCase() === "AUTHENTICATION"))
  );
  const params = body?.text?.match(/\{\{\d+\}\}/g) || [];
  const isAuth = String(tpl.category || "").toUpperCase() === "AUTHENTICATION";
  return {
    found: true,
    approved: !tpl.status || isLive(tpl),
    status: tpl.status,
    language: tpl.language || null,
    category: tpl.category ? String(tpl.category).toLowerCase() : null,
    headerFormat: ["IMAGE", "VIDEO", "DOCUMENT"].includes(header?.format) ? header.format.toLowerCase() : null,
    paramCount: isAuth ? Math.max(1, new Set(params).size) : new Set(params).size,
    hasOtpButton: otpButtonIndex !== -1,
    otpButtonIndex: otpButtonIndex !== -1 ? otpButtonIndex : 0,
  };
};

/** Own text for linked numbers: {{name}} and {{city}} are filled in for each person. */
const fillText = (text, member) =>
  String(text || "")
    .replace(/\{\{\s*(name|1)\s*\}\}/gi, () => member.name || "Customer")
    .replace(/\{\{\s*(city|2)\s*\}\}/gi, () => member.city || "");

/** Template body values: {{1}} is the name, {{2}} the city, anything after that a neutral filler. */
const buildMessages = (members, paramCount, text = null) =>
  members.map((member) => ({
    to: member.phone_number ? String(member.phone_number).replace(/\D/g, "") : "",
    contactId: member.contact_id || member.id,
    ...(text ? { text: fillText(text, member) } : {}),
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
  if (campaign.message_text !== null && campaign.message_text !== undefined && !campaign.sender_channel_id) {
    // Never continue a linked number's campaign from some other number
    throw Object.assign(new Error("The linked WhatsApp number of this campaign was removed, so it cannot continue. Start a new campaign."), { status: 409 });
  }
  if (campaign.sender_channel_id) return resolveSender(campaign.user_id, campaign.sender_channel_id);
  const companyPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (campaign.sender_phone_number_id && campaign.sender_phone_number_id === companyPhoneId) {
    return resolveSender(campaign.user_id, "company");
  }
  return resolveSender(campaign.user_id);
};

/** Returns null when affordable, otherwise the body of a 402 response. */
const checkWallet = async (tenantId, count, category) => {
  if (!tenantId || category === "web") return null;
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
  getAudienceCounts,
  waitingSql,
  waitingUntilSql,
  inspectTemplate,
  buildMessages,
  resolveSender,
  resolveCampaignSender,
  checkWallet,
};
