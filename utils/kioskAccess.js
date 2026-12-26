"use strict";
const proof = require("../services/offlineExams/school-server/kiosk-proof");
const license = require("../services/offlineExams/school-server/license");
const replay = proof.replayCache();
const looksLikeKiosk = (req) => /\bDoravoExamKiosk\/\d/i.test(String(req.get?.("user-agent") || req.headers?.["user-agent"] || ""));
function validKiosk(req, tenant, assessment, candidates = [], now = Date.now()) {
  const get = (n) => typeof req.get === "function" ? req.get(n) : req.headers?.[n];
  if (!get(proof.HEADER.token) || !get(proof.HEADER.proof)) return false;
  const path = req.originalUrl || req.url || "/"; const urls = [...candidates];
  for (const h of [get("origin"), get("referer")]) { try { const u = new URL(h); if (u.protocol === "https:" || u.protocol === "http:") urls.push(u.origin + path); } catch {} }
  return proof.verify(req, { public_key: license.PUBLIC_KEY, tenant, assessment, urls: [...new Set(urls)], now, replay });
}
module.exports = { looksLikeKiosk, validKiosk };
