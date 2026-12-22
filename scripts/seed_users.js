/**
 * Creates the first master admin login. Existing accounts are never modified.
 *
 *   SEED_USERNAME=... SEED_PASSWORD=... node scripts/seed_users.js
 */
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });
const bcrypt = require("bcryptjs");
const db = require("../db");

async function seed() {
  const username = process.env.SEED_USERNAME?.trim();
  const password = process.env.SEED_PASSWORD?.trim();
  if (!username || !password || password.length < 8) {
    throw new Error("Set SEED_USERNAME and SEED_PASSWORD (at least 8 characters).");
  }

  const existing = await db.query(
    "SELECT id FROM public.users WHERE LOWER(TRIM(username)) = LOWER($1)",
    [username]
  );
  if (existing.rows.length > 0) {
    console.log(`"${username}" already exists. Nothing was changed.`);
    return;
  }

  await db.query(
    "INSERT INTO public.users (username, password, role, status) VALUES ($1, $2, 'master_admin', 'active')",
    [username, await bcrypt.hash(password, 10)]
  );
  console.log(`Created master admin "${username}".`);
}

seed()
  .catch((err) => {
    console.error("Seeding failed:", err.message);
    process.exitCode = 1;
  })
  .finally(() => db.pool.end());
