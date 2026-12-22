/** Stands in for the WhatsApp Web connection, so tests never touch WhatsApp. */
const { EventEmitter } = require("events");

const fake = { sockets: [], sent: [], notOnWhatsApp: new Set(), breakFor: new Set() };

fake.factory = (options) => {
  const sock = {
    options, ev: new EventEmitter(), user: undefined, ended: false, loggedOut: false, codeFor: null,
    signalRepository: { lidMapping: { getPNForLID: async (lid) => (lid === "555@lid" ? "919000000055@s.whatsapp.net" : null) } },
    onWhatsApp: async (phone) => [{ jid: `${phone}@s.whatsapp.net`, exists: !fake.notOnWhatsApp.has(phone) }],
    requestPairingCode: async (phone) => { sock.codeFor = phone; return "ABCD1234"; },
    sendMessage: async (jid, content, extra) => {
      fake.sent.push({ from: sock.user.id, to: jid.split("@")[0], content, id: extra.messageId, quoted: extra.quoted });
      if (fake.breakFor.has(jid.split("@")[0])) throw new Error("Timed Out");
      return { key: { id: extra.messageId }, message: { conversation: content.text } };
    },
    logout: async () => { sock.loggedOut = true; },
    end: () => { sock.ended = true; },
    updateMediaMessage: async (m) => m,
    // ---- what the phone and WhatsApp do
    showQr: (qr = "qr-text") => sock.ev.emit("connection.update", { qr }),
    open: (phone) => {
      sock.user = { id: `${phone}:7@s.whatsapp.net`, name: "Test phone" };
      sock.ev.emit("creds.update", { account: { details: "secret-login-detail" }, me: sock.user });
      sock.ev.emit("connection.update", { connection: "open" });
    },
    drop: (statusCode) => sock.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode } } } }),
    receive: (jid, id, text, extra = {}) =>
      sock.ev.emit("messages.upsert", {
        type: "notify",
        messages: [{ key: { remoteJid: jid, id, fromMe: false, ...extra.key }, message: { conversation: text }, pushName: "Push Name", messageTimestamp: Math.floor(Date.now() / 1000) }],
      }),
    tick: (jid, id, status) => sock.ev.emit("messages.update", [{ key: { remoteJid: jid, id, fromMe: true }, update: { status } }]),
  };
  fake.sockets.push(sock);
  return sock;
};
fake.latest = () => fake.sockets.at(-1);

module.exports = fake;
