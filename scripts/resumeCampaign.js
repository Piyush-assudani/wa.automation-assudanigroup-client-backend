const pool = require("../db");
const { processInMemory } = require("../services/campaignProcessor");

async function startResume() {
  const campId = "2c223ab1-bce9-48cb-92b6-33feb51465c2";
  const campRes = await pool.query("SELECT * FROM campaigns WHERE id = $1", [campId]);
  if (campRes.rows.length === 0) {
    console.error("Campaign not found");
    process.exit(1);
  }
  const campaign = campRes.rows[0];

  const unsentResult = await pool.query(
    `SELECT c.id, c.phone_number, c.name, c.city
     FROM contact_list_members clm
     JOIN contacts c ON clm.contact_id = c.id
     WHERE clm.list_id = $1
       AND c.id NOT IN (
         SELECT contact_id FROM messages WHERE campaign_id = $2
       )`,
    [campaign.contact_list_id, campId]
  );

  const unsent = unsentResult.rows;
  console.log(`🚀 Resuming campaign "${campaign.name}" (${campId}) for ${unsent.length} remaining contacts...`);

  if (unsent.length === 0) {
    console.log("✅ No unsent contacts remaining. Campaign is 100% complete!");
    process.exit(0);
  }

  // Resolve Sender Channel
  let senderConfig = null;
  let senderPhoneId = campaign.sender_phone_number_id || null;
  let senderPhone = campaign.sender_phone_number || null;

  if (campaign.sender_channel_id) {
    const chanRes = await pool.query(
      `SELECT id, phone_number_id, access_token, waba_id, display_phone_number, verified_name
       FROM public.user_whatsapp_channels WHERE id = $1`,
      [campaign.sender_channel_id]
    );
    if (chanRes.rows.length > 0) {
      const chan = chanRes.rows[0];
      senderPhoneId = chan.phone_number_id;
      senderPhone = chan.display_phone_number || chan.phone_number_id;
      senderConfig = {
        channelId: chan.id,
        phoneId: chan.phone_number_id.trim(),
        token: chan.access_token.trim(),
        wabaId: chan.waba_id ? chan.waba_id.trim() : null,
        displayPhone: chan.display_phone_number,
        verifiedName: chan.verified_name,
      };
    }
  }

  const messages = unsent.map((member) => ({
    to: member.phone_number ? String(member.phone_number).replace(/\D/g, "") : "",
    contactId: member.id,
    bodyParams: [],
  }));

  console.log(`📨 Starting live dispatch of ${messages.length} messages via channel ${senderPhone} (${senderPhoneId})...`);

  await processInMemory(
    messages,
    campaign.id,
    campaign.template_name,
    campaign.language_code || "hi",
    null, // io
    campaign.media_id,
    campaign.media_type,
    campaign.media_url,
    senderConfig,
    senderPhoneId,
    senderPhone
  );

  console.log("🏁 Resume process completed successfully!");
  process.exit(0);
}

startResume().catch((err) => {
  console.error("❌ Resume script error:", err);
  process.exit(1);
});
