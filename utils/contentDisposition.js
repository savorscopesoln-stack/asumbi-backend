/* =========================================================================
   SAFE DOWNLOAD HEADER (update 21)

   Node refuses a header value with a character outside Latin-1 (an em dash
   "—" in an exam title, a curly quote, an emoji in a name) and throws
   ERR_INVALID_CHAR, which turned a finished PDF into a 500 error. This
   builds a Content-Disposition value that is always valid: a plain-ASCII
   filename="…" for every browser, plus filename*=UTF-8''… so modern browsers
   still save the file under its real name.
========================================================================= */
function asciiName(name, fallback = "download") {
  const s = String(name === null || name === undefined ? "" : name)
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")    // é -> e
    .replace(/[\u2012-\u2015]/g, "-")                      // dashes -> -
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d"]/g, "")
    .replace(/[^\x20-\x7E]+/g, "_")
    .replace(/[\\/:*?<>|;]+/g, "_")
    .replace(/\s+/g, " ").trim();
  return s || fallback;
}

function attachment(name, fallback = "download") {
  const raw = String(name === null || name === undefined ? "" : name).replace(/[\u0000-\u001f\u007f"]/g, "").trim() || fallback;
  const plain = asciiName(raw, fallback);
  let encoded = "";
  try { encoded = encodeURIComponent(raw).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`); } catch (_) { encoded = ""; }
  return encoded && plain !== raw ? `attachment; filename="${plain}"; filename*=UTF-8''${encoded}` : `attachment; filename="${plain}"`;
}

module.exports = { attachment, asciiName };
