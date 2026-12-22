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
  // Another server or a queue may be sending it, or it has only just started
  const last = Math.max(...[campaign.created_at, campaign.scheduled_at, lastTryAt].map((t) => (t ? new Date(t).getTime() : 0)));
  if (process.env.USE_REDIS === "true" || Date.now() - last < QUIET_MS) return { status: campaign.status, is_running: true };
  return { status: remaining > 0 ? "paused" : "completed", is_running: false };
};

module.exports = { liveState, peopleTotalsSql, bestRowsSql, getRounds, supersededSql };
