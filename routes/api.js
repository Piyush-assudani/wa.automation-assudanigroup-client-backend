const express = require("express");
const router = express.Router();
const { getAccountHealth } = require("../services/metaApi");
const { authenticate, getUserMetaConfig } = require("../middleware/authMiddleware");
const brand = require("../config/brand");

// Health per sender number (30s TTL to prevent hitting Meta rate limits)
const healthCache = new Map();
const HEALTH_CACHE_TTL = 30 * 1000;

router.get("/health", (req, res) => {
  res.json({
    status: "ok",
    app: brand.name,
    credits: brand.credits,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

router.get("/account-health", authenticate, async (req, res) => {
  let config;
  try {
    config = await getUserMetaConfig(req);
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.status ? err.message : "Failed to load account health." });
  }
  if (config?.kind === "web") return res.status(400).json({ error: "Health is reported by Meta, so it is only for official numbers." });
  const phoneId = config?.phoneId || process.env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = config?.token || process.env.META_ACCESS_TOKEN;

  if (!phoneId || !accessToken) {
    return res.json({
      status: "PENDING_CONFIG",
      display_phone_number: "Not Configured",
      quality_rating: "UNKNOWN",
      messaging_limit_tier: "TIER_250",
      configured: false,
      message: "Meta Cloud API credentials not yet set in backend .env.",
    });
  }

  const now = Date.now();
  const cached = healthCache.get(phoneId);
  if (cached && now - cached.time < HEALTH_CACHE_TTL) {
    return res.json(cached.data);
  }

  try {
    const result = await getAccountHealth(phoneId, accessToken);
    if (result.success && result.data) {
      const data = {
        ...result.data,
        configured: true,
      };
      healthCache.set(phoneId, { data, time: now });
      return res.json(data);
    } else {
      return res.json({
        status: "DISCONNECTED",
        display_phone_number: "Unavailable",
        quality_rating: "UNKNOWN",
        messaging_limit_tier: "TIER_250",
        configured: false,
        error: result.error,
        message: result.error || "Unable to reach Meta Cloud API. Please verify token.",
      });
    }
  } catch (err) {
    console.error("❌ Account health route error:", err.message);
    if (cached) return res.json(cached.data);
    return res.json({
      status: "ERROR",
      quality_rating: "UNKNOWN",
      messaging_limit_tier: "TIER_250",
      configured: false,
      error: err.message,
      message: "Failed to connect to Meta Cloud API.",
    });
  }
});

module.exports = router;
