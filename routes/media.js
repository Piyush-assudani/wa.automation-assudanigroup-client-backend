const fs = require("fs");
const express = require("express");
const router = express.Router();
const multer = require("multer");
const db = require("../db");
const { uploadFileToServer, deleteFileFromServer } = require("../services/localStorageService");
const { uploadMediaToMeta } = require("../services/metaApi");
const { getUserMetaConfig, authenticate } = require("../middleware/authMiddleware");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

router.use(authenticate);

const { isValidUuid, getScopeUserId, getOwnerUserId } = require("../services/tenancy");

// Assets saved before uploads had an owner: shown to everyone unless a campaign
// shows that they belong to another client.
const visibleAssetSql = `(ma.user_id = $1 OR (ma.user_id IS NULL AND NOT EXISTS (
  SELECT 1 FROM campaigns c
  WHERE c.media_url = ma.media_url AND c.user_id IS NOT NULL AND c.user_id <> $1
)))`;

const upload = multer({
  storage: multer.diskStorage({
    destination: os.tmpdir(),
    filename: (req, file, cb) => {
      cb(null, `${crypto.randomUUID()}${path.extname(file.originalname)}`);
    },
  }),
  limits: { fileSize: 64 * 1024 * 1024 }, // 64MB limit for server storage and video uploads
});

// GET /api/media - list media assets (tenant-scoped for non-master admins)
router.get("/", async (req, res) => {
  try {
    const scopeUserId = getScopeUserId(req);
    const result = await db.query(
      `SELECT ma.* FROM media_assets ma ${scopeUserId ? `WHERE ${visibleAssetSql}` : ""} ORDER BY ma.created_at DESC`,
      scopeUserId ? [scopeUserId] : []
    );
    const publicBaseUrl = (process.env.BASE_URL || process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
    const rows = result.rows.map(row => ({
      ...row,
      media_url: (publicBaseUrl && row.media_url) ? row.media_url.replace(/http:\/\/localhost:\d+/g, publicBaseUrl) : row.media_url,
    }));
    res.json(rows);
  } catch (err) {
    console.error("❌ List media error:", err);
    res.status(500).json({ error: "Failed to load the media library." });
  }
});

// POST /api/media - upload media directly to server storage
router.post("/", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file provided" });
    }

    let resourceType = "auto";
    if (req.file.mimetype.startsWith("image/")) resourceType = "image";
    if (req.file.mimetype.startsWith("video/")) resourceType = "video";
    if (req.file.mimetype.startsWith("audio/")) resourceType = "audio";

    // 1. Upload to Meta Cloud API (stream directly from temp file)
    let metaMediaId = null;
    try {
      const customConfig = await getUserMetaConfig(req);
      metaMediaId = await uploadMediaToMeta(req.file.path, req.file.mimetype, customConfig);
    } catch (metaErr) {
      console.warn("⚠️ Meta upload skipped/failed, saved to server storage:", metaErr.message);
    }

    // 2. Store file directly on local server filesystem
    const mediaUrl = await uploadFileToServer(req.file.path, "library", resourceType);

    // 3. Save to database (with tenant user_id)
    const result = await db.query(
      `INSERT INTO media_assets (user_id, original_name, media_url, meta_media_id, resource_type)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [getOwnerUserId(req), req.file.originalname.slice(0, 255), mediaUrl, metaMediaId, resourceType]
    );

    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error("❌ Media upload error:", err);
    res.status(500).json({ error: "Failed to upload media." });
  } finally {
    if (req.file) fs.promises.unlink(req.file.path).catch(() => {});
  }
});

// DELETE /api/media/:id - delete media from DB and server filesystem
router.delete("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidUuid(id)) {
      return res.status(400).json({ error: "Invalid media ID format." });
    }

    const scopeUserId = getScopeUserId(req);
    const existing = await db.query(
      `SELECT media_url FROM media_assets WHERE id = $1 ${scopeUserId ? "AND user_id = $2" : ""}`,
      scopeUserId ? [id, scopeUserId] : [id]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: "Media asset not found or unauthorized." });
    }

    const { media_url } = existing.rows[0];
    const pending = await db.query(
      `SELECT name FROM campaigns
       WHERE media_url = $1 AND status IN ('scheduled', 'processing', 'in_progress', 'paused') LIMIT 1`,
      [media_url]
    );
    if (pending.rows[0]) {
      return res.status(409).json({
        error: `This file is used by the campaign "${pending.rows[0].name}", which has not finished sending.`,
      });
    }

    await db.query(`DELETE FROM media_assets WHERE id = $1`, [id]);
    // Keep the file itself while past campaigns or chats still show it
    const used = await db.query(
      `SELECT 1 FROM messages WHERE media_url = $1 UNION ALL SELECT 1 FROM campaigns WHERE media_url = $1 LIMIT 1`,
      [media_url]
    );
    if (used.rows.length === 0) await deleteFileFromServer(media_url);
    res.json({ message: "Media deleted successfully from server" });
  } catch (err) {
    console.error("❌ Media delete error:", err);
    res.status(500).json({ error: "Failed to delete media asset." });
  }
});

module.exports = router;
