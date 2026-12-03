/**
 * Kenyan banks the fees module can collect through.
 *
 * Every bank is reachable through at least two rails:
 *   1. M-Pesa → bank paybill (student pays the bank's paybill, account = the school's
 *      account number, optionally with the admission number — see `account_format`
 *      on the school's channel settings).
 *   2. PesaLink / branch deposit / internal transfer straight into the school's account.
 * Money arriving by either rail is picked up by:
 *   • the bank's own real-time notification API, where the bank offers one
 *     (`api`: "jenga" = Equity, "kcb" = KCB Buni, "coop" = Co-op Bank Connect,
 *     "generic" = any bank's host-to-host / IPN service configured with a field map), or
 *   • the bank statement import (CSV/Excel from ANY bank), which needs no API at all.
 *
 * `paybill`  = the bank's M-Pesa business number.
 * `verified` = true when the number is published by the bank / confirmed by an official
 *              source; false = from public lists — the school must confirm it with the bank
 *              (it can be corrected per school in Fees ▸ Banks & channels).
 * `api`      = which real-time notification adapter applies (see providers/).
 */
const BANKS = [
  // ---- Banks with a dedicated real-time API adapter ----
  { key: "equity", name: "Equity Bank", paybill: "247247", verified: true, api: "jenga" },
  { key: "kcb", name: "KCB Bank", paybill: "522522", verified: true, api: "kcb" },
  { key: "coop", name: "Co-operative Bank", paybill: "400200", verified: true, api: "coop" },

  // ---- Commercial banks (generic IPN where the bank provides one, otherwise statement import) ----
  { key: "ncba", name: "NCBA Bank", paybill: "880100", verified: true, api: "generic" },
  { key: "absa", name: "Absa Bank Kenya", paybill: "303030", verified: true, api: "generic" },
  { key: "stanbic", name: "Stanbic Bank", paybill: "600100", verified: true, api: "generic" },
  { key: "stanchart", name: "Standard Chartered", paybill: "329329", verified: true, api: "generic" },
  { key: "family", name: "Family Bank", paybill: "222111", verified: true, api: "generic" },
  { key: "dtb", name: "Diamond Trust Bank (DTB)", paybill: "516600", verified: false, api: "generic" },
  { key: "im", name: "I&M Bank", paybill: "542542", verified: false, api: "generic" },
  { key: "nbk", name: "National Bank of Kenya", paybill: "547700", verified: false, api: "generic" },
  { key: "hfc", name: "HFC (Housing Finance)", paybill: "100400", verified: false, api: "generic" },
  { key: "gulf", name: "Gulf African Bank", paybill: "985050", verified: false, api: "generic" },
  { key: "boa", name: "Bank of Africa Kenya", paybill: "972900", verified: false, api: "generic" },
  { key: "ecobank", name: "Ecobank Kenya", paybill: "700201", verified: false, api: "generic" },
  { key: "credit", name: "Credit Bank", paybill: "972700", verified: false, api: "generic" },
  { key: "sbm", name: "SBM Bank Kenya", paybill: "552800", verified: false, api: "generic" },
  { key: "victoria", name: "Victoria Commercial Bank", paybill: "842100", verified: false, api: "generic" },
  { key: "consolidated", name: "Consolidated Bank", paybill: "508400", verified: false, api: "generic" },
  { key: "sidian", name: "Sidian Bank", paybill: "111999", verified: false, api: "generic" },
  { key: "uba", name: "UBA Kenya", paybill: "559900", verified: false, api: "generic" },
  { key: "guardian", name: "Guardian Bank", paybill: "344500", verified: false, api: "generic" },
  { key: "kingdom", name: "Kingdom Bank", paybill: "529901", verified: false, api: "generic" },
  { key: "abc", name: "African Banking Corporation (ABC)", paybill: "111777", verified: false, api: "generic" },
  { key: "prime", name: "Prime Bank", paybill: null, verified: false, api: "generic" },
  { key: "access", name: "Access Bank Kenya", paybill: null, verified: false, api: "generic" },
  { key: "premier", name: "Premier Bank Kenya", paybill: null, verified: false, api: "generic" },
  { key: "dib", name: "Dubai Islamic Bank Kenya", paybill: null, verified: false, api: "generic" },
  { key: "gtbank", name: "Guaranty Trust Bank Kenya", paybill: null, verified: false, api: "generic" },
  { key: "citi", name: "Citibank Kenya", paybill: null, verified: false, api: "generic" },
  { key: "baroda", name: "Bank of Baroda Kenya", paybill: null, verified: false, api: "generic" },
  { key: "boi", name: "Bank of India Kenya", paybill: null, verified: false, api: "generic" },
  { key: "habib", name: "Habib Bank AG Zurich", paybill: null, verified: false, api: "generic" },
  { key: "mayfair", name: "Mayfair CIB Bank", paybill: null, verified: false, api: "generic" },
  { key: "middleeast", name: "Middle East Bank Kenya", paybill: null, verified: false, api: "generic" },
  { key: "moriental", name: "M-Oriental Bank", paybill: null, verified: false, api: "generic" },
  { key: "paramount", name: "Paramount Bank", paybill: null, verified: false, api: "generic" },
  { key: "dbk", name: "Development Bank of Kenya", paybill: null, verified: false, api: "generic" },
  { key: "postbank", name: "Postbank (KPOSB)", paybill: "200999", verified: false, api: "generic" },

  // ---- Microfinance banks ----
  { key: "kwft", name: "Kenya Women Microfinance Bank (KWFT)", paybill: "101200", verified: false, api: "generic", group: "microfinance" },
  { key: "smep", name: "SMEP Microfinance Bank", paybill: "777001", verified: false, api: "generic", group: "microfinance" },
  { key: "rafiki", name: "Rafiki Microfinance Bank", paybill: "802200", verified: false, api: "generic", group: "microfinance" },
  { key: "faulu", name: "Faulu Microfinance Bank", paybill: null, verified: false, api: "generic", group: "microfinance" },
];

/** The school's own M-Pesa paybill / till (Daraja). Not a bank, but configured the same way. */
const MPESA_CHANNEL = { key: "mpesa", name: "M-Pesa (school paybill / till)", api: "daraja" };

const BY_KEY = new Map(BANKS.map((b) => [b.key, b]));
const getBank = (key) => BY_KEY.get(String(key || "").toLowerCase()) || null;
const isBankKey = (key) => BY_KEY.has(String(key || "").toLowerCase());

module.exports = { BANKS, MPESA_CHANNEL, getBank, isBankKey };
