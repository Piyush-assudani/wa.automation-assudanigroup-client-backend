/**
 * Campaign numbers count people, not rows. Every try is its own row in `messages`,
 * so someone who failed twice and then got it is one person who got it on try 3.
 */
const db = require("../db");

const RANK_SQL = (m) => `(CASE ${m}.status WHEN 'read' THEN 3 WHEN 'delivered' THEN 2 WHEN 'sent' THEN 1 ELSE 0 END)`;

/** SQL lateral body: people totals of campaign `c`. */
const peopleTotalsSql = (c) => `
  SELECT COUNT(*)::int AS total_messages,
         COUNT(*) FILTER (WHERE best = 2)::int AS total_delivered,
         COUNT(*) FILTER (WHERE best = 3)::int AS total_read,
         COUNT(*) FILTER (WHERE best = 0)::int AS total_failed,
         COUNT(*) FILTER (WHERE best > 0)::int AS total_reached,
         COUNT(*) FILTER (WHERE tries > 1)::int AS repeated_people,
         COALESCE(SUM(tries), 0)::int AS total_tries,
         COUNT(*) FILTER (WHERE got > 1)::int AS doubled_people,
         MAX(last_try) AS last_try_at
  FROM (
    SELECT MAX(${RANK_SQL("m")}) AS best, COUNT(*) AS tries, COUNT(*) FILTER (WHERE m.status <> 'failed') AS got,
           MAX(m.timestamp) AS last_try
    FROM public.messages m
    WHERE m.campaign_id = ${c}.id AND m.direction = 'outbound'
    GROUP BY m.contact_id
  ) person`;

/** SQL: one row per person of campaign $1, their best result, with how many tries it took. */
const bestRowsSql = `
  SELECT DISTINCT ON (m.contact_id) m.*,
         COUNT(*) OVER (PARTITION BY m.contact_id)::int AS tries,
         MIN(m.timestamp) OVER (PARTITION BY m.contact_id) AS first_try_at
  FROM public.messages m
  WHERE m.campaign_id = $1 AND m.direction = 'outbound'
  ORDER BY m.contact_id, ${RANK_SQL("m")} DESC, m.timestamp DESC`;

/** First send, first repeat, second repeat... with what each one achieved. */
const getRounds = async (campaignId) => {
  const result = await db.query(
    `SELECT round, COUNT(*)::int AS tried,
            COUNT(*) FILTER (WHERE status <> 'failed')::int AS reached,
            COUNT(*) FILTER (WHERE status IN ('delivered', 'read'))::int AS delivered,
            COUNT(*) FILTER (WHERE status = 'read')::int AS read,
            COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
            MIN(timestamp) AS started_at, MAX(timestamp) AS ended_at
     FROM (
       SELECT m.status, m.timestamp,
              ROW_NUMBER() OVER (PARTITION BY m.contact_id ORDER BY m.timestamp, m.id)::int AS round
       FROM public.messages m WHERE m.campaign_id = $1 AND m.direction = 'outbound'
     ) t
     GROUP BY round ORDER BY round`,
    [campaignId]
  );
  return result.rows;
};

/** SQL condition: `m` is a failed try that a later try of the same campaign replaced. */
const supersededSql = (m) => `(${m}.status = 'failed' AND ${m}.campaign_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM public.messages later
  WHERE later.campaign_id = ${m}.campaign_id AND later.contact_id = ${m}.contact_id AND later.id <> ${m}.id
    AND (later.status <> 'failed' OR (later.timestamp, later.id) > (${m}.timestamp, ${m}.id))
))`;

/** Longer than any gap between two messages of a running campaign. */
const QUIET_MS = 2 * 60 * 1000;

/**
 * What a campaign is really doing. A restart ends the sending but leaves "in_progress" in the
 * database, so that word alone does not mean messages are going out.
 */
const liveState = (campaign, { active, lastTryAt, remaining }) => {
  if (active) return { status: campaign.status, is_running: true };
  if (!["in_progress", "processing"].includes(campaign.status)) return { status: campaign.status, is_running: false };
  // Only look at real past activity (a stale future scheduled_at must never keep a dead run showing "Sending")
  const now = Date.now();
  const last = Math.max(
    ...[campaign.created_at, lastTryAt].map((t) => {
      const ms = t ? new Date(t).getTime() : 0;
      return ms <= now ? ms : 0;
    })
  );
  if (process.env.USE_REDIS === "true" || (last > 0 && now - last < QUIET_MS)) return { status: campaign.status, is_running: true };
  return { status: remaining > 0 ? "paused" : "completed", is_running: false };
};

const { dailyLimit: webDailyLimit, closedUntil, nextMorning } = require("./webPace");

const WEB_AVG_SECONDS_PER_MSG = (45 + 90) / 2 + ((4 + 8) / 2) * 60 / ((15 + 20) / 2); // ~88.1s
const META_AVG_SECONDS_PER_MSG = 1.0;
const IST_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = 11 * 60 * 60 * 1000; // 9 AM - 8 PM IST

const formatDuration = (totalSeconds) => {
  const secs = Math.max(0, Math.round(totalSeconds));
  if (secs < 60) return `~${secs} sec`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `~${mins} min`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `~${hours} hr ${remMins} min` : `~${hours} hr`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `~${days}d ${remHours}h` : `~${days}d`;
};

/**
 * Estimates remaining active sending time and calendar finish timestamp.
 * Accounts for WhatsApp Web's 45-90s gap + rest breaks + daily limit + 9 AM-8 PM IST window.
 */
const estimateCampaignEta = ({ remaining, isWeb, dailyLimitValue, linkedAt, sentToday = 0, scheduledAt = null, now = Date.now() }) => {
  const count = Math.max(0, Number(remaining) || 0);
  if (count === 0) {
    return { eta_seconds: 0, eta_finish_at: null, eta_label: null, eta_days: 0, eta_daily_limit: null };
  }

  const perMsgSec = isWeb ? WEB_AVG_SECONDS_PER_MSG : META_AVG_SECONDS_PER_MSG;
  const activeSeconds = Math.round(count * perMsgSec);
  const scheduledMs = scheduledAt ? new Date(scheduledAt).getTime() : 0;
  const startMs = scheduledMs > now ? scheduledMs : now;

  if (!isWeb) {
    return {
      eta_seconds: activeSeconds,
      eta_finish_at: new Date(startMs + activeSeconds * 1000).toISOString(),
      eta_label: formatDuration(activeSeconds),
      eta_days: 1,
      eta_daily_limit: null,
    };
  }

  const limit = webDailyLimit({ daily_limit: dailyLimitValue, created_at: linkedAt });
  const maxByWindow = Math.max(1, Math.floor((WINDOW_MS / 1000) / perMsgSec)); // ~449 msgs/day in 9 AM-8 PM
  const perDayCap = Math.max(1, Math.min(limit, maxByWindow));

  let left = count;
  let cursor = startMs;
  let dayIndex = 0;

  // Walk forward day by day within 9 AM - 8 PM IST windows (cap safety at 365 days)
  while (left > 0 && dayIndex < 365) {
    const isToday = dayIndex === 0;
    const isClosed = closedUntil(cursor);
    if (isClosed) {
      cursor = isClosed.getTime();
    }
    const dayStartIst = Math.floor((cursor + IST_MS) / DAY_MS) * DAY_MS - IST_MS;
    const windowEnd = dayStartIst + 20 * 60 * 60 * 1000;
    const availMs = Math.max(0, windowEnd - cursor);
    const availByClock = Math.floor((availMs / 1000) / perMsgSec);
    const availByLimit = isToday && scheduledMs <= now ? Math.max(0, limit - Math.max(0, Number(sentToday) || 0)) : limit;
    const canSendNow = Math.min(left, availByClock, availByLimit);

    if (canSendNow > 0) {
      cursor += canSendNow * perMsgSec * 1000;
      left -= canSendNow;
    }
    if (left > 0) {
      cursor = nextMorning(cursor).getTime();
      dayIndex += 1;
    }
  }

  const days = Math.max(1, Math.ceil(count / perDayCap));
  const finishIso = new Date(Math.round(cursor)).toISOString();
  const label = days > 1
    ? `${formatDuration(activeSeconds)} active (~${days} days at ${perDayCap}/day)`
    : formatDuration(activeSeconds);

  return {
    eta_seconds: activeSeconds,
    eta_finish_at: finishIso,
    eta_label: label,
    eta_days: days,
    eta_daily_limit: limit,
  };
};

module.exports = { liveState, peopleTotalsSql, bestRowsSql, getRounds, supersededSql, estimateCampaignEta };
