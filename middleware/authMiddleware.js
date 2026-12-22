const jwt = require("jsonwebtoken");
const { isValidUuid, isMasterAdmin, isWebAllowed } = require("../services/tenancy");

if (!process.env.JWT_SECRET && process.env.NODE_ENV === "production") {
  throw new Error("JWT_SECRET must be set in production.");
}
const JWT_SECRET = process.env.JWT_SECRET || "dev_only_jwt_secret_not_for_production";

const httpError = (status, message) => Object.assign(new Error(message), { status });

// Short-lived cache so each request does not cost an extra query, while a
// suspension, deletion or role change still takes effect within seconds.
const sessionCache = new Map();
const SESSION_TTL_MS = 15 * 1000;

const invalidateSession = () => sessionCache.clear();

const fetchAccount = async (id) => {
  const cached = sessionCache.get(id);
  if (cached && Date.now() - cached.time < SESSION_TTL_MS) return cached.account;

  const db = require("../db");
  const result = await db.query(
    `SELECT id, username, role, parent_client_id, status, show_billing
     FROM public.users WHERE id = $1`,
    [id]
  );
  const account = result.rows[0] || null;
  if (sessionCache.size > 5000) sessionCache.clear();
  sessionCache.set(id, { account, time: Date.now() });
  return account;
};

const isActive = (account) => !account.status || account.status === "active";

/**
 * Turns a verified token into the account as it is *now*. A token lasts 30 days,
 * so its own role/workspace claims cannot be trusted after an admin changes them.
 */
const loadSessionUser = async (decoded) => {
  if (!isValidUuid(decoded?.id)) return { error: "Unauthorized: Invalid token" };
  const account = await fetchAccount(decoded.id);
  if (!account) return { error: "Unauthorized: This account no longer exists." };
  if (!isActive(account)) return { error: "This account is suspended. Please contact your administrator." };

  let showBilling = account.show_billing !== false;
  if (account.parent_client_id) {
    const parent = await fetchAccount(account.parent_client_id);
    if (!parent || !isActive(parent)) {
      return { error: "This workspace is suspended. Please contact your administrator." };
    }
    showBilling = showBilling && parent.show_billing !== false;
  }

  return {
    user: {
      id: account.id,
      username: account.username,
      role: account.role,
      parent_client_id: account.parent_client_id || null,
      show_billing: showBilling,
    },
  };
};

// Documented read-only role (see docs/PRD.md)
const READ_ONLY_ROLES = new Set(["teacher"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const authenticate = async (req, res, next) => {
  // Routers may be mounted behind another authenticated router
  if (req.sessionLoaded) return next();

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized: Token missing" });
  }

  let decoded;
  try {
    decoded = jwt.verify(authHeader.slice(7).trim(), JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ error: "Unauthorized: Invalid token" });
  }

  let session;
  try {
    session = await loadSessionUser(decoded);
  } catch (err) {
    console.error("Session lookup failed:", err.message);
    return res.status(503).json({ error: "Service is temporarily unavailable. Please try again." });
  }
  if (session.error) return res.status(401).json({ error: session.error });

  req.user = session.user;

  // Only a master admin may act on behalf of a client. The header is removed for
  // everyone else so no route can accidentally honour it.
  const requestedClient = req.headers["x-client-id"];
  if (!isMasterAdmin(req.user) || !isValidUuid(requestedClient)) {
    delete req.headers["x-client-id"];
  }
  req.targetUserId = req.headers["x-client-id"] || req.user.parent_client_id || req.user.id;

  if (READ_ONLY_ROLES.has(String(req.user.role).toLowerCase()) && !SAFE_METHODS.has(req.method)) {
    return res.status(403).json({ error: "Your account has view-only access." });
  }

  req.sessionLoaded = true;
  next();
};

const requireMasterAdmin = (req, res, next) => {
  if (!isMasterAdmin(req.user)) {
    return res.status(403).json({ error: "Access denied. Master Admin privileges required." });
  }
  next();
};

/** Workspace settings (sender numbers, team logins) belong to the workspace owner, not team logins. */
const requireWorkspaceOwner = (req, res, next) => {
  if (!isMasterAdmin(req.user) && req.user?.parent_client_id) {
    return res.status(403).json({ error: "Only the workspace owner can change this setting." });
  }
  next();
};

const companyToken = (phoneId) =>
  phoneId && String(phoneId).trim() === (process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim() ? (process.env.META_ACCESS_TOKEN || "").trim() : "";

const channelToConfig = (c) => ({
  kind: "meta",
  channelId: c.id,
  phoneId: c.phone_number_id.trim(),
  // The company number may be saved here too, with a token that has expired since; the server's own one is current
  token: companyToken(c.phone_number_id) || c.access_token.trim(),
  wabaId: c.waba_id ? c.waba_id.trim() : null,
  displayPhone: c.display_phone_number,
  verifiedName: c.verified_name || c.channel_name,
});

/** A linked WhatsApp Web number. It carries no token, and works only while the client is allowed to use it. */
const webChannelToConfig = async (c) => {
  const db = require("../db");
  if (!(await isWebAllowed(db, c.user_id))) {
    throw httpError(403, "WhatsApp Web linking is turned off for this account.");
  }
  return {
    kind: "web",
    channelId: c.id,
    phoneId: c.phone_number_id,
    token: null,
    wabaId: null,
    displayPhone: c.display_phone_number,
    verifiedName: c.verified_name || c.channel_name,
    dailyLimit: require("../services/webPace").dailyLimit(c),
  };
};

/**
 * WhatsApp credentials for a tenant. Returns null when the shared company number
 * applies. Errors are thrown: quietly falling back would send from the wrong number.
 */
const getTenantMetaConfig = async (userId, channelId = null) => {
  if (!userId || channelId === "company") return null;
  const db = require("../db");

  if (channelId) {
    if (!isValidUuid(channelId)) throw httpError(400, "Invalid sender channel.");
    const chan = await db.query(
      `SELECT * FROM public.user_whatsapp_channels WHERE id = $1 AND user_id = $2`,
      [channelId, userId]
    );
    if (!chan.rows[0]) {
      throw httpError(400, "The selected sender number is no longer available. Please choose another one.");
    }
    if (chan.rows[0].kind === "web") return webChannelToConfig(chan.rows[0]);
    return channelToConfig(chan.rows[0]);
  }

  const userRes = await db.query(
    `SELECT whatsapp_mode, meta_phone_number_id, meta_access_token, meta_waba_id,
            meta_display_phone_number, meta_verified_name
     FROM public.users WHERE id = $1`,
    [userId]
  );
  const user = userRes.rows[0];
  if (!user || user.whatsapp_mode !== "personal") return null;

  const chan = await db.query(
    `SELECT * FROM public.user_whatsapp_channels WHERE user_id = $1 AND is_default = true AND kind = 'meta' LIMIT 1`,
    [userId]
  );
  if (chan.rows[0]) return channelToConfig(chan.rows[0]);

  if (user.meta_phone_number_id && user.meta_access_token) {
    return {
      phoneId: user.meta_phone_number_id.trim(),
      token: user.meta_access_token.trim(),
      wabaId: user.meta_waba_id ? user.meta_waba_id.trim() : null,
      displayPhone: user.meta_display_phone_number,
      verifiedName: user.meta_verified_name,
    };
  }
  return null;
};

const getUserMetaConfig = (req, specificChannelId = null) =>
  getTenantMetaConfig(
    req.targetUserId || req.user?.id,
    specificChannelId ||
      req.headers?.["x-channel-id"] ||
      req.query?.channel_id ||
      req.body?.sender_channel_id ||
      null
  );

module.exports = authenticate;
Object.assign(module.exports, {
  authenticate,
  requireMasterAdmin,
  requireAdmin: requireMasterAdmin,
  requireWorkspaceOwner,
  getUserMetaConfig,
  getTenantMetaConfig,
  loadSessionUser,
  invalidateSession,
  httpError,
  JWT_SECRET,
});
