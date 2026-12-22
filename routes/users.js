const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs");
const db = require("../db");
const { authenticate, requireMasterAdmin, requireAdmin, requireWorkspaceOwner, invalidateSession } = require("../middleware/authMiddleware");
const { isValidUuid, isMasterAdmin, isWebAllowed, MASTER_USERNAME } = require("../services/tenancy");
const webWhatsApp = require("../services/webWhatsApp");
const { isCampaignBusy } = require("../services/campaignProcessor");
const { accountIds, countAccountData, deleteAccountData } = require("../services/accountData");
const { emitToTenant, disconnectAccount } = require("../services/realtime");
const brand = require("../config/brand");
const { getAccountHealth } = require("../services/metaApi");

// All routes require authentication
router.use(authenticate);

const MIN_PASSWORD = 8;
const ROLES = ["client", "admin", "manager", "staff", "clerk", "teacher", "user"];
const ACCOUNT_STATUSES = ["active", "suspended"];

router.param("id", (req, res, next, id) =>
  isValidUuid(id) ? next() : res.status(400).json({ error: "Invalid ID format." })
);

/**
 * GET /api/users/me
 * Returns live profile info for the currently logged-in user including show_billing
 */
router.get("/me", async (req, res) => {
  try {
    const [result, webWhatsapp] = await Promise.all([
      db.query(
        `SELECT id, username, role, parent_client_id, whatsapp_mode, status,
                meta_display_phone_number, meta_verified_name,
                COALESCE(show_billing, true) AS show_billing
         FROM public.users WHERE id = $1`,
        [req.user.id]
      ),
      isWebAllowed(db, req.targetUserId),
    ]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "User not found" });
    }

    const u = result.rows[0];
    return res.json({
      user: {
        ...u,
        show_billing: req.user.show_billing,
        web_whatsapp: webWhatsapp,
      },
    });
  } catch (err) {
    console.error("GET /api/users/me error:", err);
    return res.status(500).json({ error: "Failed to fetch user profile." });
  }
});

/**
 * GET /api/users/clients-dropdown
 * Returns active clients & users for Admin switcher dropdown
 */
router.get("/clients-dropdown", requireAdmin, async (req, res) => {
  try {
    // Only return actual client accounts. Master Admin (Piyush Assudani) is the platform admin, not a client.
    const result = await db.query(`
      SELECT id, username, role, whatsapp_mode, meta_display_phone_number, meta_verified_name
      FROM public.users
      WHERE role NOT IN ('master_admin') AND LOWER(username) != $1 AND parent_client_id IS NULL
      ORDER BY username ASC
    `, [MASTER_USERNAME]);
    return res.json({ clients: result.rows });
  } catch (err) {
    console.error("Clients dropdown error:", err);
    return res.status(500).json({ error: "Failed to load clients list." });
  }
});

/**
 * GET /api/users/channel-config
 * Returns active sender channel configuration for the logged-in user
 */
router.get("/channel-config", async (req, res) => {
  try {
    const effectiveUserId = req.targetUserId || req.user.id;
    const result = await db.query(
      "SELECT id, username, role, whatsapp_mode, meta_phone_number_id, meta_waba_id, meta_display_phone_number, meta_verified_name FROM public.users WHERE id = $1",
      [effectiveUserId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "User not found" });
    }

    const user = result.rows[0];

    // Company default configuration (from environment)
    const companyConfig = {
      phone_number: process.env.COMPANY_WHATSAPP_NUMBER || process.env.META_DISPLAY_PHONE_NUMBER || "",
      phone_id: process.env.WHATSAPP_PHONE_NUMBER_ID || "",
      waba_id: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "",
      verified_name: `${brand.name} (Company Default)`,
    };

    return res.json({
      user_id: user.id,
      username: user.username,
      active_mode: user.whatsapp_mode || "company",
      company: companyConfig,
      personal: {
        is_configured: !!(user.meta_phone_number_id),
        phone_id: user.meta_phone_number_id || "",
        waba_id: user.meta_waba_id || "",
        display_phone_number: user.meta_display_phone_number || "",
        verified_name: user.meta_verified_name || "",
      },
    });
  } catch (err) {
    console.error("Get channel config error:", err);
    return res.status(500).json({ error: "Failed to retrieve channel settings." });
  }
});

/**
 * POST /api/users/channel-config
 * Updates the user's active sending channel ('company' or 'personal') and optional credentials
 */
router.post("/channel-config", requireWorkspaceOwner, async (req, res) => {
  const { mode, meta_phone_number_id, meta_waba_id, meta_access_token } = req.body || {};

  if (mode !== "company" && mode !== "personal") {
    return res.status(400).json({ error: "Mode must be 'company' or 'personal'." });
  }

  try {
    const effectiveUserId = req.targetUserId || req.user.id;
    let verifiedName = null;
    let displayPhone = null;

    const cleanPhoneId = meta_phone_number_id && String(meta_phone_number_id).trim() !== "" ? String(meta_phone_number_id).trim() : null;
    const cleanWabaId = meta_waba_id && String(meta_waba_id).trim() !== "" ? String(meta_waba_id).trim() : null;
    const cleanToken = meta_access_token && String(meta_access_token).trim() !== "" ? String(meta_access_token).trim() : null;

    if (mode === "personal") {
      const saved = await db.query(
        `SELECT meta_phone_number_id, meta_access_token,
                EXISTS (SELECT 1 FROM public.user_whatsapp_channels WHERE user_id = $1 AND is_default = true AND kind = 'meta') AS has_channel
         FROM public.users WHERE id = $1`,
        [effectiveUserId]
      );
      const row = saved.rows[0] || {};
      const complete = (cleanPhoneId || row.meta_phone_number_id) && (cleanToken || row.meta_access_token);
      // Otherwise messages would silently go out from the company number instead
      if (!complete && !row.has_channel) {
        return res.status(400).json({ error: "Add a Phone Number ID and Access Token before switching to your own number." });
      }
    }

    // If personal mode with new credentials, test against Meta Graph API gracefully
    if (mode === "personal" && cleanPhoneId && cleanToken) {
      try {
        const metaRes = await getAccountHealth(cleanPhoneId, cleanToken);
        if (metaRes.success && metaRes.data) {
          verifiedName = metaRes.data.verified_name || null;
          displayPhone = metaRes.data.display_phone_number || null;
        }
      } catch (metaErr) {
        console.warn("Soft check on Meta health failed:", metaErr.message);
      }
    }

    let updateQuery;
    let params;

    if (cleanToken) {
      updateQuery = `
        UPDATE public.users 
        SET whatsapp_mode = $1, 
            meta_phone_number_id = COALESCE($2, meta_phone_number_id),
            meta_waba_id = COALESCE($3, meta_waba_id),
            meta_access_token = $4,
            meta_verified_name = COALESCE($5, meta_verified_name),
            meta_display_phone_number = COALESCE($6, meta_display_phone_number)
        WHERE id = $7
        RETURNING id, username, role, whatsapp_mode, meta_display_phone_number, meta_verified_name;
      `;
      params = [
        mode,
        cleanPhoneId,
        cleanWabaId,
        cleanToken,
        verifiedName,
        displayPhone,
        effectiveUserId,
      ];
    } else {
      updateQuery = `
        UPDATE public.users 
        SET whatsapp_mode = $1, 
            meta_phone_number_id = COALESCE($2, meta_phone_number_id),
            meta_waba_id = COALESCE($3, meta_waba_id)
        WHERE id = $4
        RETURNING id, username, role, whatsapp_mode, meta_display_phone_number, meta_verified_name;
      `;
      params = [
        mode,
        cleanPhoneId,
        cleanWabaId,
        effectiveUserId,
      ];
    }

    const updated = await db.query(updateQuery, params);

    return res.json({
      message: `WhatsApp channel successfully saved and set to ${mode === 'company' ? 'Company Central Number' : 'Personal Meta Cloud API'}!`,
      user: updated.rows[0],
    });
  } catch (err) {
    console.error("Save channel config error:", err);
    return res.status(500).json({ error: "Failed to update channel settings." });
  }
});

/**
 * POST /api/users/test-meta
 * Tests custom Meta credentials directly before saving
 */
router.post("/test-meta", requireWorkspaceOwner, async (req, res) => {
  const { phone_number_id, access_token } = req.body || {};

  if (!phone_number_id || !access_token) {
    return res.status(400).json({ error: "Phone Number ID and Access Token are required." });
  }

  try {
    const metaRes = await getAccountHealth(phone_number_id.trim(), access_token.trim());
    if (metaRes.success && metaRes.data) {
      return res.json({
        success: true,
        message: "Meta credentials verified successfully!",
        data: metaRes.data,
      });
    } else {
      return res.status(400).json({
        success: false,
        error: metaRes.error || "Meta verification returned an error.",
      });
    }
  } catch (err) {
    return res.status(400).json({
      success: false,
      error: err.response?.data?.error?.message || err.message,
    });
  }
});

/**
 * GET /api/users/channels
 * Returns all configured WhatsApp sender channels for the active user/tenant
 */
router.get("/channels", async (req, res) => {
  try {
    const effectiveUserId = req.targetUserId || req.user.id;
    const channelsRes = await db.query(
      `SELECT id, channel_name, phone_number_id, waba_id, display_phone_number, verified_name, status, is_default, created_at
       FROM public.user_whatsapp_channels
       WHERE user_id = $1 AND kind = 'meta'
       ORDER BY is_default DESC, created_at ASC`,
      [effectiveUserId]
    );
    // Linked numbers come separately: they have no templates and never act as the official default
    const webAllowed = await isWebAllowed(db, effectiveUserId);
    const linkedRes = webAllowed
      ? await db.query(
          `SELECT id, channel_name, display_phone_number, verified_name, daily_limit, created_at FROM public.user_whatsapp_channels
           WHERE user_id = $1 AND kind = 'web' AND display_phone_number IS NOT NULL ORDER BY created_at`,
          [effectiveUserId]
        )
      : { rows: [] };

    const userRes = await db.query(
      `SELECT whatsapp_mode, meta_phone_number_id, meta_display_phone_number, meta_verified_name FROM public.users WHERE id = $1`,
      [effectiveUserId]
    );
    const user = userRes.rows[0];

    const companyConfig = {
      id: "company",
      channel_name: `Company WhatsApp Central (${process.env.COMPANY_WHATSAPP_NUMBER || process.env.META_DISPLAY_PHONE_NUMBER || "Default"})`,
      phone_number_id: process.env.WHATSAPP_PHONE_NUMBER_ID || "",
      waba_id: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "",
      display_phone_number: process.env.COMPANY_WHATSAPP_NUMBER || process.env.META_DISPLAY_PHONE_NUMBER || "",
      verified_name: `${brand.name} (Company Default)`,
      is_default: user?.whatsapp_mode === "company" && channelsRes.rows.length === 0,
      is_company: true,
    };

    return res.json({
      channels: channelsRes.rows,
      web_channels: linkedRes.rows.map((c) => ({ ...c, daily_limit: require("../services/webPace").dailyLimit(c), kind: "web", connected: webWhatsApp.isConnected(c.id) })),
      web_allowed: webAllowed,
      company: companyConfig,
      active_mode: user?.whatsapp_mode || "company",
    });
  } catch (err) {
    console.error("Get channels error:", err);
    return res.status(500).json({ error: "Failed to retrieve WhatsApp sender channels." });
  }
});

/**
 * POST /api/users/channels
 * Add or update a WhatsApp sender channel with live Meta API verification
 */
router.post("/channels", requireWorkspaceOwner, async (req, res) => {
  const { channel_name, phone_number_id, waba_id, access_token, is_default } = req.body || {};

  if (!phone_number_id || !access_token) {
    return res.status(400).json({ error: "Phone Number ID and Access Token are required." });
  }

  const cleanPhoneId = String(phone_number_id).trim();
  const cleanToken = String(access_token).trim();
  const cleanWabaId = waba_id ? String(waba_id).trim() : null;

  try {
    const effectiveUserId = req.targetUserId || req.user.id;

    // Verify channel with Meta
    let verifiedName = null;
    let displayPhone = null;
    try {
      const metaRes = await getAccountHealth(cleanPhoneId, cleanToken);
      if (metaRes.success && metaRes.data) {
        verifiedName = metaRes.data.verified_name || null;
        displayPhone = metaRes.data.display_phone_number || null;
      }
    } catch (metaErr) {
      console.warn("Meta verification check warning:", metaErr.message);
    }

    const displayName =
      (channel_name && String(channel_name).trim()) ||
      `${verifiedName || "WhatsApp Number"} (${displayPhone || cleanPhoneId})`;

    // The first number a workspace connects becomes its default
    const existingChannels = await db.query(
      "SELECT 1 FROM public.user_whatsapp_channels WHERE user_id = $1 AND is_default = true AND kind = 'meta' AND phone_number_id <> $2 LIMIT 1",
      [effectiveUserId, cleanPhoneId]
    );
    const makeDefault = !!is_default || existingChannels.rows.length === 0;
    if (makeDefault) {
      await db.query(`UPDATE public.user_whatsapp_channels SET is_default = false WHERE user_id = $1`, [effectiveUserId]);
    }

    const insertRes = await db.query(
      `INSERT INTO public.user_whatsapp_channels 
        (user_id, channel_name, phone_number_id, waba_id, access_token, display_phone_number, verified_name, is_default)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (user_id, phone_number_id) DO UPDATE SET
         channel_name = EXCLUDED.channel_name,
         waba_id = COALESCE(EXCLUDED.waba_id, user_whatsapp_channels.waba_id),
         access_token = EXCLUDED.access_token,
         display_phone_number = COALESCE(EXCLUDED.display_phone_number, user_whatsapp_channels.display_phone_number),
         verified_name = COALESCE(EXCLUDED.verified_name, user_whatsapp_channels.verified_name),
         is_default = CASE WHEN EXCLUDED.is_default THEN true ELSE user_whatsapp_channels.is_default END
       RETURNING id, channel_name, phone_number_id, waba_id, display_phone_number, verified_name, status, is_default, created_at`,
      [effectiveUserId, displayName, cleanPhoneId, cleanWabaId, cleanToken, displayPhone, verifiedName, makeDefault]
    );

    // If marked default, sync to user's primary columns as well
    if (makeDefault) {
      await db.query(
        `UPDATE public.users SET
          whatsapp_mode = 'personal',
          meta_phone_number_id = $1,
          meta_waba_id = $2,
          meta_access_token = $3,
          meta_display_phone_number = $4,
          meta_verified_name = $5
         WHERE id = $6`,
        [cleanPhoneId, cleanWabaId, cleanToken, displayPhone, verifiedName, effectiveUserId]
      );
    }

    return res.status(201).json({
      message: "WhatsApp sender channel configured successfully!",
      channel: insertRes.rows[0],
    });
  } catch (err) {
    console.error("Save channel error:", err);
    return res.status(500).json({ error: "Failed to configure WhatsApp channel." });
  }
});

/**
 * PATCH /api/users/channels/:id/default
 * Sets a specific channel as default sender for the client
 */
router.patch("/channels/:id/default", requireWorkspaceOwner, async (req, res) => {
  const { id } = req.params;
  const effectiveUserId = req.targetUserId || req.user.id;

  try {
    const chanRes = await db.query(
      `SELECT * FROM public.user_whatsapp_channels WHERE id = $1 AND user_id = $2 AND kind = 'meta'`,
      [id, effectiveUserId]
    );

    if (chanRes.rows.length === 0) {
      return res.status(404).json({ error: "Channel not found." });
    }

    const chan = chanRes.rows[0];

    await db.query(`UPDATE public.user_whatsapp_channels SET is_default = false WHERE user_id = $1`, [effectiveUserId]);
    await db.query(`UPDATE public.user_whatsapp_channels SET is_default = true WHERE id = $1`, [id]);

    await db.query(
      `UPDATE public.users SET
        whatsapp_mode = 'personal',
        meta_phone_number_id = $1,
        meta_waba_id = $2,
        meta_access_token = $3,
        meta_display_phone_number = $4,
        meta_verified_name = $5
       WHERE id = $6`,
      [chan.phone_number_id, chan.waba_id, chan.access_token, chan.display_phone_number, chan.verified_name, effectiveUserId]
    );

    const { access_token, ...safeChannel } = chan;
    return res.json({ message: "Default WhatsApp sender channel updated!", channel: { ...safeChannel, is_default: true } });
  } catch (err) {
    console.error("Set default channel error:", err);
    return res.status(500).json({ error: "Failed to update default channel." });
  }
});

/**
 * DELETE /api/users/channels/:id
 * Remove a configured sender channel
 */
router.delete("/channels/:id", requireWorkspaceOwner, async (req, res) => {
  const { id } = req.params;
  const effectiveUserId = req.targetUserId || req.user.id;

  try {
    const waiting = await db.query(
      `SELECT name FROM public.campaigns
       WHERE sender_channel_id = $1 AND status IN ('scheduled', 'processing', 'in_progress') LIMIT 1`,
      [id]
    );
    if (waiting.rows[0]) {
      return res.status(409).json({
        error: `This number is used by the campaign "${waiting.rows[0].name}", which is scheduled or still sending.`,
      });
    }

    const delRes = await db.query(
      `DELETE FROM public.user_whatsapp_channels WHERE id = $1 AND user_id = $2 AND kind = 'meta' RETURNING id, channel_name, is_default, phone_number_id`,
      [id, effectiveUserId]
    );

    if (delRes.rows.length === 0) {
      return res.status(404).json({ error: "Channel not found." });
    }

    // Removing the default must also stop it being used through the account's own copy
    if (delRes.rows[0].is_default) {
      const next = await db.query(
        `UPDATE public.user_whatsapp_channels SET is_default = true
         WHERE id = (SELECT id FROM public.user_whatsapp_channels WHERE user_id = $1 AND kind = 'meta' ORDER BY created_at ASC LIMIT 1)
         RETURNING *`,
        [effectiveUserId]
      );
      const chan = next.rows[0];
      await db.query(
        `UPDATE public.users SET whatsapp_mode = $1, meta_phone_number_id = $2, meta_waba_id = $3, meta_access_token = $4,
           meta_display_phone_number = $5, meta_verified_name = $6 WHERE id = $7`,
        [
          chan ? "personal" : "company", chan?.phone_number_id || null, chan?.waba_id || null, chan?.access_token || null,
          chan?.display_phone_number || null, chan?.verified_name || null, effectiveUserId,
        ]
      );
    }

    return res.json({ message: "WhatsApp channel deleted successfully." });
  } catch (err) {
    console.error("Delete channel error:", err);
    return res.status(500).json({ error: "Failed to delete channel." });
  }
});

// ============================================
// MASTER ADMIN ONLY USER MANAGEMENT (SaaS)
// ============================================

/**
 * GET /api/users
 * Lists all SaaS users & clients (Master Admin only)
 */
router.get("/", requireMasterAdmin, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT 
        id, 
        username, 
        role, 
        parent_client_id,
        whatsapp_mode, 
        meta_phone_number_id, 
        meta_waba_id,
        meta_access_token,
        meta_display_phone_number,
        meta_verified_name,
        status, 
        raw_password,
        wallet_balance,
        currency,
        COALESCE(show_billing, true) as show_billing,
        COALESCE(allow_web_whatsapp, false) as allow_web_whatsapp,
        created_at 
      FROM public.users 
      ORDER BY 
        CASE WHEN role = 'master_admin' THEN 1 WHEN role = 'admin' THEN 2 ELSE 3 END,
        created_at ASC
    `);

    return res.json({
      total: result.rows.length,
      users: result.rows,
    });
  } catch (err) {
    console.error("List users error:", err);
    return res.status(500).json({ error: "Failed to fetch users." });
  }
});

/**
 * POST /api/users
 * Creates a new user or client (Master Admin only)
 */
router.post("/", requireMasterAdmin, async (req, res) => {
  const {
    username,
    password,
    role = "client",
    parent_client_id = null,
    whatsapp_mode = "company",
    meta_phone_number_id,
    meta_waba_id,
    meta_access_token,
    show_billing = true,
  } = req.body || {};

  const cleanUser = username?.trim();
  const cleanPass = password?.trim();

  if (!cleanUser || !cleanPass) {
    return res.status(400).json({ error: "Username and password are required." });
  }

  if (cleanPass.length < MIN_PASSWORD) {
    return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD} characters.` });
  }

  if (!ROLES.includes(role)) return res.status(400).json({ error: "Unknown role." });
  if (parent_client_id && !isValidUuid(parent_client_id)) {
    return res.status(400).json({ error: "Invalid parent client." });
  }

  try {
    // Check if username already exists
    const check = await db.query(
      "SELECT id FROM public.users WHERE LOWER(TRIM(username)) = LOWER(TRIM($1))",
      [cleanUser]
    );

    if (check.rows.length > 0) {
      return res.status(409).json({ error: `Username "${cleanUser}" already exists.` });
    }

    const hashedPassword = await bcrypt.hash(cleanPass, 10);

    let verifiedName = null;
    let displayPhone = null;

    if (whatsapp_mode === "personal" && meta_phone_number_id && meta_access_token) {
      try {
        const metaRes = await getAccountHealth(meta_phone_number_id.trim(), meta_access_token.trim());
        if (metaRes.success && metaRes.data) {
          verifiedName = metaRes.data.verified_name || null;
          displayPhone = metaRes.data.display_phone_number || null;
        }
      } catch (mErr) {
        console.warn("Optional Meta verification notice:", mErr.message);
      }
    }

    const insertResult = await db.query(`
      INSERT INTO public.users (
        username,
        password,
        raw_password,
        role,
        parent_client_id,
        whatsapp_mode,
        meta_phone_number_id,
        meta_waba_id,
        meta_access_token,
        meta_verified_name,
        meta_display_phone_number,
        status,
        created_by,
        wallet_balance,
        show_billing
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'active', $12, 0.00, $13)
      RETURNING id, username, role, parent_client_id, whatsapp_mode, meta_display_phone_number, raw_password, COALESCE(show_billing, true) as show_billing, created_at;
    `, [
      cleanUser,
      hashedPassword,
      cleanPass,
      role,
      parent_client_id || null,
      whatsapp_mode,
      meta_phone_number_id ? meta_phone_number_id.trim() : null,
      meta_waba_id ? meta_waba_id.trim() : null,
      meta_access_token ? meta_access_token.trim() : null,
      verifiedName,
      displayPhone,
      req.user.username,
      show_billing !== false,
    ]);

    return res.status(201).json({
      message: `User "${cleanUser}" successfully created!`,
      user: insertResult.rows[0],
    });
  } catch (err) {
    console.error("Create user error:", err);
    return res.status(500).json({ error: "Failed to create user." });
  }
});

/** Adds (or removes, when negative) an amount from a wallet and records it in the ledger. */
const adjustWallet = async (userId, change) => {
  const client = await db.getClient();
  try {
    await client.query("BEGIN");
    const locked = await client.query("SELECT wallet_balance FROM public.users WHERE id = $1 FOR UPDATE", [userId]);
    const balance = Math.round((parseFloat(locked.rows[0]?.wallet_balance || 0) + change) * 10000) / 10000;
    if (balance < 0) {
      await client.query("ROLLBACK");
      return { error: "Other details were saved, but the wallet does not have enough balance for this deduction." };
    }
    await client.query("UPDATE public.users SET wallet_balance = $1 WHERE id = $2", [balance, userId]);
    await client.query(
      `INSERT INTO public.wallet_transactions
        (user_id, type, amount, balance_after, description, category, status, created_at)
       VALUES ($1, $2, $3, $4, $5, 'service', 'completed', NOW())`,
      [
        userId, change > 0 ? "credit" : "debit", Math.abs(change), balance,
        change > 0 ? `Admin balance recharge (+₹${change.toFixed(2)})` : `Admin balance adjustment (-₹${Math.abs(change).toFixed(2)})`,
      ]
    );
    await client.query("COMMIT");
    return { balance };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
};

/** What would be lost or orphaned if this account were deleted. */
const getAccountUsage = async (id) => {
  const result = await db.query(
    `SELECT
       (SELECT COUNT(*) FROM public.campaigns WHERE user_id = $1)::int AS campaigns,
       (SELECT COUNT(*) FROM public.contacts WHERE user_id = $1)::int AS contacts,
       (SELECT COUNT(*) FROM public.contact_lists WHERE user_id = $1)::int AS lists,
       (SELECT COUNT(*) FROM public.wallet_transactions WHERE user_id = $1)::int AS wallet_entries,
       (SELECT COUNT(*) FROM public.messages WHERE user_id = $1)::int AS messages,
       (SELECT COUNT(*) FROM public.users WHERE parent_client_id = $1)::int AS team_logins`,
    [id]
  );
  const used = Object.entries(result.rows[0] || {}).filter(([, n]) => n > 0);
  return used.map(([key, n]) => `${n} ${key.replace("_", " ")}`).join(", ");
};

/**
 * PUT /api/users/:id
 * Updates an existing user with full editability across all fields (Master Admin only)
 */
router.put("/:id", requireMasterAdmin, async (req, res) => {
  const { id } = req.params;
  const {
    username,
    password,
    role,
    parent_client_id,
    whatsapp_mode,
    meta_phone_number_id,
    meta_waba_id,
    meta_access_token,
    wallet_balance,
    show_billing,
  } = req.body || {};
  // Older screens call a suspended account "inactive"
  const status = req.body?.status === "inactive" ? "suspended" : req.body?.status;

  let newPassword = typeof password === "string" ? password.trim() : "";
  if (status && !ACCOUNT_STATUSES.includes(status)) return res.status(400).json({ error: "Unknown account status." });
  if (parent_client_id && (!isValidUuid(parent_client_id) || parent_client_id === id)) {
    return res.status(400).json({ error: "Invalid parent client." });
  }

  try {
    const existing = await db.query("SELECT * FROM public.users WHERE id = $1", [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: "User not found." });
    }

    const current = existing.rows[0];

    // The edit form can send the saved password back unchanged; the length rule is only for new ones
    if (newPassword && newPassword === current.raw_password) newPassword = "";
    if (newPassword && newPassword.length < MIN_PASSWORD) {
      return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD} characters.` });
    }

    // If username is changing, ensure uniqueness
    let finalUsername = current.username;
    if (username && username.trim() !== "" && username.trim().toLowerCase() !== current.username.toLowerCase()) {
      const dupCheck = await db.query(
        "SELECT id FROM public.users WHERE LOWER(TRIM(username)) = LOWER(TRIM($1)) AND id <> $2",
        [username.trim(), id]
      );
      if (dupCheck.rows.length > 0) {
        return res.status(409).json({ error: `Username "${username.trim()}" is already taken by another account.` });
      }
      finalUsername = username.trim();
    }

    // Disallow demoting master admin
    let finalRole = role || current.role;
    if (current.role === "master_admin") {
      finalRole = "master_admin";
    } else if (finalRole !== current.role && !ROLES.includes(finalRole)) {
      return res.status(400).json({ error: "Unknown role." });
    }
    if (isMasterAdmin(current) && status === "suspended") {
      return res.status(400).json({ error: "Master Admin account cannot be suspended." });
    }

    let finalPassword = current.password;
    let finalRawPassword = current.raw_password;
    if (newPassword) {
      finalPassword = await bcrypt.hash(newPassword, 10);
      finalRawPassword = newPassword;
    }

    let verifiedName = current.meta_verified_name;
    let displayPhone = current.meta_display_phone_number;

    if (meta_phone_number_id && meta_access_token && meta_access_token.trim() !== "") {
      try {
        const metaRes = await getAccountHealth(meta_phone_number_id.trim(), meta_access_token.trim());
        if (metaRes.success && metaRes.data) {
          verifiedName = metaRes.data.verified_name || null;
          displayPhone = metaRes.data.display_phone_number || null;
        }
      } catch (mErr) {
        console.warn("Optional Meta verification notice:", mErr.message);
      }
    }

    const finalParentClientId = parent_client_id !== undefined ? (parent_client_id || null) : current.parent_client_id;
    const finalWhatsappMode = whatsapp_mode !== undefined && whatsapp_mode !== null ? whatsapp_mode : current.whatsapp_mode;
    const finalPhoneId = meta_phone_number_id !== undefined ? (meta_phone_number_id ? meta_phone_number_id.trim() : null) : current.meta_phone_number_id;
    const finalWabaId = meta_waba_id !== undefined ? (meta_waba_id ? meta_waba_id.trim() : null) : current.meta_waba_id;
    const finalAccessToken = meta_access_token && meta_access_token.trim() !== "" ? meta_access_token.trim() : current.meta_access_token;
    const finalStatus = status !== undefined && status !== null ? status : (current.status || "active");
    const finalShowBilling = show_billing !== undefined ? (show_billing === true || show_billing === "true") : (current.show_billing !== false);

    const updateResult = await db.query(`
      UPDATE public.users SET
        username = $1,
        password = $2,
        raw_password = $3,
        role = $4,
        parent_client_id = $5,
        whatsapp_mode = $6,
        meta_phone_number_id = $7,
        meta_waba_id = $8,
        meta_access_token = $9,
        meta_verified_name = $10,
        meta_display_phone_number = $11,
        status = $12,
        show_billing = $13
      WHERE id = $14
      RETURNING id, username, role, parent_client_id, whatsapp_mode, meta_phone_number_id, meta_waba_id, meta_access_token, meta_display_phone_number, meta_verified_name, status, raw_password, wallet_balance, currency, COALESCE(show_billing, true) as show_billing;
    `, [
      finalUsername,
      finalPassword,
      finalRawPassword,
      finalRole,
      finalParentClientId,
      finalWhatsappMode,
      finalPhoneId,
      finalWabaId,
      finalAccessToken,
      verifiedName,
      displayPhone,
      finalStatus,
      finalShowBilling,
      id,
    ]);

    invalidateSession();
    const io = req.app.get("io");
    if (finalStatus !== "active") {
      disconnectAccount(io, id);
      await webWhatsApp.stopTenant(id);
    }
    emitToTenant(io, id, "billing_visibility_changed", { user_id: id, show_billing: finalShowBilling });
    emitToTenant(io, id, "user_updated", { id, show_billing: finalShowBilling });

    // The wallet moves only through the change the admin made. Writing back the balance
    // that was on screen would undo any messages charged while the form was open.
    const updatedUser = updateResult.rows[0];
    const target = parseFloat(wallet_balance);
    const shown = parseFloat(req.body?.previous_wallet_balance ?? current.wallet_balance);
    const change = Math.round((target - shown) * 10000) / 10000;
    if (Number.isFinite(change) && change !== 0 && !isMasterAdmin(current)) {
      const adjusted = await adjustWallet(id, change);
      if (adjusted.error) return res.status(400).json({ error: adjusted.error });
      updatedUser.wallet_balance = adjusted.balance;
      emitToTenant(io, id, "wallet_updated", { user_id: id, new_balance: adjusted.balance });
    }

    return res.json({
      message: "User successfully updated!",
      user: updatedUser,
    });
  } catch (err) {
    console.error("Update user error:", err);
    return res.status(500).json({ error: "Failed to update user." });
  }
});

/**
 * PATCH /api/users/:id/web-whatsapp { allowed }
 * Lets one client link numbers through WhatsApp Web (Master Admin only).
 * Switching it off disconnects their linked numbers but keeps the chats.
 */
router.patch("/:id/web-whatsapp", requireMasterAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    if (typeof req.body?.allowed !== "boolean") return res.status(400).json({ error: "Choose on or off." });
    const result = await db.query(
      `UPDATE public.users SET allow_web_whatsapp = $1 WHERE id = $2 AND parent_client_id IS NULL
       RETURNING id, username, allow_web_whatsapp`,
      [req.body.allowed, id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Client not found. Team logins use their client's setting." });
    if (!req.body.allowed) await webWhatsApp.stopTenant(id);
    emitToTenant(req.app.get("io"), id, "web_whatsapp_changed", { user_id: id, allowed: req.body.allowed });
    res.json({ user: result.rows[0] });
  } catch (err) {
    console.error("Web WhatsApp access error:", err);
    res.status(500).json({ error: "Failed to change WhatsApp Web access." });
  }
});

/**
 * PATCH /api/users/:id/billing-visibility
 * Toggle billing dashboard visibility for a client in real-time (Master Admin only)
 */
router.patch("/:id/billing-visibility", requireMasterAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { show_billing } = req.body || {};

    const isEnabled = show_billing === true || show_billing === "true";

    const result = await db.query(
      `UPDATE public.users 
       SET show_billing = $1 
       WHERE id = $2 
       RETURNING id, username, role, COALESCE(show_billing, true) as show_billing`,
      [isEnabled, id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "User not found." });
    }

    const updatedUser = result.rows[0];

    invalidateSession();
    const io = req.app.get("io");
    emitToTenant(io, id, "billing_visibility_changed", { user_id: id, show_billing: isEnabled });
    emitToTenant(io, id, "user_updated", { id, show_billing: isEnabled });

    return res.json({
      success: true,
      message: `Billing dashboard ${isEnabled ? "enabled" : "hidden"} for client "${updatedUser.username}".`,
      user: updatedUser,
    });
  } catch (err) {
    console.error("Toggle billing visibility error:", err);
    return res.status(500).json({ error: "Failed to update billing visibility." });
  }
});

/**
 * DELETE /api/users/:id
 * Deletes a user (Master Admin only; cannot delete master admin)
 */
/** GET /api/users/:id/data: what deleting this account would remove. */
router.get("/:id/data", requireMasterAdmin, async (req, res) => {
  try {
    res.json(await countAccountData(req.params.id));
  } catch (err) {
    console.error("Count account data error:", err.message);
    res.status(500).json({ error: "Could not count this client's data." });
  }
});

router.delete("/:id", requireMasterAdmin, async (req, res) => {
  const { id } = req.params;

  try {
    const existing = await db.query("SELECT * FROM public.users WHERE id = $1", [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: "User not found." });
    }

    if (isMasterAdmin(existing.rows[0])) {
      return res.status(400).json({ error: "Master Admin account cannot be deleted." });
    }

    if (existing.rows[0].id === req.user.id) {
      return res.status(400).json({ error: "You cannot delete your own account." });
    }

    // Data goes only when the person chose "Delete everything" in the dialog that lists it
    const everything = req.query.everything === "1";
    const usage = everything ? "" : await getAccountUsage(id);
    if (usage) {
      return res.status(409).json({
        error: `"${existing.rows[0].username}" still has data (${usage}). Suspend the account instead: login stops and nothing is lost.`,
        has_data: true,
      });
    }

    const ids = await accountIds(id);
    const [campaigns, linked] = await Promise.all([
      db.query("SELECT id, name FROM campaigns WHERE user_id = ANY($1::uuid[])", [ids]),
      db.query("SELECT id FROM user_whatsapp_channels WHERE user_id = ANY($1::uuid[]) AND kind = 'web'", [ids]),
    ]);
    const sending = campaigns.rows.find((c) => isCampaignBusy(c.id));
    if (sending) return res.status(409).json({ error: `The campaign "${sending.name}" is still sending. Pause it first, then delete.` });

    await deleteAccountData(id);
    // The phone must not keep a linked device that nobody can see any more
    for (const channel of linked.rows) await webWhatsApp.logout(channel.id).catch((err) => console.warn("Unlink failed:", err.message));
    invalidateSession();
    disconnectAccount(req.app.get("io"), id);

    return res.json({ message: `User "${existing.rows[0].username}" successfully deleted.` });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error("Delete user error:", err);
    return res.status(500).json({ error: "Failed to delete user." });
  }
});

// ============================================
// TEAM MEMBERS / SUB-LOGINS UNDER A CLIENT
// ============================================

/**
 * GET /api/users/team
 * Returns sub-user team logins under the active client organization
 */
router.get("/team", async (req, res) => {
  try {
    const isMaster = isMasterAdmin(req.user);
    const parentId = isMaster
      ? (req.targetUserId || req.user.id)
      : (req.user.parent_client_id || req.user.id);

    const result = await db.query(
      `SELECT id, username, role, status, raw_password, created_at, parent_client_id 
       FROM public.users 
       WHERE parent_client_id = $1 
       ORDER BY created_at ASC`,
      [parentId]
    );

    // Saved passwords are for the workspace owner, not for fellow team logins
    const canSeePasswords = !req.user.parent_client_id;
    return res.json({
      team: result.rows.map((m) => (canSeePasswords ? m : { ...m, raw_password: undefined })),
    });
  } catch (err) {
    console.error("Fetch team error:", err);
    return res.status(500).json({ error: "Failed to load team members." });
  }
});

/**
 * POST /api/users/team
 * Creates a sub-user login under the client organization
 */
router.post("/team", requireWorkspaceOwner, async (req, res) => {
  const { username, password } = req.body || {};
  const cleanUser = username?.trim();
  const cleanPass = password?.trim();

  if (!cleanUser || !cleanPass) {
    return res.status(400).json({ error: "Username and password are required." });
  }
  if (cleanPass.length < MIN_PASSWORD) {
    return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD} characters.` });
  }

  try {
    const isMaster = isMasterAdmin(req.user);
    const parentId = isMaster
      ? (req.body.parent_client_id || req.targetUserId || req.user.id)
      : (req.user.parent_client_id || req.user.id);

    // Verify username uniqueness
    const check = await db.query(
      "SELECT id FROM public.users WHERE LOWER(TRIM(username)) = LOWER(TRIM($1))",
      [cleanUser]
    );
    if (check.rows.length > 0) {
      return res.status(409).json({ error: `Username "${cleanUser}" already exists.` });
    }

    const hashedPassword = await bcrypt.hash(cleanPass, 10);
    const result = await db.query(
      `INSERT INTO public.users (username, password, raw_password, role, parent_client_id, status, created_by, wallet_balance)
       VALUES ($1, $2, $3, 'user', $4, 'active', $5, 0.00)
       RETURNING id, username, role, parent_client_id, raw_password, created_at`,
      [cleanUser, hashedPassword, cleanPass, parentId, req.user.username]
    );

    return res.status(201).json({
      message: `Team member login "${cleanUser}" created successfully!`,
      member: result.rows[0],
    });
  } catch (err) {
    console.error("Create team error:", err);
    return res.status(500).json({ error: "Failed to create team member." });
  }
});

/**
 * DELETE /api/users/team/:id
 * Deletes a sub-user team login under this client
 */
router.delete("/team/:id", requireWorkspaceOwner, async (req, res) => {
  try {
    const memberId = req.params.id;
    const isMaster = isMasterAdmin(req.user);
    const parentId = isMaster ? null : (req.user.parent_client_id || req.user.id);

    if (parentId) {
      const del = await db.query(
        "DELETE FROM public.users WHERE id = $1 AND parent_client_id = $2 RETURNING id, username",
        [memberId, parentId]
      );
      if (del.rows.length === 0) {
        return res.status(404).json({ error: "Team member not found or access denied." });
      }
      invalidateSession();
      return res.json({ message: `Team member "${del.rows[0].username}" removed.` });
    } else {
      const del = await db.query(
        "DELETE FROM public.users WHERE id = $1 AND role != 'master_admin' AND parent_client_id IS NOT NULL RETURNING id, username",
        [memberId]
      );
      if (del.rows.length === 0) return res.status(404).json({ error: "Team member not found." });
      invalidateSession();
      return res.json({ message: `Team member "${del.rows[0].username}" removed.` });
    }
  } catch (err) {
    return res.status(500).json({ error: "Failed to delete team member." });
  }
});

module.exports = router;
