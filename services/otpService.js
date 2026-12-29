/**
 * OTP generation, HMAC hashing, expiry, and verification helpers.
 * Plain OTP codes are never stored in the database or chat logs.
 */
const crypto = require("crypto");
const { JWT_SECRET } = require("../middleware/authMiddleware");

const DEFAULT_OTP_TEMPLATE = process.env.DEFAULT_OTP_TEMPLATE || "assudani_otp_verify";
const DEFAULT_OTP_LANGUAGE = process.env.DEFAULT_OTP_LANGUAGE || "en_US";
const RESEND_COOLDOWN_SECONDS = 30;

const generateOtp = (length = 6) => {
  const digits = Math.min(Math.max(parseInt(length, 10) || 6, 4), 8);
  let code = "";
  for (let i = 0; i < digits; i += 1) {
    code += String(crypto.randomInt(0, 10));
  }
  return code;
};

const hashOtp = (otpId, code) =>
  crypto
    .createHmac("sha256", JWT_SECRET)
    .update(`${otpId}:${String(code || "").trim()}`)
    .digest("hex");

const safeEqualHex = (hexA, hexB) => {
  if (typeof hexA !== "string" || typeof hexB !== "string") return false;
  if (hexA.length !== hexB.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(hexA, "hex"), Buffer.from(hexB, "hex"));
  } catch {
    return false;
  }
};

const normalizePurpose = (value) => {
  const clean = typeof value === "string" ? value.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 60) : "";
  return clean || "login";
};

const buildOtpTemplateComponents = (code, { hasOtpButton = false, otpButtonIndex = 0 } = {}) => {
  const components = [
    {
      type: "body",
      parameters: [{ type: "text", text: code }],
    },
  ];
  if (hasOtpButton) {
    components.push({
      type: "button",
      sub_type: "url",
      index: String(otpButtonIndex),
      parameters: [{ type: "text", text: code }],
    });
  }
  return components;
};

const buildOtpFallbackText = (code, { brand = "Assudani Connect", expiryMinutes = 5 } = {}) => {
  const safeBrand = typeof brand === "string" && brand.trim() ? brand.trim().slice(0, 60) : "Assudani Connect";
  return `Your verification code for ${safeBrand} is *${code}*.\n\nThis code expires in ${expiryMinutes} minute${expiryMinutes === 1 ? "" : "s"}. For your security, do not share this code with anyone.`;
};

module.exports = {
  DEFAULT_OTP_TEMPLATE,
  DEFAULT_OTP_LANGUAGE,
  RESEND_COOLDOWN_SECONDS,
  generateOtp,
  hashOtp,
  safeEqualHex,
  normalizePurpose,
  buildOtpTemplateComponents,
  buildOtpFallbackText,
};
