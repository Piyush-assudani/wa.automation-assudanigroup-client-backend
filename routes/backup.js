const express = require("express");
const router = express.Router();
const db = require("../db");
const { authenticate, requireMasterAdmin } = require("../middleware/authMiddleware");
const { isMasterAdmin, isValidUuid, getScopeUserId } = require("../services/tenancy");
const { sendBackup, BACKUP_TYPES } = require("../services/dataBackup");

/**
 * GET /api/backup/zip/:type/:id
 * One client, contact list, campaign, contact or file as a ZIP, to save before deleting it. Administrators only.
 */
router.get("/zip/:type/:id", authenticate, async (req, res) => {
  const { type, id } = req.params;
  const master = isMasterAdmin(req.user);
  if (!master && (type === "client" || req.user.role !== "admin")) {
    return res.status(403).json({ error: "Only an administrator can download this data." });
  }
  if (!BACKUP_TYPES.includes(type) || !isValidUuid(id)) return res.status(400).json({ error: "This cannot be downloaded." });
  try {
    await sendBackup(res, type, id, getScopeUserId(req));
  } catch (err) {
    if (!err.status) console.error("❌ Backup download error:", err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : "The backup could not be made. Nothing was deleted." });
  }
});

router.use(authenticate, requireMasterAdmin);

/**
 * GET /api/backup/export
 * Generates a full point-in-time JSON backup of critical business data
 * (excluding sensitive credentials/passwords) for disaster recovery.
 */
router.get("/export", async (req, res) => {
  try {
    const [
      users,
      contacts,
      contactLists,
      listMembers,
      campaigns,
      walletTx,
      clientTemplates,
      mediaAssets,
      messages,
      channels,
    ] = await Promise.all([
      db.query(
        `SELECT id, username, role, parent_client_id, show_billing, whatsapp_mode, status, wallet_balance, currency, per_msg_rate, created_at
         FROM public.users ORDER BY created_at ASC`
      ),
      db.query(`SELECT id, phone_number, name, city, user_id, is_opted_out, created_at FROM public.contacts`),
      db.query(`SELECT id, name, user_id, created_at FROM public.contact_lists`),
      db.query(`SELECT list_id, contact_id FROM public.contact_list_members`),
      db.query(
        `SELECT *
         FROM public.campaigns ORDER BY created_at DESC`
      ),
      db.query(
        `SELECT *
         FROM public.wallet_transactions ORDER BY created_at DESC`
      ),
      db.query(`SELECT id, user_id, template_name, meta_template_id, language, category, created_at FROM public.client_templates`),
      db.query(`SELECT id, user_id, original_name, media_url, meta_media_id, resource_type, created_at FROM public.media_assets`),
      db.query(`SELECT * FROM public.messages ORDER BY timestamp ASC`),
      db.query(
        `SELECT id, user_id, channel_name, phone_number_id, waba_id, display_phone_number, verified_name, status, is_default, kind, daily_limit, created_at
         FROM public.user_whatsapp_channels`
      ),
    ]);

    const snapshot = {
      exported_at: new Date().toISOString(),
      version: "2.0",
      counts: {
        users: users.rowCount,
        contacts: contacts.rowCount,
        contact_lists: contactLists.rowCount,
        contact_list_members: listMembers.rowCount,
        campaigns: campaigns.rowCount,
        wallet_transactions: walletTx.rowCount,
        client_templates: clientTemplates.rowCount,
        media_assets: mediaAssets.rowCount,
        messages: messages.rowCount,
        whatsapp_channels: channels.rowCount,
      },
      data: {
        users: users.rows,
        contacts: contacts.rows,
        contact_lists: contactLists.rows,
        contact_list_members: listMembers.rows,
        campaigns: campaigns.rows,
        wallet_transactions: walletTx.rows,
        client_templates: clientTemplates.rows,
        media_assets: mediaAssets.rows,
        messages: messages.rows,
        whatsapp_channels: channels.rows,
      },
    };

    res.setHeader("Content-Disposition", `attachment; filename="assudani-connect-backup-${Date.now()}.json"`);
    res.json(snapshot);
  } catch (err) {
    console.error("❌ Backup export error:", err.message);
    res.status(500).json({ error: "Failed to generate database backup snapshot." });
  }
});

/**
 * GET /api/backup/errors
 * Lists recent backend errors tracked in system_error_logs.
 */
router.get("/errors", async (req, res) => {
  try {
    const result = await db.query(
      `SELECT id, method, path, status_code, error_message, user_id, ip_address, created_at
       FROM public.system_error_logs
       ORDER BY created_at DESC
       LIMIT 100`
    );
    res.json(result.rows);
  } catch (err) {
    res.json([]);
  }
});

module.exports = router;

