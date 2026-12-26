"use strict";
const zlib = require("zlib");
const buildSebFile = (xml) => zlib.gzipSync(Buffer.concat([Buffer.from("plnd"), zlib.gzipSync(Buffer.from(xml, "utf8"), { mtime: 0 })]), { mtime: 0 });
module.exports = { buildSebFile };
