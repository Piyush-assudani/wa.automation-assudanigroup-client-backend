const express = require("express");
const router = express.Router();
const db = require("../db");
const { authenticate } = require("../middleware/authMiddleware");
const { getScopeUserId } = require("../services/tenancy");

// In-memory cache for dashboard stats (5-second TTL, can be bypassed with ?nocache=1 or cleared)
const dashboardCache = new Map();
const DASHBOARD_CACHE_TTL = 5 * 1000;

// Days start at midnight in India, not in UTC
const istDate = (column) => `(${column} AT TIME ZONE 'Asia/Kolkata')::date`;

function invalidateDashboardCache() {
  dashboardCache.clear();
}

router.use(authenticate);

router.get("/", async (req, res) => {
  try {
    const { startDate, endDate, nocache } = req.query;

    const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
    if ((startDate && !isDate(startDate)) || (endDate && !isDate(endDate))) {
      return res.status(400).json({ error: "Dates must be in YYYY-MM-DD format." });
    }

    // null = every client (master admin with no client selected)
    const effectiveUserId = getScopeUserId(req);

    const cacheKey = `${effectiveUserId || "global"}_${startDate || "all"}_${endDate || "all"}`;
    if (!nocache && nocache !== "1" && nocache !== "true") {
      const cached = dashboardCache.get(cacheKey);
      if (cached && Date.now() - cached.timestamp < DASHBOARD_CACHE_TTL) {
        return res.json(cached.data);
      }
    }

    // 1. Total Contacts
    let contactsCount = 0;
    if (effectiveUserId) {
      const resC = await db.query(
        "SELECT COUNT(*) FROM public.contacts WHERE user_id = $1",
        [effectiveUserId]
      );
      contactsCount = parseInt(resC.rows[0]?.count || 0, 10);
    } else {
      const resC = await db.query("SELECT COUNT(*) FROM public.contacts");
      contactsCount = parseInt(resC.rows[0]?.count || 0, 10);
    }

    // 2. Total Contact Lists
    let listsCount = 0;
    if (effectiveUserId) {
      const resL = await db.query(
        "SELECT COUNT(*) FROM public.contact_lists WHERE user_id = $1",
        [effectiveUserId]
      );
      listsCount = parseInt(resL.rows[0]?.count || 0, 10);
    } else {
      const resL = await db.query("SELECT COUNT(*) FROM public.contact_lists");
      listsCount = parseInt(resL.rows[0]?.count || 0, 10);
    }

    // 3. Campaigns count and totals
    let campaignWhere = [];
    let campaignParams = [];
    if (effectiveUserId) {
      campaignParams.push(effectiveUserId);
      campaignWhere.push(`user_id = $${campaignParams.length}`);
    }
    if (startDate && endDate) {
      campaignParams.push(startDate, endDate);
      campaignWhere.push(
        `${istDate("created_at")} BETWEEN $${campaignParams.length - 1}::date AND $${campaignParams.length}::date`
      );
    }
    const campWhereStr = campaignWhere.length > 0 ? `WHERE ${campaignWhere.join(" AND ")}` : "";

    const campaignsRes = await db.query(
      `SELECT 
        COUNT(*) as total_campaigns
      FROM public.campaigns
      ${campWhereStr}`,
      campaignParams
    );
    const c = campaignsRes.rows[0] || {};
    const totalCampaigns = parseInt(c.total_campaigns || 0, 10);

    // 4. Message counts from messages table
    let msgWhere = [];
    let msgParams = [];
    let msgFrom = "public.messages m";

    if (effectiveUserId) {
      msgFrom += " JOIN public.contacts c ON m.contact_id = c.id LEFT JOIN public.campaigns cmp ON cmp.id = m.campaign_id";
      msgParams.push(effectiveUserId);
      msgWhere.push(`COALESCE(m.user_id, cmp.user_id, c.user_id) = $${msgParams.length}`);
    }
    if (startDate && endDate) {
      msgParams.push(startDate, endDate);
      msgWhere.push(
        `${istDate("m.timestamp")} BETWEEN $${msgParams.length - 1}::date AND $${msgParams.length}::date`
      );
    }
    const msgWhereStr = msgWhere.length > 0 ? `WHERE ${msgWhere.join(" AND ")}` : "";

    const msgsRes = await db.query(
      `SELECT 
        m.direction,
        m.status,
        COUNT(*) as count
      FROM ${msgFrom}
      ${msgWhereStr}
      GROUP BY m.direction, m.status`,
      msgParams
    );

    let totalMessagesReceived = 0;
    let exactSent = 0;
    let exactDelivered = 0;
    let exactRead = 0;
    let exactFailed = 0;

    msgsRes.rows.forEach((row) => {
      const count = parseInt(row.count, 10);
      if (row.direction === "inbound") {
        totalMessagesReceived += count;
      } else {
        if (row.status === "sent") exactSent += count;
        else if (row.status === "delivered") exactDelivered += count;
        else if (row.status === "read") exactRead += count;
        else if (row.status === "failed") exactFailed += count;
      }
    });

    // Each message has one current status: a read message was also sent and delivered.
    // Failed messages never reached WhatsApp users, so they are not counted as sent.
    const finalSent = exactSent + exactDelivered + exactRead;
    const finalDelivered = exactDelivered + exactRead;
    const finalRead = exactRead;
    const finalFailed = exactFailed;

    let deliveryRate = "0.0";
    if (finalSent > 0) {
      deliveryRate = ((finalDelivered / finalSent) * 100).toFixed(1);
    }

    const payload = {
      totalLeads: contactsCount,
      totalLists: listsCount,
      totalCampaigns,
      totalMessagesSent: finalSent,
      totalMessagesReceived,
      deliveryRate,
      campaignStatus: {
        sent: finalSent,
        delivered: finalDelivered,
        read: finalRead,
        failed: finalFailed,
      },
    };

    // Cache the result
    dashboardCache.set(cacheKey, { timestamp: Date.now(), data: payload });

    res.json(payload);
  } catch (err) {
    console.error("❌ Dashboard stats error:", err);
    res.status(500).json({ error: "Failed to generate dashboard analytics." });
  }
});

module.exports = router;
module.exports.invalidateDashboardCache = invalidateDashboardCache;
