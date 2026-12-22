/**
 * Which campaign does a reply belong to? The last one that reached the customer
 * before they wrote. Shared by the campaign list, the report and the chat filter,
 * so all three always show the same number.
 */

/** SQL: message `r` is a reply to campaign message `cm` of campaign `c`. */
const isReplySql = (r, cm, c) => `(
  ${r}.contact_id = ${cm}.contact_id
  AND ${r}.direction = 'inbound'
  AND ${r}.timestamp >= ${cm}.timestamp
  AND COALESCE(${r}.user_id, ${c}.user_id) IS NOT DISTINCT FROM ${c}.user_id
  AND NOT EXISTS (
    SELECT 1 FROM public.messages nx
    JOIN public.campaigns nc ON nc.id = nx.campaign_id
    WHERE nx.contact_id = ${cm}.contact_id
      AND nx.direction = 'outbound' AND nx.status IS DISTINCT FROM 'failed'
      AND nx.campaign_id <> ${c}.id
      AND nx.timestamp > ${cm}.timestamp AND nx.timestamp <= ${r}.timestamp
      AND nc.user_id IS NOT DISTINCT FROM ${c}.user_id
  )
)`;

/** SQL lateral body: people who replied to campaign `c`, and how many of them wait unread. */
const replyCountsSql = (c) => `
  SELECT COUNT(DISTINCT r.contact_id)::int AS reply_count,
         COUNT(DISTINCT r.contact_id) FILTER (WHERE r.status IS DISTINCT FROM 'read')::int AS unread_reply_count
  FROM public.messages cm
  -- OFFSET 0 keeps the lookup per person; without it the database reads every message once per campaign
  CROSS JOIN LATERAL (
    SELECT r.contact_id, r.status FROM public.messages r WHERE ${isReplySql("r", "cm", c)} OFFSET 0
  ) r
  WHERE cm.campaign_id = ${c}.id AND cm.direction = 'outbound' AND cm.status IS DISTINCT FROM 'failed'`;

module.exports = { isReplySql, replyCountsSql };
