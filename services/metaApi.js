const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });
const axios = require("axios");
const fs = require("fs");
const FormData = require("form-data");
const { withRetry, CircuitBreaker, neverArrived } = require("./resilience");

const metaBreaker = new CircuitBreaker({ failureThreshold: 8, cooldownMs: 30000 });

const isWeb = (config) => config?.kind === "web";
const web = () => require("./webWhatsApp");

/** No answer from Meta: the message may or may not have gone out. */
const isUncertain = (err) => !err.response && !neverArrived(err);

/**
 * Returns dynamic Meta configuration from environment variables or custom user config
 */
const getMetaConfig = (customConfig = null) => {
  // A linked WhatsApp Web number must never fall back to the company's Meta token
  if (isWeb(customConfig)) throw new Error("This action needs an official Meta number, not a linked WhatsApp Web number.");
  const version = customConfig?.version || process.env.META_API_VERSION || "v17.0";
  const apiBase = `https://graph.facebook.com/${version}`;
  const phoneId = customConfig?.phoneId || customConfig?.meta_phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID;
  const token = customConfig?.token || customConfig?.meta_access_token || process.env.META_ACCESS_TOKEN;
  const wabaId = customConfig?.wabaId || customConfig?.meta_waba_id || process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  return { apiBase, phoneId, token, wabaId };
};

const sendTemplateMessage = async (to, templateName, languageCode = "en_US", components = [], customConfig = null, { ref } = {}) => {
  if (isWeb(customConfig)) {
    return { success: false, error: "Templates can only be sent from an official Meta number." };
  }
  const { apiBase, phoneId, token } = getMetaConfig(customConfig);

  if (!token || !phoneId) {
    return {
      success: false,
      error: "Meta WhatsApp Cloud API credentials (PHONE_NUMBER_ID / ACCESS_TOKEN) not configured in backend .env.",
    };
  }

  try {
    const sanitizedTo = to ? String(to).replace(/\D/g, "") : "";
    if (!sanitizedTo || sanitizedTo.length < 10) {
      return { success: false, error: `Invalid recipient phone number: "${to}"` };
    }

    const payload = {
      messaging_product: "whatsapp",
      to: sanitizedTo,
      type: "template",
      template: {
        name: templateName,
        language: { code: languageCode },
      },
      // Meta repeats this in its delivery reports, so even a lost reply can be matched
      ...(ref ? { biz_opaque_callback_data: ref } : {}),
    };

    if (components && components.length > 0) {
      payload.template.components = components;
    }

    if (!metaBreaker.canExecute()) {
      return {
        success: false,
        error: "Meta Cloud API circuit breaker is temporarily open due to upstream instability. Retrying shortly.",
      };
    }

    const response = await withRetry(
      () =>
        axios.post(`${apiBase}/${phoneId}/messages`, payload, {
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          timeout: 15000,
        }),
      { retries: 2, baseDelayMs: 500, shouldRetry: neverArrived }
    );

    metaBreaker.recordSuccess();

    return {
      success: true,
      messageId: response.data.messages?.[0]?.id || null,
      data: response.data,
    };
  } catch (err) {
    metaBreaker.recordFailure(err);
    console.error(`❌ Meta API sendTemplate error for ${to}:`, err.response?.data || err.message);
    const metaErr = err.response?.data?.error;
    let detailedError = metaErr?.error_data?.details
      ? `${metaErr.message} (${metaErr.error_data.details})`
      : metaErr?.user_msg || metaErr?.message || err.message;

    if (metaErr?.code === 10 && metaErr?.message?.includes("Paid Message Account")) {
      detailedError = `Meta Account Error: Your custom Meta credentials (test number / token) cannot access Paid Message Account. Please switch to Company Channel in Settings or add a payment method in Meta Business Suite.`;
    }

    if (isUncertain(err)) detailedError = `Not confirmed by WhatsApp: ${err.message}`;

    return {
      success: false,
      uncertain: isUncertain(err),
      error: detailedError,
      errorCode: metaErr?.code || null,
      errorSubcode: metaErr?.error_subcode || null,
    };
  }
};

/** Quotes an earlier message, the way a reply looks on the phone. */
const quote = (replyTo) => (replyTo ? { context: { message_id: replyTo } } : {});

const sendTextMessage = async (to, text, customConfig = null, { replyTo } = {}) => {
  if (isWeb(customConfig)) return web().sendText(customConfig, to, text, { replyTo });
  const { apiBase, phoneId, token } = getMetaConfig(customConfig);

  if (!token || !phoneId) {
    return {
      success: false,
      error: "Meta WhatsApp Cloud API credentials not configured in backend .env.",
    };
  }

  try {
    const sanitizedTo = to ? String(to).replace(/\D/g, "") : "";
    const payload = {
      messaging_product: "whatsapp",
      to: sanitizedTo,
      type: "text",
      text: { body: text },
      ...quote(replyTo),
    };

    if (!metaBreaker.canExecute()) {
      return {
        success: false,
        error: "Meta Cloud API circuit breaker is temporarily open due to upstream instability. Retrying shortly.",
      };
    }

    const response = await withRetry(
      () =>
        axios.post(`${apiBase}/${phoneId}/messages`, payload, {
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          timeout: 15000,
        }),
      { retries: 2, baseDelayMs: 500, shouldRetry: neverArrived }
    );

    metaBreaker.recordSuccess();

    return {
      success: true,
      messageId: response.data.messages?.[0]?.id || null,
      data: response.data,
    };
  } catch (err) {
    metaBreaker.recordFailure(err);
    console.error("❌ Meta API sendText error:", err.response?.data || err.message);
    return {
      success: false,
      uncertain: isUncertain(err),
      error: isUncertain(err) ? `Not confirmed by WhatsApp: ${err.message}` : err.response?.data?.error?.message || err.message,
    };
  }
};

const sendMediaMessage = async (to, mediaUrl, type = "image", customConfig = null, { replyTo, caption } = {}) => {
  if (isWeb(customConfig)) return web().sendMedia(customConfig, to, mediaUrl, type, { replyTo, caption });
  const { apiBase, phoneId, token } = getMetaConfig(customConfig);

  if (!token || !phoneId) {
    return {
      success: false,
      error: "Meta WhatsApp Cloud API credentials not configured in backend .env.",
    };
  }

  try {
    const sanitizedTo = to ? String(to).replace(/\D/g, "") : "";
    const payload = {
      messaging_product: "whatsapp",
      to: sanitizedTo,
      type,
      [type]: { link: mediaUrl, ...(caption && type !== "audio" ? { caption } : {}) },
      ...quote(replyTo),
    };

    const response = await axios.post(`${apiBase}/${phoneId}/messages`, payload, {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      timeout: 20000,
    });

    return {
      success: true,
      messageId: response.data.messages?.[0]?.id || null,
      data: response.data,
    };
  } catch (err) {
    console.error("❌ Meta API sendMedia error:", err.response?.data || err.message);
    return {
      success: false,
      uncertain: isUncertain(err),
      error: isUncertain(err) ? `Not confirmed by WhatsApp: ${err.message}` : err.response?.data?.error?.message || err.message,
    };
  }
};

const sendMediaById = async (to, mediaId, type = "image", customConfig = null, { replyTo, caption } = {}) => {
  const { apiBase, phoneId, token } = getMetaConfig(customConfig);

  if (!token || !phoneId) {
    return {
      success: false,
      error: "Meta WhatsApp Cloud API credentials not configured in backend .env.",
    };
  }

  try {
    const sanitizedTo = to ? String(to).replace(/\D/g, "") : "";
    const payload = {
      messaging_product: "whatsapp",
      to: sanitizedTo,
      type,
      [type]: { id: mediaId, ...(caption && type !== "audio" ? { caption } : {}) },
      ...quote(replyTo),
    };

    const response = await axios.post(`${apiBase}/${phoneId}/messages`, payload, {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      timeout: 20000,
    });

    return {
      success: true,
      messageId: response.data.messages?.[0]?.id || null,
      data: response.data,
    };
  } catch (err) {
    console.error("❌ Meta API sendMediaById error:", err.response?.data || err.message);
    return {
      success: false,
      uncertain: isUncertain(err),
      error: isUncertain(err) ? `Not confirmed by WhatsApp: ${err.message}` : err.response?.data?.error?.message || err.message,
    };
  }
};

const uploadMediaToMeta = async (filePath, mimeType, customConfig = null) => {
  if (isWeb(customConfig)) return null;
  const { apiBase, phoneId, token } = getMetaConfig(customConfig);

  if (!token || !phoneId) {
    console.warn("⚠️ Meta Cloud credentials not set; skipping uploadMediaToMeta");
    return null;
  }

  try {
    const formData = new FormData();
    formData.append("file", fs.createReadStream(filePath));
    formData.append("type", mimeType);
    formData.append("messaging_product", "whatsapp");

    const response = await axios.post(`${apiBase}/${phoneId}/media`, formData, {
      headers: {
        Authorization: `Bearer ${token}`,
        ...formData.getHeaders(),
      },
      timeout: 30000,
    });

    return response.data.id;
  } catch (err) {
    console.error("❌ Meta API media upload error:", err.response?.data || err.message);
    return null;
  }
};

const downloadMediaFromMeta = async (mediaId, customConfig = null) => {
  const { apiBase, token } = getMetaConfig(customConfig);

  if (!token) return null;

  try {
    const urlResponse = await axios.get(`${apiBase}/${mediaId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      timeout: 15000,
    });

    const mediaUrl = urlResponse.data.url;
    const mimeType = urlResponse.data.mime_type;

    if (!mediaUrl) {
      throw new Error("No media URL returned by Meta");
    }

    const mediaResponse = await axios.get(mediaUrl, {
      responseType: "arraybuffer",
      headers: {
        Authorization: `Bearer ${token}`,
      },
      timeout: 30000,
    });

    return {
      buffer: Buffer.from(mediaResponse.data, "binary"),
      mimeType,
    };
  } catch (err) {
    console.error("❌ Meta API download media error:", err.response?.data || err.message);
    return null;
  }
};

const getTemplates = async (customConfig = null) => {
  const { apiBase, token, wabaId } = getMetaConfig(customConfig);

  if (!token || !wabaId) {
    return [];
  }

  try {
    // Meta returns at most 100 per page, so follow the cursor to get every template
    const templates = [];
    let after;
    for (let page = 0; page < 20; page++) {
      const response = await axios.get(`${apiBase}/${wabaId}/message_templates`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
        params: {
          limit: 100,
          fields: "name,status,category,language,components,id,last_updated_time",
          ...(after ? { after } : {}),
        },
        timeout: 15000,
      });
      templates.push(...(response.data.data || []));
      after = response.data.paging?.next ? response.data.paging.cursors?.after : null;
      if (!after) break;
    }
    return templates;
  } catch (err) {
    console.error("❌ Meta API getTemplates error:", err.response?.data || err.message);
    throw new Error(err.response?.data?.error?.message || err.message);
  }
};

let cachedAppId = null;

const getMetaAppId = async (customConfig = null) => {
  if (cachedAppId && !customConfig) return cachedAppId;
  const { apiBase, token } = getMetaConfig(customConfig);
  try {
    const res = await axios.get(`${apiBase}/app`, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 10000,
    });
    if (!customConfig) {
      cachedAppId = res.data?.id;
    }
    return res.data?.id;
  } catch (err) {
    console.error("❌ Failed to query Meta app ID:", err.response?.data || err.message);
    return null;
  }
};

// 1x1 transparent PNG buffer for fallback sample
const DEFAULT_SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);
// Minimal valid PDF for fallback sample
const DEFAULT_SAMPLE_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 3 3]>>endobj\nxref\n0 4\n0000000000 65535 f\n0000000009 00000 n\n0000000052 00000 n\n0000000101 00000 n\ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n147\n%%EOF\n"
);
// Minimal valid 0.5s MP4 video buffer for fallback video sample
const DEFAULT_SAMPLE_MP4 = Buffer.from(
  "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",
  "base64"
);

const createSampleMediaHandle = async (fileBuffer, mimeType, fileName, customConfig = null) => {
  const { apiBase, token } = getMetaConfig(customConfig);
  const appId = await getMetaAppId(customConfig);

  if (!appId || !token) {
    throw new Error("Unable to obtain Meta App ID or Access Token for sample media upload.");
  }

  // 1. Create upload session
  const sessionRes = await axios.post(`${apiBase}/${appId}/uploads`, null, {
    params: {
      file_length: fileBuffer.length,
      file_type: mimeType,
      file_name: fileName || "sample_file",
    },
    headers: {
      Authorization: `Bearer ${token}`,
    },
    timeout: 20000,
  });

  const uploadId = sessionRes.data?.id;
  if (!uploadId) {
    throw new Error("Meta Resumable Upload session failed to return upload ID.");
  }

  // 2. Upload binary stream
  const uploadRes = await axios.post(`${apiBase}/${uploadId}`, fileBuffer, {
    headers: {
      Authorization: `Bearer ${token}`,
      file_offset: 0,
      "Content-Type": "application/octet-stream",
    },
    timeout: 30000,
  });

  const handle = uploadRes.data?.h;
  if (!handle) {
    throw new Error("Meta Resumable Upload failed to return header_handle.");
  }

  return handle;
};

const createTemplate = async (
  name,
  language,
  category,
  text,
  headerType = "NONE",
  headerText = "",
  footerText = "",
  buttons = [],
  sampleFile = null,
  sampleUrl = null,
  customConfig = null
) => {
  const { apiBase, token, wabaId } = getMetaConfig(customConfig);

  if (!token || !wabaId) {
    throw new Error("Meta WABA_ID or META_ACCESS_TOKEN is missing in backend .env.");
  }

  try {
    const bodyComponent = {
      type: "BODY",
      text: text,
    };

    // Meta API requires sample body_text when variables like {{1}} are present
    const varMatches = text.match(/\{\{\d+\}\}/g);
    if (varMatches && varMatches.length > 0) {
      const distinctCount = new Set(varMatches).size;
      const sampleVals = [];
      for (let i = 1; i <= distinctCount; i++) {
        sampleVals.push(i === 1 ? "Customer" : `Sample ${i}`);
      }
      bodyComponent.example = {
        body_text: [sampleVals],
      };
    }

    const components = [bodyComponent];

    if (headerType && headerType !== "NONE") {
      if (headerType === "TEXT" && headerText) {
        components.unshift({
          type: "HEADER",
          format: "TEXT",
          text: headerText,
        });
      } else if (["IMAGE", "VIDEO", "DOCUMENT"].includes(headerType)) {
        let sampleBuffer = null;
        let sampleMime = headerType === "VIDEO" ? "video/mp4" : headerType === "DOCUMENT" ? "application/pdf" : "image/png";
        let sampleName = headerType === "VIDEO" ? "sample.mp4" : headerType === "DOCUMENT" ? "sample.pdf" : "sample.png";

        if (sampleFile && sampleFile.buffer) {
          sampleBuffer = sampleFile.buffer;
          sampleMime = sampleFile.mimetype || sampleMime;
          sampleName = sampleFile.originalname || sampleName;
        } else if (sampleFile && sampleFile.path) {
          sampleBuffer = await fs.promises.readFile(sampleFile.path);
          sampleMime = sampleFile.mimetype || sampleMime;
          sampleName = sampleFile.originalname || sampleName;
        } else if (sampleUrl && typeof sampleUrl === "string") {
          try {
            const publicBaseUrl = (process.env.BASE_URL || process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
            const normalizedUrl = publicBaseUrl ? sampleUrl.replace(/http:\/\/localhost:\d+/g, publicBaseUrl) : sampleUrl;
            const match = normalizedUrl.match(/\/uploads\/([^/]+)\/([^/?#]+)/);
            if (match) {
              const localPath = path.join(process.cwd(), "uploads", match[1], match[2]);
              if (fs.existsSync(localPath)) {
                sampleBuffer = await fs.promises.readFile(localPath);
                sampleName = match[2];
                const lower = match[2].toLowerCase();
                if (lower.endsWith(".mp4")) sampleMime = "video/mp4";
                else if (lower.endsWith(".mov")) sampleMime = "video/quicktime";
                else if (lower.endsWith(".3gp")) sampleMime = "video/3gpp";
                else if (lower.endsWith(".pdf")) sampleMime = "application/pdf";
                else if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) sampleMime = "image/jpeg";
                else if (lower.endsWith(".png")) sampleMime = "image/png";
                else sampleMime = headerType === "VIDEO" ? "video/mp4" : headerType === "DOCUMENT" ? "application/pdf" : "image/png";
              }
            }
            if (!sampleBuffer) {
              const urlRes = await axios.get(normalizedUrl, { responseType: "arraybuffer", timeout: 15000 });
              sampleBuffer = Buffer.from(urlRes.data);
              sampleMime = urlRes.headers["content-type"] || sampleMime;
              sampleName = "sample";
            }
          } catch (fetchErr) {
            console.warn("⚠️ Failed to fetch sampleUrl buffer, falling back to default sample:", fetchErr.message);
          }
        }

        if (!sampleBuffer) {
          if (headerType === "DOCUMENT") {
            sampleBuffer = DEFAULT_SAMPLE_PDF;
            sampleMime = "application/pdf";
            sampleName = "sample.pdf";
          } else if (headerType === "VIDEO") {
            sampleBuffer = DEFAULT_SAMPLE_MP4;
            sampleMime = "video/mp4";
            sampleName = "sample.mp4";
          } else {
            sampleBuffer = DEFAULT_SAMPLE_PNG;
            sampleMime = "image/png";
            sampleName = "sample.png";
          }
        }

        const realHandle = await createSampleMediaHandle(sampleBuffer, sampleMime, sampleName, customConfig);

        components.unshift({
          type: "HEADER",
          format: headerType,
          example: {
            header_handle: [realHandle],
          },
        });
      }
    }

    if (footerText) {
      components.push({
        type: "FOOTER",
        text: footerText,
      });
    }

    if (buttons && Array.isArray(buttons) && buttons.length > 0) {
      const buttonComponent = {
        type: "BUTTONS",
        buttons: buttons
          .map((btn) => {
            if (btn.type === "QUICK_REPLY") {
              return { type: "QUICK_REPLY", text: btn.text };
            } else if (btn.type === "URL") {
              return { type: "URL", text: btn.text, url: btn.url };
            } else if (btn.type === "PHONE_NUMBER") {
              return { type: "PHONE_NUMBER", text: btn.text, phone_number: btn.phone_number };
            }
            return null;
          })
          .filter(Boolean),
      };
      if (buttonComponent.buttons.length > 0) {
        components.push(buttonComponent);
      }
    }

    const payload = {
      name: name.toLowerCase().replace(/[^a-z0-9_]/g, "_"),
      language,
      category,
      components,
    };

    const response = await axios.post(`${apiBase}/${wabaId}/message_templates`, payload, {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      timeout: 20000,
    });

    return response.data;
  } catch (err) {
    console.error("❌ Meta API createTemplate error:", err.response?.data || err.message);
    const metaErr = err.response?.data?.error;
    let errorDetail = metaErr?.error_user_msg || metaErr?.error_user_title || metaErr?.user_msg || metaErr?.message || err.message;
    if (metaErr?.code === 131009 || metaErr?.error_subcode === 2494102 || metaErr?.error_subcode === 2388273) {
      errorDetail = "Meta requires an active sample media upload to create templates with Image/Video/Document headers. Please create media header templates directly in Meta WhatsApp Business Manager (business.facebook.com), or select 'None (Text Only)' here.";
    }
    throw new Error(errorDetail);
  }
};

const getAccountHealth = async (customPhoneId = null, customToken = null) => {
  let { apiBase, phoneId, token } = getMetaConfig();
  if (customPhoneId && customToken) {
    phoneId = customPhoneId;
    token = customToken;
  } else if (typeof customPhoneId === "object" && customPhoneId !== null) {
    phoneId = customPhoneId.phoneId || customPhoneId.meta_phone_number_id || phoneId;
    token = customPhoneId.token || customPhoneId.meta_access_token || token;
  }

  if (!token || !phoneId) {
    return {
      success: false,
      error: "Meta API credentials not provided or configured.",
    };
  }

  try {
    const response = await axios.get(
      `${apiBase}/${phoneId}?fields=display_phone_number,name_status,quality_rating,messaging_limit_tier,status,verified_name`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
        },
        timeout: 10000,
      }
    );
    return { success: true, data: response.data };
  } catch (err) {
    console.error("❌ Meta API getAccountHealth error:", err.response?.data || err.message);
    return { success: false, error: err.response?.data?.error?.message || err.message };
  }
};

const deleteTemplate = async (name, hsmId = null, customConfig = null) => {
  const { apiBase, token, wabaId } = getMetaConfig(customConfig);

  if (!token || !wabaId) {
    throw new Error("Meta WABA_ID or Access Token is missing in backend .env.");
  }

  try {
    const params = { name };
    if (hsmId) {
      params.hsm_id = hsmId;
    }

    const response = await axios.delete(`${apiBase}/${wabaId}/message_templates`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      params,
      timeout: 15000,
    });

    return response.data || { success: true };
  } catch (err) {
    console.error("❌ Meta API deleteTemplate error:", err.response?.data || err.message);
    const metaErr = err.response?.data?.error;
    // If template is already not found on Meta, treat as success
    if (metaErr?.code === 100 && metaErr?.error_subcode === 2593002) {
      return { success: true, not_found: true };
    }
    const errorDetail = metaErr?.error_user_msg || metaErr?.message || err.message;
    throw new Error(errorDetail);
  }
};

module.exports = {
  sendTemplateMessage,
  sendTextMessage,
  uploadMediaToMeta,
  downloadMediaFromMeta,
  getTemplates,
  createTemplate,
  deleteTemplate,
  sendMediaMessage,
  sendMediaById,
  getAccountHealth,
};
