/**
 * Test environment: a throwaway local database and a fake Meta API.
 * Refuses to run against anything that is not on this machine.
 */
const url = process.env.TEST_DATABASE_URL;
if (!url || !["localhost", "127.0.0.1"].includes(new URL(url).hostname)) {
  console.error("Set TEST_DATABASE_URL to an empty database on localhost.");
  process.exit(1);
}
Object.assign(process.env, {
  DATABASE_URL: url, DATABASE_SSL: "false", NODE_ENV: "test", USE_REDIS: "false", JWT_SECRET: "test-secret",
  META_ACCESS_TOKEN: "company-token", WHATSAPP_PHONE_NUMBER_ID: "company-phone", WHATSAPP_BUSINESS_ACCOUNT_ID: "company-waba",
  SUPABASE_URL: "", SUPABASE_KEY: "", BASE_URL: "http://localhost:5999", PUBLIC_URL: "", META_APP_SECRET: "",
  WEBHOOK_VERIFY_TOKEN: "verify", FRONTEND_URL: "", REDIS_URL: "", CLOUDINARY_URL: "",
});

const net = require("net");
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = opts && typeof opts === "object" ? opts.host || "localhost" : typeof args[1] === "string" ? args[1] : "localhost";
  if (!(opts && opts.path) && !["localhost", "127.0.0.1", "::1"].includes(host)) throw new Error(`Blocked connection to ${host}`);
  return realConnect.apply(this, args);
};

const meta = { sent: [], failFor: new Map(), breakFor: new Set(), delay: 0, seq: 0, templates: [] };
const axios = require("axios");
axios.defaults.adapter = async (config) => {
  const ok = (data) => ({ data, status: 200, statusText: "OK", headers: {}, config });
  if (config.url.includes("/message_templates")) return ok({ data: meta.templates });
  if (config.method === "post" && /\/messages$/.test(config.url)) {
    if (meta.delay) await new Promise((r) => setTimeout(r, meta.delay));
    const body = JSON.parse(config.data);
    // The connection drops after the request left: nobody knows whether it arrived
    if (meta.breakFor.has(body.to)) {
      meta.sent.push({ to: body.to, id: null, body });
      throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    }
    const error = meta.failFor.get(body.to);
    if (error) throw Object.assign(new Error(error.message), { response: { status: 400, data: { error } } });
    const id = `wamid.${++meta.seq}`;
    meta.sent.push({ to: body.to, id, phoneId: config.url.split("/").at(-2), token: config.headers.Authorization, body });
    return ok({ messages: [{ id }] });
  }
  if (/\/media$/.test(config.url)) return ok({ id: "media-1" });
  return ok({ id: "x", display_phone_number: "+91 90000 00000", verified_name: "Test", quality_rating: "GREEN", status: "CONNECTED" });
};
module.exports = { meta };
