/* Offline exams .seb file (one file for the whole school, every day).
   - Opens <site>/offline-exams/index.html (a self-contained page that keeps
     working without internet), or for the backup file the same page served
     by an invigilator laptop.
   - Embeds the school CA so SEB for macOS / iPadOS trusts the invigilator
     laptop's https address (setting "embeddedCertificates", type 2 = CA;
     same keys SEB's own Config Tool writes: name, type, certificateDataBase64).
     SEB for Windows ignores embedded certificates: run install-certificate.cmd
     once on each Windows laptop instead.
   - Does NOT clear browser data on start/end: the downloaded papers and the
     encrypted answers live in the browser's storage between the morning
     download and the exam. (SEB for Windows may still clear it when SEB is
     restarted; the invigilator laptop then gives the paper back.)
   - Task bar, quit password and "block the internet" come from the school's
     Safe Exam Browser settings (E-Assessments > Safe Exam Browser). */
const crypto = require("crypto");
const SEB = require("../../utils/sebSettings");

const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const pemBody = (pem) => String(pem).replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");

/* settings: the school's Safe Exam Browser settings (utils/sebSettings.js).
   allowUrls: addresses SEB must still reach when settings.block_internet is on
   (the offline page's site and the school API). */
function buildOfflineSebPlist({ startURL, quitURL, caCertPem, quitPassword = "", settings = null, allowUrls = [] }) {
  const bool = (k, v) => `<key>${k}</key><${v ? "true" : "false"}/>`;
  const s = { ...SEB.DEFAULTS, ...(settings || {}) };
  const quitHash = quitPassword ? crypto.createHash("sha256").update(String(quitPassword), "utf8").digest("hex") : "";
  const filter = SEB.urlFilterKeys({ enabled: !!s.block_internet, allow: SEB.allowList({ urls: [startURL, quitURL, ...allowUrls], settings: s }) });
  const caName = (() => {
    try { return new crypto.X509Certificate(caCertPem).subject.split("\n").find((l) => l.startsWith("CN="))?.slice(3) || "School exams CA"; } catch { return "School exams CA"; }
  })();
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>startURL</key><string>${xmlEsc(startURL)}</string>
<key>sendBrowserExamKey</key><true/>
${bool("examSessionClearCookiesOnStart", false)}
${bool("examSessionClearCookiesOnEnd", false)}
${bool("allowPreferencesWindow", false)}
${bool("allowQuit", true)}
${quitHash ? `<key>hashedQuitPassword</key><string>${quitHash}</string>` : ""}
<key>quitURL</key><string>${xmlEsc(quitURL)}</string>
${bool("quitURLConfirm", false)}
${filter}
<key>embeddedCertificates</key>
<array>
<dict>
<key>certificateDataBase64</key><string>${pemBody(caCertPem)}</string>
<key>name</key><string>${xmlEsc(caName)}</string>
<key>type</key><integer>2</integer>
</dict>
</array>
${bool("pinEmbeddedCertificates", false)}
${bool("enableClipboard", false)}
${bool("allowCopy", false)}
${bool("allowPaste", false)}
${bool("enableRightMouse", false)}
${bool("enablePrintScreen", false)}
${bool("allowScreenSharing", false)}
${bool("allowVirtualMachine", false)}
<key>browserViewMode</key><integer>1</integer>
<key>mainBrowserWindowWidth</key><string>100%</string>
<key>mainBrowserWindowHeight</key><string>100%</string>
${bool("showMenuBar", false)}
${bool("enableBrowserWindowToolbar", false)}
${bool("hideBrowserWindowToolbar", true)}
${bool("showNavigationButtons", false)}
${bool("showTaskBar", true)}
<key>taskBarHeight</key><integer>40</integer>
${SEB.taskBarKeys(s)}
${bool("showInputLanguage", false)}
</dict></plist>`;
}

module.exports = { buildOfflineSebPlist };
