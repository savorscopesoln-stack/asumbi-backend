/* =========================================================================
   DORAVO DOCUMENT SYSTEM: "SAVANNAH" HOUSE STYLE (report overhaul, update 16)

   One house style for every printable document in the system (user decision,
   30 Nov 2026: Direction D "Savannah" + seal + anti-counterfeit features, one
   style for everything). This file holds the design tokens and the embedded
   typefaces. utils/docKit/security.js draws the security features and
   utils/docKit/registry.js issues the verification codes.

   Typefaces (SIL Open Font License, see assets/fonts/doravo/OFL-*.txt):
     Space Grotesk 400/500/700  headings and numbers
     DM Sans 400/500/700        body text and tables
   If the font files are missing, registerFonts() falls back to Helvetica, so
   a document is always produced.
========================================================================= */
const path = require("path");
const fs = require("fs");

const FONT_DIR = path.join(__dirname, "..", "..", "assets", "fonts", "doravo");

/* Colour tokens. Meaning never depends on colour alone: grades are always
   printed as letters and changes carry a +/- sign. */
const SAVANNAH = {
  green: "#1F4D3A",     // primary: sidebars, table heads, seal
  green2: "#295C46",    // tiles on green
  greenSoft: "#9FC0AE", // labels on green
  greenTint: "#DCEBE2", // highlight tile (80 and above)
  terra: "#B5502B",     // accent: sub-titles, low marks, negative change
  ochre: "#D9A23A",     // accent 2: medallion, attendance bar
  ochreDark: "#9A6B12", // ochre text on white (contrast)
  cream: "#FBF6EC",     // zebra rows, insight chips
  sand: "#F1E7D3",      // empty ladder steps
  ink: "#1C1917",
  body: "#292524",
  mid: "#57534E",
  muted: "#A8A29E",
  line: "#E7DCC6",
  white: "#FFFFFF",
};

/* Bead colours, used for the border strip and the per-document fingerprint. */
const BEAD_COLOURS = [SAVANNAH.terra, SAVANNAH.ochre, SAVANNAH.green, "#F4EBDD"];

const FONT_FILES = {
  "DV-Head": "SpaceGrotesk-700.ttf",
  "DV-HeadMed": "SpaceGrotesk-500.ttf",
  "DV-HeadReg": "SpaceGrotesk-400.ttf",
  "DV-Body": "DMSans-400.ttf",
  "DV-BodyMed": "DMSans-500.ttf",
  "DV-Bold": "DMSans-700.ttf",
};
const FONTS = { head: "DV-Head", headMed: "DV-HeadMed", headReg: "DV-HeadReg", body: "DV-Body", bodyMed: "DV-BodyMed", bold: "DV-Bold" };
const FALLBACK = { head: "Helvetica-Bold", headMed: "Helvetica-Bold", headReg: "Helvetica", body: "Helvetica", bodyMed: "Helvetica", bold: "Helvetica-Bold" };

let fontsPresent = null;
function fontsAvailable() {
  if (fontsPresent === null) fontsPresent = Object.values(FONT_FILES).every((f) => fs.existsSync(path.join(FONT_DIR, f)));
  return fontsPresent;
}

/* Registers the house typefaces on a pdfkit document and returns the font-name map
   to use ({ head, headMed, headReg, body, bodyMed, bold }). */
function registerFonts(doc) {
  if (!fontsAvailable()) return { ...FALLBACK };
  try {
    for (const [name, file] of Object.entries(FONT_FILES)) doc.registerFont(name, path.join(FONT_DIR, file));
    return { ...FONTS };
  } catch (err) {
    console.error("[docKit] font registration failed, using Helvetica:", err.message);
    return { ...FALLBACK };
  }
}

/* The house typefaces have no ▲ ▼ ✓ glyphs. Swap them for safe text before drawing. */
function safeText(v) {
  return String(v ?? "").replace(/▲/g, "+").replace(/▼/g, "-").replace(/[✓✔]/g, "Yes").replace(/[✗✘]/g, "No");
}

module.exports = { SAVANNAH, BEAD_COLOURS, FONTS, FALLBACK, FONT_DIR, registerFonts, fontsAvailable, safeText };
