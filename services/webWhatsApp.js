/**
 * Numbers linked like WhatsApp Web (QR or pairing code), one live connection per number.
 *
 * Kept apart from the official Meta numbers: these rows have kind = 'web', their id in
 * messages starts with "web:", and nothing here ever reads a Meta token.
 */
const crypto = require("crypto");
const QRCode = require("qrcode");
const db = require("../db");
const { emitToTenant } = require("./realtime");
const { saveIncoming, applyStatus } = require("./deliveryEvents");
const { uploadBufferToServer } = require("./localStorageService");
const { loadFile } = require("./safeDownload");

const SERVER_ID = crypto.randomUUID();
const LEASE_SECONDS = 60;
const HEARTBEAT_MS = 20 * 1000;
const MAX_INCOMING_FILE = 25 * 1024 * 1024;

const sessions = new Map(); // channel id -> live session
let io = null;
let heartbeat = null;
let socketFactory = null; // replaced in tests
let library = null;
let version = null;

const silent = { level: "silent", trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => silent };
const loadLibrary = async () => (library = library || (await import("baileys")));

// ---- saved login, encrypted: whoever holds it can use the WhatsApp account
let cachedKey = null;
const secretKey = () => {
  if (!cachedKey) {
    const { JWT_SECRET } = require("../middleware/authMiddleware");
    cachedKey = Buffer.from(crypto.hkdfSync("sha256", process.env.WA_SESSION_KEY || JWT_SECRET, "", "whatsapp-web-login", 32));
  }
  return cachedKey;
};
const encrypt = (text) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", secretKey(), iv);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
};
const decrypt = (value) => {
  const raw = Buffer.from(value, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", secretKey(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
};

const clearLogin = (channelId) => db.query("DELETE FROM public.whatsapp_web_auth WHERE channel_id = $1", [channelId]);

const loadLogin = async (channelId) => {
  const { BufferJSON, initAuthCreds, proto } = await loadLibrary();
  const read = async (keys) => {
    const result = await db.query("SELECT key, value FROM public.whatsapp_web_auth WHERE channel_id = $1 AND key = ANY($2)", [channelId, keys]);
    return new Map(result.rows.map((r) => [r.key, JSON.parse(decrypt(r.value), BufferJSON.reviver)]));
  };
  // Writes run one after another, so an older login state can never overwrite a newer one
  let queue = Promise.resolve();
  const write = (entries) => {
    const save = entries.filter(([, v]) => v).map(([k, v]) => [k, encrypt(JSON.stringify(v, BufferJSON.replacer))]);
    const drop = entries.filter(([, v]) => !v).map(([k]) => k);
    const run = async () => {
      if (save.length) {
        await db.query(
          `INSERT INTO public.whatsapp_web_auth (channel_id, key, value)
           SELECT $1, k, v FROM UNNEST($2::text[], $3::text[]) AS t(k, v)
           ON CONFLICT (channel_id, key) DO UPDATE SET value = EXCLUDED.value`,
          [channelId, save.map((e) => e[0]), save.map((e) => e[1])]
        );
      }
      if (drop.length) await db.query("DELETE FROM public.whatsapp_web_auth WHERE channel_id = $1 AND key = ANY($2)", [channelId, drop]);
    };
    const done = queue.then(run);
    queue = done.catch(() => {});
    return done;
  };

  let creds = null;
  try {
    creds = (await read(["creds"])).get("creds") || null;
  } catch (err) {
    console.error("Saved WhatsApp login could not be read, linking again is needed:", err.message);
  }
  // A half-finished link cannot be continued
  if (!creds?.account) {
    await clearLogin(channelId);
    creds = initAuthCreds();
  }
  return {
    creds,
    saveCreds: () => write([["creds", creds]]),
    flush: () => queue,
    keys: {
      get: async (type, ids) => {
        const found = await read(ids.map((id) => `${type}:${id}`));
        return Object.fromEntries(
          ids.map((id) => {
            const value = found.get(`${type}:${id}`) || null;
            return [id, value && type === "app-state-sync-key" ? proto.Message.AppStateSyncKeyData.fromObject(value) : value];
          })
        );
      },
      set: (data) =>
        write(Object.entries(data).flatMap(([type, items]) => Object.entries(items || {}).map(([id, v]) => [`${type}:${id}`, v]))),
    },
  };
};

// ---- one server at a time: two connections with one login knock each other out
const takeLease = async (channelId) => {
  const result = await db.query(
    `INSERT INTO public.whatsapp_web_sessions (channel_id, lease_owner, lease_until)
     VALUES ($1, $2, NOW() + $3 * INTERVAL '1 second')
     ON CONFLICT (channel_id) DO UPDATE SET lease_owner = $2, lease_until = NOW() + $3 * INTERVAL '1 second'
       WHERE whatsapp_web_sessions.lease_owner IS NULL OR whatsapp_web_sessions.lease_owner = $2
          OR whatsapp_web_sessions.lease_until < NOW()
     RETURNING channel_id`,
    [channelId, SERVER_ID, LEASE_SECONDS]
  );
  return result.rows.length > 0;
};
const dropLease = (channelId) =>
  db.query("UPDATE public.whatsapp_web_sessions SET lease_owner = NULL, lease_until = NULL WHERE channel_id = $1 AND lease_owner = $2", [channelId, SERVER_ID]);

const loadChannel = async (channelId) =>
  (await db.query("SELECT * FROM public.user_whatsapp_channels WHERE id = $1 AND kind = 'web'", [channelId])).rows[0] || null;

const setStatus = async (session, status, error = null) => {
  session.status = status;
  session.error = error;
  if (status !== "waiting") session.qr = session.code = null;
  await db.query(
    `UPDATE public.whatsapp_web_sessions SET status = $2::varchar, last_error = $3, updated_at = NOW(),
       connected_at = CASE WHEN $2::varchar = 'connected' THEN NOW() ELSE connected_at END
     WHERE channel_id = $1`,
    [session.channel.id, status, error]
  );
  emitToTenant(io, session.channel.user_id, "web_whatsapp_changed", { id: session.channel.id, status, user_id: session.channel.user_id });
};

const closeSocket = (session) => {
  clearTimeout(session.timer);
  session.live = false;
  try {
    session.sock?.end?.(undefined);
  } catch {
    // already closed
  }
  session.sock = null;
};

// ---- incoming
const digitsOf = (jid) => String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");

const phoneOf = async (session, key) => {
  const direct = [key.remoteJid, key.remoteJidAlt].find((j) => String(j || "").endsWith("@s.whatsapp.net"));
  if (direct) return digitsOf(direct);
  const mapped = await session.sock?.signalRepository?.lidMapping?.getPNForLID?.(key.remoteJid);
  return mapped ? digitsOf(mapped) : null;
};

const FILE_TYPES = {
  imageMessage: "[Image]", videoMessage: "[Video]", audioMessage: "[Audio]", documentMessage: "[Document]", stickerMessage: "[Sticker]",
};

const readContent = (content) => {
  const type = Object.keys(content).find((k) => k.endsWith("Message") || k === "conversation");
  const part = content[type];
  if (!part) return null;
  const replyTo = part.contextInfo?.stanzaId || null;
  if (type === "conversation") return { body: part };
  if (type === "extendedTextMessage") return { body: part.text, replyTo };
  if (FILE_TYPES[type]) return { body: part.caption || FILE_TYPES[type], replyTo, file: part };
  if (type === "buttonsResponseMessage") return { body: part.selectedDisplayText || part.selectedButtonId, replyTo };
  if (type === "templateButtonReplyMessage") return { body: part.selectedDisplayText || part.selectedId, replyTo };
  if (type === "listResponseMessage") return { body: part.title, replyTo };
  if (type === "reactionMessage") return part.text ? { body: part.text, replyTo: part.key?.id || null } : null;
  if (type === "locationMessage" || type === "liveLocationMessage") return { body: "[Location]", replyTo };
  if (type === "contactMessage") return { body: `[Contact: ${part.displayName || ""}]`, replyTo };
  return null; // system messages, keys, polls and the like
};

const onMessage = async (session, msg) => {
  const { key } = msg;
  if (!key?.id || !msg.message || session.ownIds.has(key.id)) return;
  const jid = String(key.remoteJid || "");
  if (!jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) return; // groups, channels and status posts
  if (session.busy.has(key.id)) return;
  session.busy.add(key.id);
  try {
    const { normalizeMessageContent, downloadMediaMessage } = await loadLibrary();
    const parsed = readContent(normalizeMessageContent(msg.message) || {});
    if (!parsed?.body) return;
    const { channel } = session;
    const seen = await db.query("SELECT 1 FROM messages WHERE meta_message_id = $1 AND sender_phone_number_id = $2 LIMIT 1", [key.id, channel.phone_number_id]);
    if (seen.rows.length) return;
    const from = await phoneOf(session, key);
    if (!from) return console.warn("A linked WhatsApp message has no phone number and was skipped.");
    if (from === digitsOf(session.sock?.user?.id)) return; // notes to self

    let mediaUrl = null;
    if (parsed.file && Number(parsed.file.fileLength || 0) <= MAX_INCOMING_FILE) {
      try {
        const buffer = await downloadMediaMessage(msg, "buffer", {}, { logger: silent, reuploadRequest: session.sock.updateMediaMessage });
        mediaUrl = await uploadBufferToServer(buffer, "inbound", parsed.file.mimetype || "auto");
      } catch (err) {
        console.error("Could not download a linked WhatsApp file:", err.message);
      }
    }
    const seconds = Number(msg.messageTimestamp?.toNumber?.() ?? msg.messageTimestamp);
    await saveIncoming(io, {
      from,
      contactName: key.fromMe ? null : msg.pushName,
      messageId: key.id,
      timestamp: seconds > 0 ? seconds : Date.now() / 1000,
      body: parsed.body,
      mediaUrl,
      replyTo: parsed.replyTo,
      phoneId: channel.phone_number_id,
      phone: channel.display_phone_number,
      tenantId: channel.user_id,
      direction: key.fromMe ? "outbound" : "inbound",
    });
  } finally {
    session.busy.delete(key.id);
  }
};

const TICKS = { 0: "failed", 2: "sent", 3: "delivered", 4: "read", 5: "read" };
const onUpdate = async (session, { key, update }) => {
  const status = TICKS[update?.status];
  if (!key?.fromMe || !status) return;
  await applyStatus(io, {
    messageId: key.id,
    status,
    phoneId: session.channel.phone_number_id,
    error: status === "failed" ? "WhatsApp refused this message." : null,
  });
};

// ---- connecting
const onOpen = async (session) => {
  const phone = digitsOf(session.sock.user?.id);
  const { channel } = session;
  // The same phone in two workspaces would put one person's chats into both
  const twin = await db.query(
    `SELECT ch.user_id = $3 AS mine FROM public.user_whatsapp_channels ch
     JOIN public.whatsapp_web_sessions s ON s.channel_id = ch.id AND s.status IN ('connected', 'connecting')
     WHERE ch.kind = 'web' AND ch.id <> $1 AND ch.display_phone_number = $2 LIMIT 1`,
    [channel.id, `+${phone}`, channel.user_id]
  );
  const known = channel.display_phone_number;
  const refusal = twin.rows[0]
    ? twin.rows[0].mine
      ? "This number is already linked here. Remove the older entry first."
      : "This number is already linked in another workspace."
    : known && known !== `+${phone}`
      ? `This entry belongs to ${known}. Link that phone, or add the other number separately.`
      : null;
  if (refusal) {
    const { sock } = session;
    session.sock = null; // the sign-out below must not be read as "unlinked from the phone"
    await sock.logout?.().catch(() => {});
    await session.login.flush();
    await clearLogin(channel.id);
    return setStatus(session, "stopped", refusal);
  }
  const updated = await db.query(
    `UPDATE public.user_whatsapp_channels SET display_phone_number = $2, verified_name = COALESCE($3, verified_name)
     WHERE id = $1 RETURNING *`,
    [channel.id, `+${phone}`, session.sock.user?.name || null]
  );
  session.channel = updated.rows[0] || channel;
  session.tries = 0;
  return setStatus(session, "connected");
};

const onClose = async (session, error) => {
  const code = error?.output?.statusCode;
  const linked = !!session.login?.creds?.account;
  closeSocket(session);
  if (code === 401) {
    await clearLogin(session.channel.id);
    return setStatus(session, "logged_out", "This number was unlinked from the phone. Link it again to continue.");
  }
  if (code === 403) return setStatus(session, "stopped", "WhatsApp has restricted this number. Open WhatsApp on the phone to see why.");
  if (code === 440) return setStatus(session, "stopped", "This login was opened somewhere else. Connect again to use it here.");
  if (!linked && code !== 515) return setStatus(session, "stopped", "The code expired before it was used. Try again.");

  session.tries += 1;
  const wait = code === 515 ? 0 : Math.min(2000 * 2 ** (session.tries - 1), 60000);
  await setStatus(session, "connecting", code === 515 ? null : "The connection dropped. Reconnecting.");
  session.timer = setTimeout(() => {
    open(session).catch((err) => onClose(session, err).catch((e) => console.error("WhatsApp reconnect failed:", e.message)));
  }, wait);
  return undefined;
};

const lookUpSent = async (session, key) => {
  const cached = session.sent.get(key.id);
  if (cached) return cached;
  const row = (await db.query(
    "SELECT message_body FROM messages WHERE meta_message_id = $1 AND sender_phone_number_id = $2 AND media_url IS NULL LIMIT 1",
    [key.id, session.channel.phone_number_id]
  )).rows[0];
  return row ? { conversation: row.message_body } : undefined;
};

const open = async (session) => {
  const lib = await loadLibrary();
  if (session.closed) return;
  if (!socketFactory && !version) version = (await lib.fetchLatestBaileysVersion().catch(() => ({}))).version || null;
  await session.login?.flush(); // the login that was just made must be saved before it is read back
  const login = await loadLogin(session.channel.id);
  if (session.closed) return;
  session.login = login;
  const makeSocket = socketFactory || lib.default || lib.makeWASocket;
  const sock = makeSocket({
    ...(version ? { version } : {}),
    auth: { creds: login.creds, keys: lib.makeCacheableSignalKeyStore(login.keys, silent) },
    logger: silent,
    browser: lib.Browsers.macOS("Chrome"),
    markOnlineOnConnect: false, // the phone keeps ringing as usual
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    shouldIgnoreJid: (jid) => /@(g\.us|broadcast|newsletter)$/.test(jid || ""),
    getMessage: (key) => lookUpSent(session, key),
  });
  session.sock = sock;
  session.live = true;
  const current = () => session.sock === sock && !session.closed;
  const guard = (work) => (...args) => {
    if (!current()) return;
    Promise.resolve(work(...args)).catch((err) => console.error("Linked WhatsApp event failed:", err.message));
  };

  let askedForCode = false;
  sock.ev.on("creds.update", (change) => {
    Object.assign(login.creds, change);
    login.saveCreds().catch((err) => console.error("Could not save the WhatsApp login:", err.message));
  });
  sock.ev.on("connection.update", guard(async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      if (session.method === "code") {
        if (askedForCode) return;
        askedForCode = true;
        session.code = await sock.requestPairingCode(session.phone);
      } else {
        session.qr = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
      }
      if (current()) await setStatus(session, "waiting");
    }
    if (connection === "open") await onOpen(session);
    if (connection === "close") await onClose(session, lastDisconnect?.error);
  }));
  sock.ev.on("messages.upsert", guard(async ({ messages }) => {
    for (const msg of messages) {
      await onMessage(session, msg).catch((err) => console.error("Could not save a linked WhatsApp message:", err.message));
    }
  }));
  sock.ev.on("messages.update", guard(async (updates) => {
    for (const item of updates) await onUpdate(session, item);
  }));
};

/** Starts (or restarts) one number. `method` is "qr" or "code" for a number that is not linked yet. */
const connect = async (channelId, { method = "qr", phone = null } = {}) => {
  const channel = await loadChannel(channelId);
  if (!channel) return null;
  if (!(await takeLease(channelId))) return getStatus(channelId);
  const old = sessions.get(channelId);
  if (old) {
    old.closed = true;
    closeSocket(old);
  }
  const session = {
    channel, method, phone, status: "connecting", error: null, qr: null, code: null, sock: null, login: null,
    tries: 0, timer: null, closed: false, ownIds: new Set(), busy: new Set(), sent: new Map(), known: new Map(),
  };
  sessions.set(channelId, session);
  await setStatus(session, "connecting");
  open(session).catch((err) => {
    console.error("Could not open linked WhatsApp:", err.message);
    onClose(session, err).catch(() => {});
  });
  return getStatus(channelId);
};

/** Closes the connection but keeps the login, for example while a client is switched off. */
const stop = async (channelId, { status = null, error = null } = {}) => {
  const session = sessions.get(channelId);
  if (session) {
    session.closed = true;
    closeSocket(session);
    sessions.delete(channelId);
    if (status) await setStatus(session, status, error);
  }
  await dropLease(channelId);
};

/** Unlinks the number: it also disappears from "Linked devices" on the phone. */
const logout = async (channelId) => {
  const session = sessions.get(channelId);
  if (session?.status === "connected") await session.sock?.logout?.().catch(() => {});
  await stop(channelId, { status: "logged_out" });
  await clearLogin(channelId);
  await db.query("UPDATE public.whatsapp_web_sessions SET status = 'logged_out', last_error = NULL WHERE channel_id = $1", [channelId]);
};

const getStatus = async (channelId) => {
  const session = sessions.get(channelId);
  if (session) {
    return { status: session.status, error: session.error, qr: session.qr, pairing_code: session.code, method: session.method };
  }
  const row = (await db.query(
    "SELECT status, last_error, lease_until > NOW() AS live FROM public.whatsapp_web_sessions WHERE channel_id = $1",
    [channelId]
  )).rows[0];
  const status = row?.status === "connected" && !row.live ? "connecting" : row?.status;
  return { status: status || "logged_out", error: row?.last_error || null, qr: null, pairing_code: null };
};

const isConnected = (channelId) => sessions.get(channelId)?.status === "connected";

const stopTenant = async (userId) => {
  const rows = (await db.query("SELECT id FROM public.user_whatsapp_channels WHERE user_id = $1 AND kind = 'web'", [userId])).rows;
  for (const { id } of rows) await stop(id);
};

// ---- sending
const sentToday = async (phoneId) =>
  Number((await db.query(
    `SELECT COUNT(*) AS n FROM messages WHERE sender_phone_number_id = $1 AND direction = 'outbound' AND status <> 'failed'
       AND (campaign_id IS NOT NULL OR api_key_id IS NOT NULL) AND timestamp >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'`,
    [phoneId]
  )).rows[0].n);

/** Why this number cannot send campaign or API messages right now, or null. */
const sendingBlocked = async (config) => {
  if (!isConnected(config.channelId)) return "The linked WhatsApp number is not connected. Connect it in Settings, then resume.";
  return (await limitReached(config)) ? `This linked number has sent its limit of ${config.dailyLimit} messages for today. Try again tomorrow.` : null;
};
const limitReached = async (config) => (await sentToday(config.phoneId)) >= config.dailyLimit;

const remember = (session, id, content) => {
  session.ownIds.add(id);
  if (content) session.sent.set(id, content);
  if (session.ownIds.size > 2000) session.ownIds.delete(session.ownIds.values().next().value);
  if (session.sent.size > 500) session.sent.delete(session.sent.keys().next().value);
};

const send = async (config, to, content, { replyTo } = {}) => {
  const session = sessions.get(config.channelId);
  if (session?.status !== "connected" || !session.sock) {
    return { success: false, offline: true, error: "The linked WhatsApp number is not connected. Connect it in Settings." };
  }
  const { sock } = session;
  const phone = String(to || "").replace(/\D/g, "");
  if (phone.length < 10) return { success: false, error: `Invalid recipient phone number: "${to}"` };

  let jid = session.known.get(phone);
  let quoted;
  try {
    if (!jid) {
      const [found] = (await sock.onWhatsApp(phone)) || [];
      if (!found?.exists) return { success: false, error: "This number is not on WhatsApp." };
      jid = found.jid;
      session.known.set(phone, jid);
    }
    if (replyTo) {
      const row = (await db.query(
        "SELECT message_body, direction FROM messages WHERE meta_message_id = $1 AND sender_phone_number_id = $2 LIMIT 1",
        [replyTo, config.phoneId]
      )).rows[0];
      if (row) quoted = { key: { remoteJid: jid, id: replyTo, fromMe: row.direction === "outbound" }, message: { conversation: row.message_body } };
    }
  } catch (err) {
    return { success: false, error: `Could not check this number: ${err.message}` };
  }

  const { generateMessageIDV2 } = await loadLibrary();
  const id = generateMessageIDV2(sock.user?.id);
  remember(session, id);
  try {
    const message = await sock.sendMessage(jid, content, { messageId: id, quoted });
    remember(session, id, message?.message);
    return { success: true, messageId: id };
  } catch (err) {
    // An upload that failed never became a message. Anything else may have left already.
    const upload = /upload/i.test(err.message || "");
    return upload
      ? { success: false, error: `The file could not be uploaded: ${err.message}` }
      : { success: false, uncertain: true, error: `Not confirmed by WhatsApp: ${err.message}` };
  }
};

const sendText = (config, to, text, options) => send(config, to, { text }, options);

const sendMedia = async (config, to, url, type, { replyTo, caption } = {}) => {
  let file;
  try {
    file = await loadFile(url);
  } catch (err) {
    return { success: false, error: `Could not read the file: ${err.message}` };
  }
  const name = decodeURIComponent(new URL(url).pathname.split("/").pop() || "file");
  const content =
    type === "document"
      ? { document: file.buffer, fileName: name, mimetype: file.mimeType || (/\.pdf$/i.test(name) ? "application/pdf" : "application/octet-stream"), caption }
      : type === "audio"
        ? { audio: file.buffer, mimetype: file.mimeType || (/\.ogg$/i.test(name) ? "audio/ogg; codecs=opus" : "audio/mp4") }
        : { [type]: file.buffer, caption, ...(file.mimeType ? { mimetype: file.mimeType } : {}) };
  return send(config, to, content, { replyTo });
};

// ---- start and stop with the server
const tick = async () => {
  for (const id of [...sessions.keys()]) {
    if (!(await takeLease(id))) await stop(id); // another server owns it now
  }
  const waiting = await db.query(
    `SELECT ch.id FROM public.user_whatsapp_channels ch
     JOIN public.whatsapp_web_sessions s ON s.channel_id = ch.id
     JOIN public.users u ON u.id = ch.user_id
     WHERE ch.kind = 'web' AND s.status IN ('connected', 'connecting')
       AND COALESCE(u.status, 'active') = 'active'
       AND (u.allow_web_whatsapp OR u.role = 'master_admin' OR LOWER(u.username) = $1)
       AND (s.lease_owner IS NULL OR s.lease_owner = $2 OR s.lease_until < NOW())
       AND EXISTS (SELECT 1 FROM public.whatsapp_web_auth a WHERE a.channel_id = ch.id AND a.key = 'creds')`,
    [require("./tenancy").MASTER_USERNAME, SERVER_ID]
  );
  for (const { id } of waiting.rows) if (!sessions.has(id)) await connect(id);
};

const startWebWhatsApp = (server) => {
  io = server;
  if (process.env.ENABLE_WEB_WHATSAPP === "false" || heartbeat) return;
  const run = () => tick().catch((err) => console.error("Linked WhatsApp check failed:", err.message));
  run();
  heartbeat = setInterval(run, HEARTBEAT_MS);
  heartbeat.unref();
};

const stopWebWhatsApp = async () => {
  clearInterval(heartbeat);
  for (const id of [...sessions.keys()]) await stop(id).catch(() => {});
};

module.exports = {
  connect, stop, logout, getStatus, isConnected, stopTenant, sentToday, sendingBlocked, limitReached, sendText, sendMedia,
  startWebWhatsApp, stopWebWhatsApp, tick,
  _setSocketFactory: (factory) => (socketFactory = factory),
  _sessions: sessions,
};
