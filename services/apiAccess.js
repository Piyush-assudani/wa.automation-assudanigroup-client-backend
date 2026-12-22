/** Who an API key acts as, and the one number it may use. */
const crypto = require("crypto");
const db = require("../db");

const hashKey = (key) => crypto.createHash("sha256").update(key).digest("hex");

/** Loads a working key, or null. Stopping a key takes effect on the very next request. */
const findKey = async (key) => {
  if (!/^ac_[\w-]{43}$/.test(key || "")) return null;
  const result = await db.query("SELECT * FROM public.api_keys WHERE key_hash = $1 AND revoked_at IS NULL", [hashKey(key)]);
  const found = result.rows[0];
  if (!found) return null;
  if (!found.last_used_at || Date.now() - new Date(found.last_used_at).getTime() > 60000) {
    db.query("UPDATE public.api_keys SET last_used_at = NOW() WHERE id = $1", [found.id]).catch(() => {});
  }
  return found;
};

module.exports = { hashKey, findKey };
