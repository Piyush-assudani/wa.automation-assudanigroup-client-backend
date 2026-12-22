/**
 * Everything one client owns, and removing all of it.
 * Phone numbers are saved once for all clients, so some of a client's contacts and messages belong to
 * somebody else's campaign as well. Those always stay, and move to the account that uses them.
 */
const db = require("../db");
const { deleteFileFromServer } = require("./localStorageService");

const refuse = (message) => Object.assign(new Error(message), { status: 409 });

/** The client and its team logins. */
const accountIds = async (id, run = db) =>
  (await run.query("SELECT id FROM users WHERE id = $1 OR parent_client_id = $1", [id])).rows.map((r) => r.id);

/** SQL: every message touching accounts $1, with the account it really belongs to. */
const ownedMessagesSql = `
  SELECT m.id, m.contact_id, m.timestamp, m.media_url,
    COALESCE(cp.user_id,
      -- An answer to another account's message on a shared number may be filed under the wrong one
      CASE WHEN m.direction = 'inbound' AND m.user_id = ANY($1::uuid[]) THEN (
        SELECT COALESCE(ocp.user_id, o.user_id) FROM messages o LEFT JOIN campaigns ocp ON ocp.id = o.campaign_id
        WHERE o.contact_id = m.contact_id AND o.direction = 'outbound' AND o.timestamp <= m.timestamp
          AND (o.sender_phone_number_id = m.sender_phone_number_id OR o.sender_phone_number_id IS NULL OR m.sender_phone_number_id IS NULL)
        ORDER BY o.timestamp DESC LIMIT 1
      ) END,
      m.user_id, c.user_id) AS owner
  FROM messages m
  JOIN contacts c ON c.id = m.contact_id
  LEFT JOIN campaigns cp ON cp.id = m.campaign_id
  WHERE m.user_id = ANY($1::uuid[]) OR c.user_id = ANY($1::uuid[]) OR cp.user_id = ANY($1::uuid[])`;

/** SQL: lists of accounts $1 that another account's campaign still needs, with that account. */
const lentListsSql = `
  SELECT DISTINCT ON (l.id) l.id, cp.user_id AS owner
  FROM contact_lists l
  JOIN campaigns cp ON (cp.contact_list_id = l.id OR l.id = ANY(cp.contact_list_ids))
  WHERE l.user_id = ANY($1::uuid[]) AND cp.user_id IS NOT NULL AND cp.user_id <> ALL($1::uuid[])
  ORDER BY l.id, cp.created_at DESC`;

/** SQL: contacts of accounts $1 that another account uses too, with that account. Reads `owned` and `lent`. */
const sharedContactsSql = `
  SELECT DISTINCT ON (c.id) c.id, x.owner
  FROM contacts c
  JOIN (
    SELECT contact_id, owner, timestamp AS at FROM owned WHERE owner IS NOT NULL AND owner <> ALL($1::uuid[])
    UNION ALL
    SELECT lm.contact_id, COALESCE(lent.owner, l.user_id), NULL FROM contact_list_members lm
    JOIN contact_lists l ON l.id = lm.list_id LEFT JOIN lent ON lent.id = l.id
    WHERE lent.id IS NOT NULL OR (l.user_id IS NOT NULL AND l.user_id <> ALL($1::uuid[]))
  ) x ON x.contact_id = c.id
  WHERE c.user_id = ANY($1::uuid[])
  ORDER BY c.id, x.at DESC NULLS LAST`;

/** What "Delete everything" would remove, and what stays because someone else uses it. */
const countAccountData = async (id) => {
  const ids = await accountIds(id);
  const { rows } = await db.query(
    `WITH owned AS MATERIALIZED (${ownedMessagesSql}), lent AS MATERIALIZED (${lentListsSql}), shared AS (${sharedContactsSql})
     SELECT
       (SELECT COUNT(*) FROM contacts WHERE user_id = ANY($1::uuid[]))::int - (SELECT COUNT(*) FROM shared)::int AS contacts,
       (SELECT COUNT(*) FROM owned WHERE owner = ANY($1::uuid[]))::int AS messages,
       (SELECT COUNT(*) FROM contact_lists WHERE user_id = ANY($1::uuid[]))::int - (SELECT COUNT(*) FROM lent)::int AS lists,
       (SELECT COUNT(*) FROM campaigns WHERE user_id = ANY($1::uuid[]))::int AS campaigns,
       (SELECT COUNT(*) FROM media_assets WHERE user_id = ANY($1::uuid[]))::int AS media,
       (SELECT COUNT(*) FROM wallet_transactions WHERE user_id = ANY($1::uuid[]))::int AS wallet_entries,
       (SELECT COUNT(*) FROM user_whatsapp_channels WHERE user_id = ANY($1::uuid[]))::int AS numbers,
       (SELECT COUNT(*) FROM users WHERE parent_client_id = $2)::int AS team_logins,
       (SELECT COUNT(*) FROM shared)::int AS kept_contacts`,
    [ids, id]
  );
  return rows[0];
};

/** Removes the client, its team logins and all their data in one step: either all of it goes, or nothing. */
const deleteAccountData = async (id) => {
  const client = await db.getClient();
  let files = [];
  try {
    await client.query("BEGIN");
    // Holding the account rows makes a new contact, message or campaign wait, so nothing slips in half way
    const locked = await client.query("SELECT id FROM users WHERE id = $1 OR parent_client_id = $1 FOR UPDATE", [id]);
    const ids = locked.rows.map((r) => r.id);
    // One that a restart cut off still says "in progress" for a while, but has stopped writing messages
    const sending = (await client.query(
      `SELECT name FROM campaigns c WHERE user_id = ANY($1::uuid[]) AND status IN ('processing', 'in_progress')
         AND EXISTS (SELECT 1 FROM messages m WHERE m.campaign_id = c.id AND m.timestamp > NOW() - INTERVAL '10 minutes') LIMIT 1`, [ids]
    )).rows[0];
    if (sending) throw refuse(`The campaign "${sending.name}" is still sending. Pause it first, then delete.`);
    const borrowed = (await client.query(
      `SELECT cp.name FROM campaigns cp JOIN user_whatsapp_channels ch ON ch.id = cp.sender_channel_id
       WHERE ch.user_id = ANY($1::uuid[]) AND cp.user_id IS NOT NULL AND cp.user_id <> ALL($1::uuid[])
         AND cp.status IN ('scheduled', 'processing', 'in_progress', 'paused') AND ch.phone_number_id IS DISTINCT FROM $2 LIMIT 1`,
      [ids, process.env.WHATSAPP_PHONE_NUMBER_ID || null]
    )).rows[0];
    if (borrowed) throw refuse(`Another account's campaign "${borrowed.name}" sends from this client's number and is not finished yet.`);

    await client.query(`CREATE TEMP TABLE owned ON COMMIT DROP AS ${ownedMessagesSql.replaceAll("$1::uuid[]", uuidArray(ids))}`);
    await client.query(`CREATE TEMP TABLE lent ON COMMIT DROP AS ${lentListsSql.replaceAll("$1::uuid[]", uuidArray(ids))}`);
    await client.query(`CREATE TEMP TABLE shared ON COMMIT DROP AS ${sharedContactsSql.replaceAll("$1::uuid[]", uuidArray(ids))}`);

    files = (await client.query(
      `SELECT media_url FROM owned WHERE owner = ANY($1::uuid[]) AND media_url IS NOT NULL
       UNION SELECT media_url FROM media_assets WHERE user_id = ANY($1::uuid[])
       UNION SELECT media_url FROM campaigns WHERE user_id = ANY($1::uuid[]) AND media_url IS NOT NULL`, [ids]
    )).rows.map((r) => r.media_url);

    // First hand over what others use, then remove the rest
    await client.query("UPDATE messages m SET user_id = o.owner FROM owned o WHERE o.id = m.id AND o.owner <> ALL($1::uuid[]) AND m.user_id IS DISTINCT FROM o.owner", [ids]);
    await client.query("UPDATE contact_lists l SET user_id = lent.owner FROM lent WHERE lent.id = l.id");
    await client.query("DELETE FROM messages m USING owned o WHERE o.id = m.id AND o.owner = ANY($1::uuid[])", [ids]);
    await client.query("UPDATE contacts c SET user_id = s.owner FROM shared s WHERE s.id = c.id");
    await client.query("DELETE FROM contacts WHERE user_id = ANY($1::uuid[])", [ids]);
    await client.query("DELETE FROM contact_lists WHERE user_id = ANY($1::uuid[])", [ids]);
    await client.query("DELETE FROM campaigns WHERE user_id = ANY($1::uuid[])", [ids]);
    await client.query("DELETE FROM media_assets WHERE user_id = ANY($1::uuid[])", [ids]);
    await client.query("DELETE FROM idempotency_keys WHERE user_id = ANY($1::uuid[])", [ids]);
    // Wallet, templates, numbers, API keys, pins and quick replies go with the account
    await client.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [ids]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // A file goes only when nothing that stayed still shows it
  if (files.length) {
    const used = new Set((await db.query(
      `SELECT media_url FROM messages WHERE media_url = ANY($1) UNION SELECT media_url FROM campaigns WHERE media_url = ANY($1)
       UNION SELECT media_url FROM media_assets WHERE media_url = ANY($1)`, [files]
    ).catch(() => ({ rows: files.map((media_url) => ({ media_url })) }))).rows.map((r) => r.media_url));
    for (const url of files) if (!used.has(url)) await deleteFileFromServer(url);
  }
};

// CREATE TABLE AS takes no parameters. The ids come from our own table and are checked again here.
const uuidArray = (ids) => {
  if (!ids.every((id) => /^[0-9a-f-]{36}$/i.test(id))) throw new Error("Unexpected account id");
  return `'{${ids.join(",")}}'::uuid[]`;
};

module.exports = { accountIds, countAccountData, deleteAccountData, ownedMessagesSql };
