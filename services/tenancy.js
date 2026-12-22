/**
 * Tenant helpers. Every route that reads or writes workspace data goes through
 * these so the "who owns this row?" rules live in exactly one place.
 */
const MASTER_USERNAME = "piyushassudani";

const isValidUuid = (val) =>
  typeof val === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(val);

const isMasterAdmin = (user) =>
  !!user &&
  (user.role === "master_admin" ||
    (typeof user.username === "string" && user.username.trim().toLowerCase() === MASTER_USERNAME));

/**
 * Tenant whose data a request may see. `null` means "every tenant" and is only
 * ever returned for a master admin who has not picked a client.
 */
const getScopeUserId = (req) => {
  if (isMasterAdmin(req.user)) {
    const picked = req.headers["x-client-id"] || req.query?.client_id;
    return isValidUuid(picked) ? picked : null;
  }
  return req.targetUserId || req.user?.id;
};

/** Tenant that new rows are written to (a master with no client picked writes to their own). */
const getOwnerUserId = (req) => req.targetUserId || req.user?.id || null;

/** SQL: may tenant `param` see contact `alias`? */
const contactAccessSql = (alias, param) => `(
  ${alias}.user_id = ${param}
  OR EXISTS (
    SELECT 1 FROM public.contact_list_members acl_m
    JOIN public.contact_lists acl_l ON acl_l.id = acl_m.list_id
    WHERE acl_m.contact_id = ${alias}.id AND acl_l.user_id = ${param}
  )
  OR EXISTS (
    SELECT 1 FROM public.messages acl_msg
    LEFT JOIN public.campaigns acl_c ON acl_c.id = acl_msg.campaign_id
    WHERE acl_msg.contact_id = ${alias}.id
      AND COALESCE(acl_msg.user_id, acl_c.user_id) = ${param}
  )
)`;

/**
 * SQL: may tenant `param` see message `alias`? Rows saved before messages had an
 * owner stay visible to every tenant that can open the contact, as they always were.
 */
const messageAccessSql = (alias, param) => `(
  COALESCE(
    ${alias}.user_id,
    (SELECT own_c.user_id FROM public.campaigns own_c WHERE own_c.id = ${alias}.campaign_id),
    ${param}
  ) = ${param}
)`;

/** Loads a row by id only when the caller's workspace owns it. */
const loadOwned = async (db, table, id, scopeUserId) => {
  if (!["campaigns", "contact_lists"].includes(table)) throw new Error("Unsupported table");
  const result = scopeUserId
    ? await db.query(`SELECT * FROM public.${table} WHERE id = $1 AND user_id = $2`, [id, scopeUserId])
    : await db.query(`SELECT * FROM public.${table} WHERE id = $1`, [id]);
  return result.rows[0] || null;
};

const loadContact = async (db, id, scopeUserId) => {
  const result = scopeUserId
    ? await db.query(
        `SELECT c.* FROM public.contacts c WHERE c.id = $1 AND ${contactAccessSql("c", "$2::uuid")}`,
        [id, scopeUserId]
      )
    : await db.query("SELECT * FROM public.contacts WHERE id = $1", [id]);
  return result.rows[0] || null;
};

/** May this workspace link numbers through WhatsApp Web? The master admin always may. */
const isWebAllowed = async (db, userId) => {
  const user = (await db.query("SELECT id, username, role, allow_web_whatsapp FROM public.users WHERE id = $1", [userId])).rows[0];
  return isMasterAdmin(user) || user?.allow_web_whatsapp === true;
};

module.exports = {
  isWebAllowed,
  MASTER_USERNAME,
  isValidUuid,
  isMasterAdmin,
  getScopeUserId,
  getOwnerUserId,
  contactAccessSql,
  messageAccessSql,
  loadOwned,
  loadContact,
};
