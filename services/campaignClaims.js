/**
 * The rule that one campaign never messages a person twice lives here.
 * A person is claimed in the database before anything is sent, and only a definite
 * failure gives the claim back. If the server dies between sending and saving, the
 * claim stays, so that person is reported as "not confirmed" instead of messaged again.
 */
const db = require("../db");

/** True when this person may be messaged now. Safe with several servers at once. */
const claimRecipient = async (campaignId, contactId) => {
  const result = await db.query(
    `INSERT INTO public.campaign_claims (campaign_id, contact_id)
     SELECT $1::uuid, $2::uuid
     WHERE NOT EXISTS (
       SELECT 1 FROM public.messages m
       WHERE m.campaign_id = $1 AND m.contact_id = $2 AND m.direction = 'outbound' AND m.status <> 'failed'
     )
     ON CONFLICT (campaign_id, contact_id) DO UPDATE
       SET state = 'sending', tries = campaign_claims.tries + 1, claimed_at = NOW()
       WHERE campaign_claims.state = 'failed'
     RETURNING tries`,
    [campaignId, contactId]
  );
  return result.rows.length > 0;
};

/** state: sent | failed (may be tried again) | unknown (WhatsApp never answered) */
const settleClaim = (campaignId, contactId, state) =>
  db.query("UPDATE public.campaign_claims SET state = $3 WHERE campaign_id = $1 AND contact_id = $2", [
    campaignId,
    contactId,
    state,
  ]);

module.exports = { claimRecipient, settleClaim };
