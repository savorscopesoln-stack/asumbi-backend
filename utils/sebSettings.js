/* =========================================================================
   SAFE EXAM BROWSER — school settings (E-Assessments > Safe Exam Browser)

   One set of settings for the whole school, used whenever the system builds a
   .seb file itself:
     - the offline exams file (offline papers, one-click start, backup file)
     - the automatic file for online papers (not an uploaded SEB Config Tool file)

   Stored as key/value rows in offline_exam_settings (keys start with "seb_"),
   the table the offline exams settings already use, so no new table is needed.

     quit_password   school quit password. Offline file: always. Online file: only
                     when the paper has no quit password of its own.
                     (Falls back to the OFFLINE_EXAMS_SEB_QUIT_PASSWORD env value.)
     wifi_control    Wi-Fi button on the SEB task bar (students can switch Wi-Fi
                     off and on without leaving SEB)
     show_clock      clock on the SEB task bar
     reload_button   reload button on the SEB task bar
     spell_check     spelling suggestions in SEB (off: exams test spelling)
     block_internet  offline papers only: SEB itself blocks every website except
                     the school's Doravo site and server, the invigilator laptops
                     (private network addresses) and the extra sites below. The
                     offline exams page then counts the internet as off, so the
                     student does not have to switch Wi-Fi off, and the answers
                     are sent straight after Submit.
     allowed_sites   extra sites SEB may open when block_internet is on
                     (one per line, host or host/path, e.g. "calc.school.ac.ke")
========================================================================= */
const crypto = require("crypto");

const DEFAULTS = Object.freeze({
  quit_password: "",
  wifi_control: true,
  show_clock: true,
  reload_button: true,
  spell_check: false,
  block_internet: false,
  allowed_sites: "",
});
const BOOL_KEYS = ["wifi_control", "show_clock", "reload_button", "spell_check", "block_internet"];
const MAX_QUIT = 64;
const MAX_SITES = 20;
const MAX_SITES_LEN = 380; // offline_exam_settings.v is NVARCHAR(400)

const SITE_RE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?(?:\/[^\s]*)?$/i;

class SebSettingsError extends Error {
  constructor(message) { super(message); this.status = 400; this.code = "BAD_SEB_SETTING"; }
}

/* "https://a.b/c, d.e\nf.g" -> ["a.b/c", "d.e", "f.g"] (no scheme, no trailing slash) */
function splitSites(v) {
  return String(v || "")
    .split(/[\s,;]+/)
    .map((t) => t.trim().replace(/^[a-z]+:\/\//i, "").replace(/\/+$/, ""))
    .filter(Boolean);
}

function fromRows(rows) {
  const r = rows || {};
  const out = { ...DEFAULTS };
  if (typeof r.seb_quit_password === "string") out.quit_password = r.seb_quit_password;
  for (const k of BOOL_KEYS) {
    const v = r[`seb_${k}`];
    if (v === "1" || v === "0") out[k] = v === "1";
  }
  if (typeof r.seb_allowed_sites === "string") out.allowed_sites = r.seb_allowed_sites;
  return out;
}

/* Never throws: a school whose settings table cannot be read gets the defaults. */
async function getSebSettings(pool, repo) {
  try { return fromRows(await repo.getSettings(pool)); } catch { return { ...DEFAULTS }; }
}

/* For the admin screen: the stored values plus what is actually used. */
async function getSebSettingsForAdmin(pool, repo) {
  const s = await getSebSettings(pool, repo);
  return {
    ...s,
    quit_password_from_server: !s.quit_password && !!String(process.env.OFFLINE_EXAMS_SEB_QUIT_PASSWORD || ""),
    allowed_sites_list: splitSites(s.allowed_sites),
  };
}

function validate(body) {
  const b = body && typeof body === "object" ? body : {};
  const out = {};
  if (b.quit_password !== undefined) {
    if (typeof b.quit_password !== "string") throw new SebSettingsError("The quit password must be text.");
    const q = b.quit_password.trim();
    if (q.length > MAX_QUIT) throw new SebSettingsError(`The quit password can be at most ${MAX_QUIT} characters.`);
    if (q && q.length < 4) throw new SebSettingsError("Use at least 4 characters for the quit password, or leave it empty.");
    out.quit_password = q;
  }
  for (const k of BOOL_KEYS) {
    if (b[k] === undefined) continue;
    if (typeof b[k] !== "boolean") throw new SebSettingsError(`${k} must be true or false.`);
    out[k] = b[k];
  }
  if (b.allowed_sites !== undefined) {
    const list = Array.isArray(b.allowed_sites) ? b.allowed_sites.flatMap(splitSites) : splitSites(b.allowed_sites);
    const uniq = [...new Set(list.map((s) => s.toLowerCase()))];
    if (uniq.length > MAX_SITES) throw new SebSettingsError(`Add at most ${MAX_SITES} extra sites.`);
    const bad = uniq.find((s) => !SITE_RE.test(s));
    if (bad) throw new SebSettingsError(`"${bad}" is not a website address. Use a form like calc.school.ac.ke`);
    const joined = uniq.join("\n");
    if (joined.length > MAX_SITES_LEN) throw new SebSettingsError("The list of extra sites is too long.");
    out.allowed_sites = joined;
  }
  if (!Object.keys(out).length) throw new SebSettingsError("Nothing to change.");
  return out;
}

async function setSebSettings(pool, repo, body, userId) {
  const clean = validate(body);
  for (const [k, v] of Object.entries(clean)) {
    const stored = typeof v === "boolean" ? (v ? "1" : "0") : v;
    await repo.setSetting(pool, `seb_${k}`, stored, userId);
  }
  return getSebSettingsForAdmin(pool, repo);
}

/* ---------------- plist pieces ---------------- */
const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const bool = (k, v) => `<key>${k}</key><${v ? "true" : "false"}/>`;
const sha256 = (s) => crypto.createHash("sha256").update(String(s), "utf8").digest("hex");

/* Quit password used in a generated file: the paper's own (online), else the school's, else the env value. */
function effectiveQuitPassword(settings, paperQuit) {
  const own = String(paperQuit || "").trim();
  if (own) return own;
  const school = String((settings && settings.quit_password) || "").trim();
  if (school) return school;
  return String(process.env.OFFLINE_EXAMS_SEB_QUIT_PASSWORD || "");
}
const quitHashOf = (pw) => (pw ? sha256(pw) : "");

/* Task-bar and browser switches shared by both generated files. */
function taskBarKeys(settings) {
  const s = { ...DEFAULTS, ...(settings || {}) };
  return [
    bool("allowWlan", s.wifi_control),
    bool("showReloadButton", s.reload_button),
    bool("browserWindowAllowReload", s.reload_button),
    bool("showTime", s.show_clock),
    bool("allowSpellCheck", s.spell_check),
  ].join("\n");
}

const hostOf = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return ""; } };

/* Private network ranges: the invigilator laptops' hotspot addresses. Not the internet. */
const PRIVATE_RULES = ["localhost", "127.0.0.1", "192.168.*", "10.*", ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*`)];

/* The allow-list for "block the internet": the site the page comes from, the API, private
   addresses and the admin's extra sites. Everything else is blocked by SEB. */
function allowList({ urls = [], settings }) {
  const hosts = urls.map(hostOf).filter(Boolean);
  const extra = splitSites(settings && settings.allowed_sites);
  return [...new Set([...hosts, ...PRIVATE_RULES, ...extra])];
}

function urlFilterKeys({ enabled, allow }) {
  if (!enabled) return [bool("URLFilterEnable", false), bool("enableURLFilter", false)].join("\n");
  const rules = (allow || []).map((expr) =>
    `<dict><key>action</key><integer>1</integer><key>active</key><true/><key>expression</key><string>${xmlEsc(expr)}</string><key>regex</key><false/></dict>`);
  return [
    bool("URLFilterEnable", true),
    bool("enableURLFilter", true),
    // also filter what a page loads by itself (fetch/XHR, images): that is what blocks the internet
    bool("URLFilterEnableContentFilter", true),
    bool("enableURLContentFilter", true),
    "<key>URLFilterMessage</key><integer>1</integer>",
    `<key>URLFilterRules</key><array>${rules.join("")}</array>`,
  ].join("\n");
}

module.exports = {
  DEFAULTS, SebSettingsError, getSebSettings, getSebSettingsForAdmin, setSebSettings, validate, splitSites,
  effectiveQuitPassword, quitHashOf, taskBarKeys, allowList, urlFilterKeys, PRIVATE_RULES,
};
