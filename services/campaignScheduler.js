const db = require("../db");
const { emitToTenant } = require("./realtime");
const { processCampaign, reserveCampaign, releaseCampaign, isCampaignBusy } = require("./campaignProcessor");
const { fetchRemainingContacts, countRemainingContacts, inspectTemplate, buildMessages, resolveCampaignSender } = require("./campaignService");

const TICK_MS = 30 * 1000;
const GIVE_UP_AFTER_MS = 15 * 60 * 1000;
let timer = null;

const setStatus = async (io, campaign, status, message) => {
  await db.query("UPDATE public.campaigns SET status = $1 WHERE id = $2", [status, campaign.id]);
  emitToTenant(io, campaign.user_id, "campaign_status_changed", { campaignId: campaign.id, status, message });
};

const dispatch = async (io, campaign) => {
  if (!reserveCampaign(campaign.id)) return;
  let handedOver = false;
  try {
    const remaining = await fetchRemainingContacts(campaign.id);
    if (remaining.length === 0) {
      // A campaign that was waiting for the morning may have nobody left
      if (Number(campaign.total_sent) > 0) return await setStatus(io, campaign, "completed");
      await setStatus(io, campaign, "failed", "The selected lists have no eligible recipients.");
      return;
    }

    const sender = await resolveCampaignSender(campaign);
    const template = await inspectTemplate(sender.config, campaign.template_name, campaign.language_code);
    if (template.category && template.category !== campaign.template_category) {
      await db.query("UPDATE public.campaigns SET template_category = $1 WHERE id = $2", [template.category, campaign.id]);
    }

    const batch = campaign.batch_size ? remaining.slice(0, campaign.batch_size) : remaining;
    handedOver = true;
    processCampaign(
      buildMessages(batch, template.paramCount, campaign.message_text),
      campaign.id,
      campaign.template_name,
      template.language || campaign.language_code || "en_US",
      io,
      campaign.media_id,
      campaign.media_type || template.headerFormat,
      campaign.media_url,
      sender.config,
      sender.phoneId,
      sender.phone,
      { maxConsecutiveFailures: campaign.max_consecutive_failures, partial: batch.length < remaining.length }
    ).catch((err) => console.error(`Scheduled campaign ${campaign.id} error:`, err.message));
  } catch (err) {
    console.error(`Could not start scheduled campaign ${campaign.id}:`, err.message);
    // Usually Meta or the network is briefly down: try again on the next tick, but not forever.
    const overdue = Date.now() - new Date(campaign.scheduled_at).getTime();
    if (overdue < GIVE_UP_AFTER_MS) await setStatus(io, campaign, "scheduled");
    else await setStatus(io, campaign, "paused", `Could not start on schedule: ${err.message}. Resume it when ready.`);
  } finally {
    if (!handedOver) releaseCampaign(campaign.id);
  }
};

/** Claims due campaigns atomically, so two server instances never send the same one. */
const claimDueCampaigns = async () => {
  const result = await db.query(`
    UPDATE public.campaigns SET status = 'processing'
    WHERE id IN (
      SELECT id FROM public.campaigns
      WHERE status = 'scheduled' AND scheduled_at <= NOW()
      ORDER BY scheduled_at ASC LIMIT 5
      FOR UPDATE SKIP LOCKED
    )
    RETURNING *`);
  return result.rows;
};

/** A restart ends the sending loop. Such a campaign is finished when nobody is left, otherwise paused so it can be resumed. */
const pauseInterruptedCampaigns = async (io) => {
  if (process.env.USE_REDIS === "true") return;
  const stale = await db.query(`
    SELECT c.id, c.user_id FROM public.campaigns c
    WHERE c.status IN ('in_progress', 'processing')
      AND GREATEST(c.created_at, COALESCE(c.scheduled_at, c.created_at)) < NOW() - INTERVAL '10 minutes'
      AND NOT EXISTS (
        SELECT 1 FROM public.messages m
        WHERE m.campaign_id = c.id AND m.timestamp > NOW() - INTERVAL '10 minutes'
      )`);
  for (const campaign of stale.rows) {
    if (isCampaignBusy(campaign.id)) continue;
    if ((await countRemainingContacts(campaign.id)) === 0) {
      await setStatus(io, campaign, "completed");
      continue;
    }
    await setStatus(io, campaign, "paused", "Sending was interrupted. Resume to continue with the remaining recipients.");
  }
};

const tick = async (io) => {
  try {
    await pauseInterruptedCampaigns(io);
    for (const campaign of await claimDueCampaigns()) await dispatch(io, campaign);
  } catch (err) {
    console.error("Campaign scheduler error:", err.message);
  }
};

const startCampaignScheduler = (io) => {
  if (timer || process.env.ENABLE_SCHEDULER === "false") return;
  console.log("⏱️ Campaign scheduler started (checks every 30s)");
  timer = setInterval(() => tick(io), TICK_MS);
  timer.unref();
};

module.exports = { startCampaignScheduler, tick };
