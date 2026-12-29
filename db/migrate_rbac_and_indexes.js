const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });
const db = require("./index");

/**
 * Runs idempotent RBAC tables, idempotency_keys, system_error_logs,
 * and high-concurrency database indexes migration.
 */
async function runRbacAndIndexMigration() {
  console.log("🔄 Running RBAC, Idempotency, Error Tracking & Indexing Migration...");

  const sql = `
    -- ============================================
    -- 1. RBAC System: Roles, Permissions, Role_Permissions
    -- ============================================
    CREATE TABLE IF NOT EXISTS public.roles (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      name VARCHAR(50) UNIQUE NOT NULL,
      display_name VARCHAR(100) NOT NULL,
      description TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS public.permissions (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      name VARCHAR(100) UNIQUE NOT NULL,
      description TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS public.role_permissions (
      role_id UUID NOT NULL REFERENCES public.roles(id) ON DELETE CASCADE,
      permission_id UUID NOT NULL REFERENCES public.permissions(id) ON DELETE CASCADE,
      PRIMARY KEY (role_id, permission_id)
    );

    ALTER TABLE public.users
      ADD COLUMN IF NOT EXISTS role_id UUID REFERENCES public.roles(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS show_billing BOOLEAN DEFAULT true;

    -- Seed Core Roles (Owner/Master Admin, Manager/Client, Clerk/Staff, Teacher/Viewer)
    INSERT INTO public.roles (name, display_name, description) VALUES
      ('master_admin', 'Owner / Master Admin', 'Full platform ownership, global billing, user management, and backups'),
      ('owner', 'Owner', 'Workspace owner with full administrative permissions'),
      ('manager', 'Manager', 'Client manager with campaign, template, contact, and billing view permissions'),
      ('client', 'Client Workspace', 'Standard SaaS client account'),
      ('admin', 'Admin', 'Workspace administrator'),
      ('clerk', 'Clerk / Staff', 'Operational staff with chat, contacts, and campaign execution'),
      ('staff', 'Staff', 'Team member operating under parent client workspace'),
      ('teacher', 'Instructor / Viewer', 'Read-only analytics and messaging access')
    ON CONFLICT (name) DO NOTHING;

    -- Seed Core Permissions
    INSERT INTO public.permissions (name, description) VALUES
      ('view_dashboard', 'View analytics dashboard and delivery funnel'),
      ('manage_contacts', 'Create, upload, edit, and delete contacts and contact lists'),
      ('manage_campaigns', 'View and manage broadcast campaigns'),
      ('launch_campaign', 'Launch or schedule WhatsApp broadcast campaigns'),
      ('create_order', 'Create billing/campaign dispatch orders'),
      ('manage_templates', 'Create and sync Meta WhatsApp templates'),
      ('manage_media', 'Upload and delete media assets'),
      ('view_billing', 'View wallet balance and transaction ledger'),
      ('manage_billing', 'Add or deduct client wallet funds'),
      ('manage_users', 'Create and update user/team accounts'),
      ('delete_user', 'Delete user accounts'),
      ('manage_settings', 'Update Meta API credentials and profile settings'),
      ('manage_backups', 'Export and inspect database backups and error logs')
    ON CONFLICT (name) DO NOTHING;

    -- Map Role -> Permissions cleanly
    -- Master Admin & Owner get ALL permissions
    INSERT INTO public.role_permissions (role_id, permission_id)
    SELECT r.id, p.id FROM public.roles r CROSS JOIN public.permissions p
    WHERE r.name IN ('master_admin', 'owner')
    ON CONFLICT DO NOTHING;

    -- Manager / Client / Admin get workspace operational + view_billing permissions (no delete_user / manage_billing)
    INSERT INTO public.role_permissions (role_id, permission_id)
    SELECT r.id, p.id FROM public.roles r CROSS JOIN public.permissions p
    WHERE r.name IN ('manager', 'client', 'admin')
      AND p.name IN (
        'view_dashboard', 'manage_contacts', 'manage_campaigns', 'launch_campaign',
        'create_order', 'manage_templates', 'manage_media', 'view_billing', 'manage_settings'
      )
    ON CONFLICT DO NOTHING;

    -- Clerk / Staff get operational messaging & contacts permissions
    INSERT INTO public.role_permissions (role_id, permission_id)
    SELECT r.id, p.id FROM public.roles r CROSS JOIN public.permissions p
    WHERE r.name IN ('clerk', 'staff')
      AND p.name IN ('view_dashboard', 'manage_contacts', 'manage_campaigns', 'manage_media', 'create_order')
    ON CONFLICT DO NOTHING;

    -- Teacher gets read/messaging view permissions
    INSERT INTO public.role_permissions (role_id, permission_id)
    SELECT r.id, p.id FROM public.roles r CROSS JOIN public.permissions p
    WHERE r.name = 'teacher'
      AND p.name IN ('view_dashboard', 'manage_campaigns')
    ON CONFLICT DO NOTHING;

    -- Backfill users.role_id for existing users
    UPDATE public.users u
    SET role_id = r.id
    FROM public.roles r
    WHERE u.role_id IS NULL AND LOWER(u.role) = r.name;

    -- ============================================
    -- 2. Idempotency Keys & System Error Tracking
    -- ============================================
    CREATE TABLE IF NOT EXISTS public.idempotency_keys (
      key VARCHAR(255) PRIMARY KEY,
      user_id UUID,
      route VARCHAR(255) NOT NULL,
      response_status INTEGER NOT NULL,
      response_body JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_idempotency_created_at ON public.idempotency_keys(created_at);

    CREATE TABLE IF NOT EXISTS public.system_error_logs (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      method VARCHAR(16),
      path TEXT,
      status_code INTEGER,
      error_message TEXT,
      user_id UUID,
      ip_address VARCHAR(128),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_system_error_logs_created ON public.system_error_logs(created_at DESC);

    -- ============================================
    -- 3. High-Concurrency Performance Indexes
    -- ============================================
    CREATE INDEX IF NOT EXISTS idx_users_role_id ON public.users(role_id);
    CREATE INDEX IF NOT EXISTS idx_users_parent_client ON public.users(parent_client_id);
    CREATE INDEX IF NOT EXISTS idx_contacts_user_id ON public.contacts(user_id);
    CREATE INDEX IF NOT EXISTS idx_contacts_user_created ON public.contacts(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_contact_lists_user_id ON public.contact_lists(user_id);
    CREATE INDEX IF NOT EXISTS idx_campaigns_user_created ON public.campaigns(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_campaigns_status_sched ON public.campaigns(status, scheduled_at);
    CREATE INDEX IF NOT EXISTS idx_messages_contact_ts_desc ON public.messages(contact_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_campaign_status ON public.messages(campaign_id, status);
    CREATE INDEX IF NOT EXISTS idx_wallet_tx_user_created ON public.wallet_transactions(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_wallet_tx_user_type_status ON public.wallet_transactions(user_id, type, status);
    CREATE INDEX IF NOT EXISTS idx_client_templates_user_name ON public.client_templates(user_id, LOWER(template_name));

    -- ============================================
    -- 4. Multi-Sender WhatsApp Channels & Message Provenance
    -- ============================================
    CREATE TABLE IF NOT EXISTS public.user_whatsapp_channels (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
      channel_name VARCHAR(255) NOT NULL,
      phone_number_id VARCHAR(255) NOT NULL,
      waba_id VARCHAR(255),
      access_token TEXT NOT NULL,
      display_phone_number VARCHAR(100),
      verified_name VARCHAR(255),
      status VARCHAR(50) DEFAULT 'active',
      is_default BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (user_id, phone_number_id)
    );

    CREATE INDEX IF NOT EXISTS idx_user_whatsapp_channels_user ON public.user_whatsapp_channels(user_id);

    ALTER TABLE public.campaigns
      ADD COLUMN IF NOT EXISTS sender_channel_id UUID REFERENCES public.user_whatsapp_channels(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS sender_phone_number_id VARCHAR(255),
      ADD COLUMN IF NOT EXISTS sender_phone_number VARCHAR(100),
      ADD COLUMN IF NOT EXISTS sender_name VARCHAR(255);

    ALTER TABLE public.messages
      ADD COLUMN IF NOT EXISTS sender_phone_number_id VARCHAR(255),
      ADD COLUMN IF NOT EXISTS sender_phone_number VARCHAR(100);

    CREATE INDEX IF NOT EXISTS idx_messages_sender_phone_id ON public.messages(sender_phone_number_id);
    CREATE INDEX IF NOT EXISTS idx_campaigns_sender_channel ON public.campaigns(sender_channel_id);

    -- ============================================
    -- 5. Message ownership & full campaign settings
    --    (additive only: existing rows are never rewritten or removed)
    -- ============================================
    ALTER TABLE public.messages
      ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES public.users(id) ON DELETE SET NULL;

    ALTER TABLE public.campaigns
      ADD COLUMN IF NOT EXISTS language_code VARCHAR(20),
      ADD COLUMN IF NOT EXISTS contact_list_ids UUID[],
      ADD COLUMN IF NOT EXISTS batch_size INTEGER,
      ADD COLUMN IF NOT EXISTS skip_already_sent BOOLEAN DEFAULT false,
      ADD COLUMN IF NOT EXISTS max_consecutive_failures INTEGER DEFAULT 3,
      ADD COLUMN IF NOT EXISTS template_category VARCHAR(50);

    CREATE INDEX IF NOT EXISTS idx_messages_user_contact ON public.messages(user_id, contact_id);
    CREATE INDEX IF NOT EXISTS idx_wallet_tx_message ON public.wallet_transactions(message_id);

    -- ============================================
    -- 6. Chat: quoted replies, pinned chats, saved replies
    -- ============================================
    ALTER TABLE public.messages
      ADD COLUMN IF NOT EXISTS reply_to_meta_id VARCHAR(255),
      ADD COLUMN IF NOT EXISTS template_params JSONB;

    CREATE TABLE IF NOT EXISTS public.chat_pins (
      user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
      contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (user_id, contact_id)
    );

    CREATE TABLE IF NOT EXISTS public.quick_replies (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
      title VARCHAR(60) NOT NULL,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_quick_replies_user ON public.quick_replies(user_id);
    CREATE INDEX IF NOT EXISTS idx_messages_meta_id ON public.messages(meta_message_id);

    -- ============================================
    -- 7. One message per person per campaign
    -- ============================================
    CREATE TABLE IF NOT EXISTS public.campaign_claims (
      campaign_id UUID NOT NULL REFERENCES public.campaigns(id) ON DELETE CASCADE,
      contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
      state VARCHAR(10) NOT NULL DEFAULT 'sending',
      tries INTEGER NOT NULL DEFAULT 1,
      claimed_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (campaign_id, contact_id)
    );
    CREATE INDEX IF NOT EXISTS idx_messages_campaign_contact ON public.messages(campaign_id, contact_id);

    -- ============================================
    -- 8. Numbers linked through WhatsApp Web, and API keys
    -- ============================================
    ALTER TABLE public.users ADD COLUMN IF NOT EXISTS allow_web_whatsapp BOOLEAN DEFAULT false;
    ALTER TABLE public.user_whatsapp_channels
      ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'meta',
      ADD COLUMN IF NOT EXISTS daily_limit INTEGER;
    ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS message_text TEXT;

    CREATE TABLE IF NOT EXISTS public.whatsapp_web_sessions (
      channel_id UUID PRIMARY KEY REFERENCES public.user_whatsapp_channels(id) ON DELETE CASCADE,
      status VARCHAR(20) NOT NULL DEFAULT 'connecting',
      last_error TEXT,
      connected_at TIMESTAMPTZ,
      lease_owner UUID,
      lease_until TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS public.whatsapp_web_auth (
      channel_id UUID NOT NULL REFERENCES public.user_whatsapp_channels(id) ON DELETE CASCADE,
      key VARCHAR(255) NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (channel_id, key)
    );

    CREATE TABLE IF NOT EXISTS public.api_keys (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      name VARCHAR(80) NOT NULL,
      user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
      sender_kind VARCHAR(10) NOT NULL,
      channel_id UUID REFERENCES public.user_whatsapp_channels(id) ON DELETE SET NULL,
      key_hash CHAR(64) NOT NULL UNIQUE,
      key_hint VARCHAR(20) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      last_used_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    );
    ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS api_key_id UUID;
    CREATE INDEX IF NOT EXISTS idx_messages_api_key ON public.messages(api_key_id) WHERE api_key_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_messages_sender_ts ON public.messages(sender_phone_number_id, timestamp DESC);

    -- ============================================
    -- 9. OTP Verification Codes (hashed, expiring, attempt-limited)
    -- ============================================
    CREATE TABLE IF NOT EXISTS public.otp_verifications (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      api_key_id UUID REFERENCES public.api_keys(id) ON DELETE SET NULL,
      user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
      phone_number VARCHAR(20) NOT NULL,
      purpose VARCHAR(60) NOT NULL DEFAULT 'login',
      code_hash CHAR(64) NOT NULL,
      code_length SMALLINT NOT NULL DEFAULT 6,
      expires_at TIMESTAMPTZ NOT NULL,
      attempts SMALLINT NOT NULL DEFAULT 0,
      max_attempts SMALLINT NOT NULL DEFAULT 5,
      verified_at TIMESTAMPTZ,
      invalidated_at TIMESTAMPTZ,
      message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_otp_lookup ON public.otp_verifications(user_id, phone_number, purpose, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_otp_expires ON public.otp_verifications(expires_at);
  `;

  await db.query(sql);
  console.log("✅ RBAC tables, Idempotency, Error Tracking & Performance Indexes applied!");
}

if (require.main === module) {
  runRbacAndIndexMigration()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("❌ Migration failed:", err.message);
      process.exit(1);
    });
}

module.exports = { runRbacAndIndexMigration };

