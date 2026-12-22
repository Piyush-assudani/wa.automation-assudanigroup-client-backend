/**
 * Fetches a file from a link someone typed. Only public addresses are allowed, so a
 * link can never be used to read something inside our own network.
 */
const axios = require("axios");
const dns = require("dns");
const fs = require("fs");
const http = require("http");
const https = require("https");
const net = require("net");
const path = require("path");
const { UPLOADS_ROOT, getBaseUrl } = require("./localStorageService");

const blocked = new net.BlockList();
[["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
].forEach(([ip, bits]) => blocked.addSubnet(ip, bits, "ipv4"));
[["::", 127], ["64:ff9b::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]].forEach(([ip, bits]) =>
  blocked.addSubnet(ip, bits, "ipv6")
);

const isPublicIp = (ip) => {
  const v4 = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1];
  if (v4) return !blocked.check(v4, "ipv4");
  return !blocked.check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4");
};

const assertPublicUrl = (value) => {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("The file link is not valid.");
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("The file link must start with https.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && !isPublicIp(host)) throw new Error("The file link must be a public address.");
  return url;
};

// Checked again when the connection opens, so a name cannot point somewhere else later
const lookup = (hostname, options, callback) =>
  dns.lookup(hostname, { ...options, all: true }, (err, list) => {
    if (err) return callback(err);
    if (!list.length || list.some((a) => !isPublicIp(a.address))) {
      return callback(new Error("The file link must be a public address."));
    }
    return options.all ? callback(null, list) : callback(null, list[0].address, list[0].family);
  });

/** Path of a file this panel stored itself, or null. */
const localUploadPath = (value) => {
  const match = String(value || "").match(/^(https?:\/\/[^/]+)\/uploads\/([\w-]+)\/([\w.-]+)$/);
  if (!match || (match[1] !== getBaseUrl() && !/^http:\/\/localhost:\d+$/.test(match[1]))) return null;
  const file = path.join(UPLOADS_ROOT, match[2], path.basename(match[3]));
  return fs.existsSync(file) ? file : null;
};

const loadFile = async (value, maxBytes = 25 * 1024 * 1024) => {
  const local = localUploadPath(value);
  if (local) return { buffer: await fs.promises.readFile(local), mimeType: null };

  assertPublicUrl(value);
  const response = await axios.get(value, {
    responseType: "arraybuffer",
    timeout: 30000,
    maxContentLength: maxBytes,
    maxRedirects: 3,
    proxy: false,
    httpAgent: new http.Agent({ lookup }),
    httpsAgent: new https.Agent({ lookup }),
    beforeRedirect: (options) => assertPublicUrl(options.href),
  });
  return {
    buffer: Buffer.from(response.data),
    mimeType: String(response.headers["content-type"] || "").split(";")[0] || null,
  };
};

module.exports = { loadFile, assertPublicUrl, isPublicIp };
