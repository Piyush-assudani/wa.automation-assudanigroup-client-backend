const express = require("express");
const router = express.Router();
const db = require("../db");
const { authenticate, requireMasterAdmin } = require("../middleware/authMiddleware");

router.use(authenticate);

const { isValidUuid, getScopeUserId, contactAccessSql, messageAccessSql, loadContact, MASTER_USERNAME } = require("../services/tenancy");

const cleanPhoneNumber = (raw) => {
  if (!raw) return "";
  let digits = String(raw).replace(/\D/g, "");
  if (digits.startsWith("0") && digits.length === 11) {
    digits = "91" + digits.slice(1);
  } else if (digits.length === 10) {
    digits = "91" + digits;
  } else if (digits.startsWith("00") && digits.length > 11) {
    digits = digits.slice(2);
  }
  return digits;
};

/** Links a contact that belongs to another client to this client's own "Added manually" list. */
const addToDefaultList = async (userId, contactId) => {
  const name = "Added manually";
  const found = await db.query("SELECT id FROM contact_lists WHERE user_id = $1 AND name = $2 LIMIT 1", [userId, name]);
  const listId =
    found.rows[0]?.id ||
    (await db.query("INSERT INTO contact_lists (name, user_id) VALUES ($1, $2) RETURNING id", [name, userId])).rows[0].id;
  await db.query(
    "INSERT INTO contact_list_members (list_id, contact_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    [listId, contactId]
  );
};

/**
 * GET /api/contacts
 * Returns list of contacts with latest message preview and unread counts
 * Strictly filtered by client workspace; Master Admin can view all or filter by unassigned/client.
 */
router.get("/", authenticate, async (req, res) => {
  try {
    const scopeUserId = getScopeUserId(req);
    let whereClause = "";
    if (scopeUserId) whereClause = `WHERE ${contactAccessSql("c", "$1::uuid")}`;
    else if (req.query.scope === "unassigned") whereClause = "WHERE c.user_id IS NULL";
    else if (req.query.scope === "assigned") whereClause = "WHERE c.user_id IS NOT NULL";
    const params = scopeUserId ? [scopeUserId] : [];
    const visible = (alias) => (scopeUserId ? `AND ${messageAccessSql(alias, "$1::uuid")}` : "");

    const result = await db.query(
      `SELECT
        c.id,
        c.phone_number,
        c.name,
        c.created_at,
        c.user_id,
        CASE WHEN LOWER(u.username) = '${MASTER_USERNAME}' THEN NULL ELSE u.username END AS client_owner_name,
        m.message_body as last_message,
        m.direction as last_message_direction,
        m.timestamp as last_message_time,
        (
          SELECT COUNT(*)
          FROM messages m2
          WHERE m2.contact_id = c.id
            AND m2.direction = 'inbound'
            AND m2.status IS DISTINCT FROM 'read'
            ${visible("m2")}
        ) as unread_count,
        (
          SELECT timestamp
          FROM messages m3
          WHERE m3.contact_id = c.id
            AND m3.direction = 'inbound'
            AND m3.timestamp IS NOT NULL
            ${visible("m3")}
          ORDER BY m3.timestamp DESC
          LIMIT 1
        ) as last_inbound_time
      FROM contacts c
      LEFT JOIN public.users u ON c.user_id = u.id
      LEFT JOIN LATERAL (
        SELECT lm.message_body, lm.direction, lm.timestamp
        FROM messages lm
        WHERE lm.contact_id = c.id ${visible("lm")}
        ORDER BY lm.timestamp DESC NULLS LAST
        LIMIT 1
      ) m ON true
      ${whereClause}
      ORDER BY m.timestamp DESC NULLS LAST, c.created_at DESC`,
      params
    );
    res.json(result.rows);
  } catch (err) {
    console.error("❌ List contacts error:", err);
    res.status(500).json({ error: "Failed to fetch contact directory." });
  }
});

/**
 * GET /api/contacts/:id
 * Retrieve specific contact details and 24h window status
 */
router.get("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidUuid(id)) {
      return res.status(400).json({ error: "Invalid contact ID format." });
    }

    const scopeUserId = getScopeUserId(req);
    const contact = await loadContact(db, id, scopeUserId);
    if (!contact) {
      return res.status(404).json({ error: "Contact not found" });
    }

    const lastInbound = await db.query(
      `SELECT m.timestamp FROM messages m
       WHERE m.contact_id = $1 AND m.direction = 'inbound' AND m.timestamp IS NOT NULL
         ${scopeUserId ? `AND ${messageAccessSql("m", "$2::uuid")}` : ""}
       ORDER BY m.timestamp DESC
       LIMIT 1`,
      scopeUserId ? [id, scopeUserId] : [id]
    );
    contact.last_inbound_at = lastInbound.rows[0]?.timestamp || null;
    contact.window_open = lastInbound.rows[0]?.timestamp
      ? Date.now() - new Date(lastInbound.rows[0].timestamp).getTime() < 24 * 60 * 60 * 1000
      : false;

    res.json(contact);
  } catch (err) {
    console.error("❌ Contact detail error:", err);
    res.status(500).json({ error: "Failed to retrieve contact details." });
  }
});

/**
 * POST /api/contacts
 * Add a new contact
 */
router.post("/", async (req, res) => {
  try {
    const { name, phone_number, city } = req.body || {};
    if (!phone_number) {
      return res.status(400).json({ error: "Phone number is required." });
    }

    const cleanedPhone = cleanPhoneNumber(phone_number);

    if (cleanedPhone.length < 10 || cleanedPhone.length > 15) {
      return res.status(400).json({ error: "Please enter a valid 10 to 15-digit phone number." });
    }

    const effectiveUserId = getScopeUserId(req);
    const safeName = (typeof name === "string" ? name.trim().slice(0, 255) : "") || "Unknown";
    const safeCity = typeof city === "string" ? city.trim().slice(0, 255) : "";

    const checkResult = await db.query("SELECT * FROM contacts WHERE phone_number = $1", [cleanedPhone]);
    if (checkResult.rows.length > 0) {
      const existing = checkResult.rows[0];
      // Numbers are unique platform-wide. If another client already has this one,
      // start a conversation without changing (or revealing) their saved details.
      if (effectiveUserId && existing.user_id && existing.user_id !== effectiveUserId) {
        const visible = await loadContact(db, existing.id, effectiveUserId);
        if (!visible) await addToDefaultList(effectiveUserId, existing.id);
        return res.status(200).json({
          message: "Contact ready for messaging",
          contact: { ...existing, name: visible ? existing.name : safeName, city: visible ? existing.city : safeCity },
        });
      }
      const updated = await db.query(
        `UPDATE contacts SET
           user_id = COALESCE(user_id, $1),
           name = COALESCE(NULLIF($2, 'Unknown'), name),
           city = COALESCE(NULLIF($3, ''), city)
         WHERE id = $4 RETURNING *`,
        [effectiveUserId, safeName, safeCity, existing.id]
      );
      return res.status(200).json({ message: "Contact ready for messaging", contact: updated.rows[0] });
    }

    const result = await db.query(
      "INSERT INTO contacts (name, phone_number, city, user_id) VALUES ($1, $2, $3, $4) RETURNING *",
      [safeName, cleanedPhone, safeCity, effectiveUserId]
    );

    res.status(201).json({ message: "Contact added successfully", contact: result.rows[0] });
  } catch (err) {
    console.error("❌ Add contact error:", err);
    res.status(500).json({ error: "Failed to add contact. Please try again." });
  }
});

/**
 * PUT /api/contacts/:id
 * Update contact details
 */
router.put("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidUuid(id)) {
      return res.status(400).json({ error: "Invalid contact ID format." });
    }

    const { name, phone_number, city } = req.body || {};

    if (!phone_number) {
      return res.status(400).json({ error: "Phone number is required" });
    }

    const cleanedPhone = cleanPhoneNumber(phone_number);
    if (cleanedPhone.length < 10 || cleanedPhone.length > 15) {
      return res.status(400).json({ error: "Please enter a valid 10 to 15-digit phone number." });
    }

    // Check if another contact has this phone number
    const checkResult = await db.query("SELECT id FROM contacts WHERE phone_number = $1 AND id != $2", [
      cleanedPhone,
      id,
    ]);
    if (checkResult.rows.length > 0) {
      return res.status(400).json({ error: "Another contact with this phone number already exists" });
    }

    const safeName = (typeof name === "string" ? name.trim().slice(0, 255) : "") || "Unknown";
    const safeCity = typeof city === "string" ? city.trim().slice(0, 255) : "";

    const effectiveUserId = getScopeUserId(req);
    const current = await loadContact(db, id, effectiveUserId);
    if (!current) return res.status(404).json({ error: "Contact not found" });
    if (effectiveUserId && current.user_id && current.user_id !== effectiveUserId) {
      return res.status(403).json({ error: "This number is managed by another workspace, so its details cannot be edited here." });
    }

    const result = effectiveUserId
      ? await db.query(
          "UPDATE contacts SET name = $1, phone_number = $2, city = $3 WHERE id = $4 AND (user_id = $5 OR user_id IS NULL) RETURNING *",
          [safeName, cleanedPhone, safeCity, id, effectiveUserId]
        )
      : await db.query(
          "UPDATE contacts SET name = $1, phone_number = $2, city = $3 WHERE id = $4 RETURNING *",
          [safeName, cleanedPhone, safeCity, id]
        );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Contact not found" });
    }

    res.json({ message: "Contact updated successfully", contact: result.rows[0] });
  } catch (err) {
    console.error("❌ Update contact error:", err);
    res.status(500).json({ error: "Failed to update contact." });
  }
});

/**
 * DELETE /api/contacts/:id
 * Delete contact and associations safely
 */
router.delete("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidUuid(id)) {
      return res.status(400).json({ error: "Invalid contact ID format." });
    }

    const scopeUserId = getScopeUserId(req);
    const contact = await loadContact(db, id, scopeUserId);
    if (!contact) {
      return res.status(404).json({ error: "Contact not found or access denied" });
    }

    const client = await db.getClient();
    try {
      await client.query("BEGIN");
      // The same number can be used by several clients. Remove only this client's
      // side of it, and drop the shared record once nobody else needs it.
      const shared = scopeUserId
        ? await client.query(
            `SELECT 1 WHERE ($3::uuid IS NOT NULL AND $3::uuid <> $2::uuid)
               OR EXISTS (SELECT 1 FROM contact_list_members m JOIN contact_lists l ON l.id = m.list_id
                          WHERE m.contact_id = $1 AND l.user_id IS DISTINCT FROM $2::uuid)
               OR EXISTS (SELECT 1 FROM messages m LEFT JOIN campaigns c ON c.id = m.campaign_id
                          WHERE m.contact_id = $1 AND COALESCE(m.user_id, c.user_id, $2::uuid) <> $2::uuid)`,
            [id, scopeUserId, contact.user_id]
          )
        : { rows: [] };

      if (shared.rows.length > 0) {
        await client.query(
          `DELETE FROM contact_list_members WHERE contact_id = $1
             AND list_id IN (SELECT id FROM contact_lists WHERE user_id = $2)`,
          [id, scopeUserId]
        );
        await client.query(
          `DELETE FROM messages m WHERE m.contact_id = $1 AND COALESCE(
             m.user_id, (SELECT c.user_id FROM campaigns c WHERE c.id = m.campaign_id)) = $2`,
          [id, scopeUserId]
        );
        await client.query("UPDATE contacts SET user_id = NULL WHERE id = $1 AND user_id = $2", [id, scopeUserId]);
      } else {
        await client.query("DELETE FROM contacts WHERE id = $1", [id]);
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    res.json({ message: "Contact deleted successfully" });
  } catch (err) {
    console.error("❌ Contact deletion error:", err);
    res.status(500).json({ error: "Failed to delete contact." });
  }
});

/**
 * PUT /api/contacts/:id/assign
 * Assign an unassigned contact to a client user (Master Admin only)
 */
router.put("/:id/assign", authenticate, requireMasterAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { user_id } = req.body;

    if (!isValidUuid(id)) {
      return res.status(400).json({ error: "Invalid contact ID format." });
    }

    if (user_id && !isValidUuid(user_id)) {
      return res.status(400).json({ error: "Invalid user ID format." });
    }

    const result = await db.query(
      `UPDATE contacts 
       SET user_id = $1 
       WHERE id = $2 
       RETURNING id, phone_number, name, user_id`,
      [user_id || null, id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Contact not found" });
    }

    let assignedName = null;
    if (user_id) {
      const uRes = await db.query("SELECT username FROM public.users WHERE id = $1", [user_id]);
      assignedName = uRes.rows[0]?.username || null;
    }

    res.json({
      success: true,
      message: assignedName ? `Contact assigned to ${assignedName}` : "Contact unassigned",
      contact: { ...result.rows[0], client_owner_name: assignedName },
    });
  } catch (err) {
    console.error("❌ Assign contact error:", err);
    res.status(500).json({ error: "Failed to assign contact." });
  }
});

module.exports = router;
