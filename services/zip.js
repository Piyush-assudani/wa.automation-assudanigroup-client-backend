/** Writes a ZIP file straight into a response, one file at a time, so large media never fills the memory. */
const zlib = require("zlib");
const { promisify } = require("util");
const { once } = require("events");
const deflate = promisify(zlib.deflateRaw);

const TABLE = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc32 = zlib.crc32 || ((data) => {
  let crc = 0xffffffff;
  for (const byte of data) crc = TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
});

const LIMIT = 0xffffffff; // the plain ZIP format ends at 4 GB
const UTF8_NAMES = 0x0800;

const createZip = (out) => {
  const entries = [];
  let offset = 0;
  const write = async (chunk) => {
    if (out.destroyed) throw new Error("The download was closed.");
    offset += chunk.length;
    if (!out.write(chunk)) await Promise.race([once(out, "drain"), once(out, "close")]);
  };

  return {
    async add(name, content) {
      const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
      const packed = await deflate(data);
      const small = packed.length < data.length;
      const body = small ? packed : data;
      if (offset + body.length > LIMIT || entries.length >= 65000) throw new Error("This backup is too large for one ZIP file.");
      const now = new Date(Date.now() + 5.5 * 3600 * 1000); // file times in India
      const time = (now.getUTCHours() << 11) | (now.getUTCMinutes() << 5) | (now.getUTCSeconds() >> 1);
      const date = ((now.getUTCFullYear() - 1980) << 9) | ((now.getUTCMonth() + 1) << 5) | now.getUTCDate();
      const filename = Buffer.from(name);
      const common = Buffer.alloc(26);
      common.writeUInt16LE(20, 0);
      common.writeUInt16LE(UTF8_NAMES, 2);
      common.writeUInt16LE(small ? 8 : 0, 4);
      common.writeUInt16LE(time, 6);
      common.writeUInt16LE(date, 8);
      common.writeUInt32LE(crc32(data), 10);
      common.writeUInt32LE(body.length, 14);
      common.writeUInt32LE(data.length, 18);
      common.writeUInt16LE(filename.length, 22);
      entries.push({ common, filename, offset });
      await write(Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), common, filename]));
      await write(body);
    },
    async finish() {
      const start = offset;
      for (const entry of entries) {
        const tail = Buffer.alloc(14);
        tail.writeUInt32LE(entry.offset, 10);
        await write(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00", "latin1"), entry.common, tail, entry.filename]));
      }
      const end = Buffer.alloc(22);
      end.write("PK\x05\x06", 0, "latin1");
      end.writeUInt16LE(entries.length, 8);
      end.writeUInt16LE(entries.length, 10);
      end.writeUInt32LE(offset - start, 12);
      end.writeUInt32LE(start, 16);
      await write(end);
      out.end();
    },
  };
};

module.exports = { createZip };
