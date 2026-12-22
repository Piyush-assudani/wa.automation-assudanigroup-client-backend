-- Schema as it exists in production before the startup migration, for tests only.
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE TYPE message_direction AS ENUM ('inbound', 'outbound');
CREATE TYPE message_status AS ENUM ('sent', 'delivered', 'read', 'failed');
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), username varchar(255) NOT NULL UNIQUE, password varchar(255) NOT NULL,
  role varchar(50) DEFAULT 'admin', created_at timestamptz DEFAULT now(), whatsapp_mode varchar DEFAULT 'company',
  meta_phone_number_id varchar, meta_waba_id varchar, meta_access_token text, meta_verified_name varchar,
  meta_display_phone_number varchar, status varchar DEFAULT 'active', created_by varchar,
  parent_client_id uuid REFERENCES users(id) ON DELETE SET NULL, raw_password varchar,
  wallet_balance numeric NOT NULL DEFAULT 0, currency varchar NOT NULL DEFAULT 'INR', per_msg_rate numeric NOT NULL DEFAULT 0.85);
CREATE TABLE contacts (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), phone_number varchar(20) NOT NULL UNIQUE, name varchar(255), city varchar(255),
  created_at timestamptz DEFAULT now(), user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  is_opted_out bool DEFAULT false, opted_out_at timestamptz);
CREATE TABLE contact_lists (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), name varchar(255) NOT NULL, file_url varchar(255),
  created_at timestamptz DEFAULT now(), user_id uuid REFERENCES users(id) ON DELETE SET NULL);
CREATE TABLE contact_list_members (
  list_id uuid NOT NULL REFERENCES contact_lists(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE, PRIMARY KEY (list_id, contact_id));
CREATE TABLE campaigns (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), name varchar(255) NOT NULL, template_name varchar(255) NOT NULL,
  contact_list_id uuid REFERENCES contact_lists(id) ON DELETE SET NULL, media_id varchar, media_type varchar, media_url text,
  total_sent int DEFAULT 0, created_at timestamptz DEFAULT now(), user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  scheduled_at timestamptz, status varchar DEFAULT 'completed', language_code varchar DEFAULT 'hi');
CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), campaign_id uuid REFERENCES campaigns(id) ON DELETE SET NULL,
  contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE, direction message_direction NOT NULL,
  message_body text, media_url text, meta_message_id varchar, status message_status DEFAULT 'sent',
  error_message text, timestamp timestamptz DEFAULT now());
CREATE TABLE media_assets (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), original_name varchar(255) NOT NULL, media_url varchar(255) NOT NULL,
  meta_media_id varchar, resource_type varchar DEFAULT 'image', created_at timestamptz DEFAULT now(),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL);
CREATE TABLE webhook_logs (id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), payload jsonb, created_at timestamptz DEFAULT now());
CREATE TABLE wallet_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type varchar NOT NULL, amount numeric NOT NULL, balance_after numeric NOT NULL, description text, message_id uuid,
  campaign_id uuid, recipient_phone varchar, recipient_name varchar, category varchar DEFAULT 'marketing',
  status varchar DEFAULT 'completed', created_at timestamptz DEFAULT now());
CREATE TABLE client_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  template_name varchar NOT NULL, meta_template_id varchar, language varchar DEFAULT 'en_US', category varchar DEFAULT 'MARKETING',
  created_at timestamptz DEFAULT now(), phone_number_id varchar, display_phone_number varchar, channel_name varchar, waba_id varchar,
  UNIQUE (user_id, template_name));
