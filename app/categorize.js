// ============================================================================
// Deterministic keyword categorization - layer 1, always on, no model needed.
// Always-on, free, offline-tolerant. Gemma enrichment (Phase 3) layers on top.
//
// Order: user-specific rules (from category_rules table) win over the built-in
// default map. The app passes userRules in; this module stays pure/testable.
// ============================================================================

// Keys here are kept plain words/phrases ([A-Za-z0-9] and internal spaces
// only) for readability, not because matchesKeyword below requires it - it
// uses a lookaround, not \b, specifically so a keyword CAN safely start or
// end with a symbol if one is ever genuinely needed. Multi-word phrases
// ("taco bell") work as a single unit, matched only when both words appear
// together in that order.
const DEFAULT_RULES = {
  // Food
  chipotle: "Food", mcdonald: "Food", starbucks: "Food", coffee: "Food",
  // The possessive-s forms are SEPARATE keywords, not a matcher change.
  // Whole-word matching means "mcdonald" cannot match "MCDONALDS", which is
  // exactly how every bank and card statement writes it - so the keyword was
  // in this list from the start and had never once fired on a real import.
  // Same for Wendy's. Loosening the matcher to tolerate a trailing s would
  // fix these two and quietly weaken all 215 other keywords, so the plural
  // is spelled out instead.
  mcdonalds: "Food", wendys: "Food",
  // Bank descriptors, which are not how anyone types a merchant name but are
  // exactly what lands in an imported file. Verified against real statement
  // formats: Amazon posts as "AMZN Mktp US*...", Whole Foods as "WHOLEFDS",
  // and utilities as "PG&E WEB ONLINE PMT".
  amzn: "Shopping", wholefds: "Food", "pg&e": "Utilities", pge: "Utilities",
  lunch: "Food", dinner: "Food", breakfast: "Food", brunch: "Food",
  grubhub: "Food", doordash: "Food", ubereats: "Food", postmates: "Food",
  restaurant: "Food", groceries: "Food", grocery: "Food", wholefoods: "Food",
  trader: "Food", safeway: "Food", kroger: "Food", publix: "Food",
  albertsons: "Food", aldi: "Food", vons: "Food", ralphs: "Food",
  instacart: "Food", wendy: "Food", burgerking: "Food", tacobell: "Food",
  kfc: "Food", dominos: "Food", pizzahut: "Food", papajohn: "Food",
  chickfila: "Food", panera: "Food", dunkin: "Food", wingstop: "Food",
  popeyes: "Food", sushi: "Food", bakery: "Food", deli: "Food",
  diner: "Food", cafe: "Food", brewery: "Food", bagel: "Food",
  pizza: "Food", burger: "Food", taco: "Food", sandwich: "Food",
  takeout: "Food", fivebelow: "Food",
  // Transport
  uber: "Transport", lyft: "Transport", gas: "Transport", shell: "Transport",
  chevron: "Transport", metro: "Transport", transit: "Transport",
  parking: "Transport", flight: "Transport", airline: "Transport",
  exxon: "Transport", mobil: "Transport", arco: "Transport",
  marathon: "Transport", sunoco: "Transport", valero: "Transport",
  citgo: "Transport", texaco: "Transport", chargepoint: "Transport",
  evgo: "Transport", toll: "Transport", tolls: "Transport",
  taxi: "Transport", amtrak: "Transport", train: "Transport",
  hertz: "Transport", avis: "Transport", zipcar: "Transport",
  greyhound: "Transport", bart: "Transport", caltrain: "Transport",
  // Subscriptions
  netflix: "Subscriptions", spotify: "Subscriptions", youtube: "Subscriptions",
  hulu: "Subscriptions", disney: "Subscriptions", adobe: "Subscriptions",
  icloud: "Subscriptions", prime: "Subscriptions", "hbo": "Subscriptions",
  patreon: "Subscriptions", notion: "Subscriptions", gym: "Subscriptions",
  applemusic: "Subscriptions", appletv: "Subscriptions", peacock: "Subscriptions",
  paramount: "Subscriptions", crunchyroll: "Subscriptions", audible: "Subscriptions",
  kindle: "Subscriptions", dropbox: "Subscriptions", googleone: "Subscriptions",
  onedrive: "Subscriptions", canva: "Subscriptions", chatgpt: "Subscriptions",
  openai: "Subscriptions", claude: "Subscriptions", github: "Subscriptions",
  slack: "Subscriptions", zoom: "Subscriptions", linkedin: "Subscriptions",
  xbox: "Subscriptions", playstation: "Subscriptions", twitch: "Subscriptions",
  discord: "Subscriptions", planetfitness: "Subscriptions", equinox: "Subscriptions",
  peloton: "Subscriptions", masterclass: "Subscriptions", skillshare: "Subscriptions",
  coursera: "Subscriptions", headspace: "Subscriptions", calm: "Subscriptions",
  nytimes: "Subscriptions", wsj: "Subscriptions",
  // Shopping
  amazon: "Shopping", target: "Shopping", walmart: "Shopping",
  costco: "Shopping", bestbuy: "Shopping", ebay: "Shopping", etsy: "Shopping",
  ikea: "Shopping", homedepot: "Shopping", lowes: "Shopping", macys: "Shopping",
  nordstrom: "Shopping", tjmaxx: "Shopping", marshalls: "Shopping", ross: "Shopping",
  kohls: "Shopping", gap: "Shopping", oldnavy: "Shopping", zara: "Shopping",
  sephora: "Shopping", ulta: "Shopping", nike: "Shopping", adidas: "Shopping",
  wayfair: "Shopping", michaels: "Shopping", petco: "Shopping", petsmart: "Shopping",
  chewy: "Shopping",
  // Utilities / Housing
  electric: "Utilities", water: "Utilities", internet: "Utilities",
  comcast: "Utilities", verizon: "Utilities", att: "Utilities",
  rent: "Housing", mortgage: "Housing", pge: "Utilities", coned: "Utilities",
  xfinity: "Utilities", spectrum: "Utilities", tmobile: "Utilities",
  sprint: "Utilities", cricket: "Utilities", mintmobile: "Utilities",
  wifi: "Utilities", cable: "Utilities", sewer: "Utilities", hoa: "Housing",
  electricity: "Utilities", propane: "Utilities",
  // Health
  pharmacy: "Health", cvs: "Health", walgreens: "Health", doctor: "Health",
  dentist: "Health", dental: "Health", hospital: "Health", clinic: "Health",
  urgentcare: "Health", optometrist: "Health", vision: "Health",
  chiropractor: "Health", therapist: "Health", therapy: "Health",
  copay: "Health", prescription: "Health", riteaid: "Health",
  labcorp: "Health", orthodontist: "Health", vet: "Health", veterinary: "Health",
  // Entertainment (previously had zero default keywords at all)
  movie: "Entertainment", movies: "Entertainment", cinema: "Entertainment",
  amc: "Entertainment", regal: "Entertainment", theater: "Entertainment",
  theatre: "Entertainment", concert: "Entertainment", ticketmaster: "Entertainment",
  stubhub: "Entertainment", museum: "Entertainment", zoo: "Entertainment",
  aquarium: "Entertainment", sixflags: "Entertainment", bowling: "Entertainment",
  arcade: "Entertainment", golf: "Entertainment", karaoke: "Entertainment",
  comedy: "Entertainment", festival: "Entertainment",
};

// Escapes regex metacharacters in a keyword before it goes into a \b...\b
// pattern below - required for DEFAULT_RULES' own sake (a future keyword
// like "paramount+" would otherwise break the regex, not just mismatch),
// and non-negotiable for a user-learned keyword (learnKeyword, app.js),
// which comes from real typed text the app has no control over and could
// contain anything.
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Whole-word match, not "appears anywhere as a substring" - "att" (AT&T)
// used to match inside "attend", "battery", any word merely containing
// those three letters, which is the bug this replaces.
//
// Lookaround, not \b: \b requires an actual word/non-word TRANSITION on
// each side, which silently breaks for a keyword that itself starts or
// ends with a non-word character - "c++" would never satisfy a trailing
// \b even standing perfectly alone ("c++ conference"), since both the
// keyword's own last character and the following space are non-word, so
// there's no transition to match. Caught by testing a constructed
// metacharacter keyword, not by reasoning about \b in the abstract.
// (?<![a-z0-9]) / (?![a-z0-9]) instead assert something about the
// SURROUNDING text - "not a letter or digit" - regardless of what the
// keyword's own edges look like, which is what "stands alone" actually
// means here. DEFAULT_RULES' keys are still kept word-shaped (see its own
// header comment) for readability, not because this function requires it.
function matchesKeyword(text, kw) {
  if (!kw) return false;
  const escaped = escapeRegex(kw);
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i").test(text);
}

/**
 * @param {string} text  raw expense text (already includes merchant/desc)
 * @param {Object} [userRules]  map of keyword -> category from category_rules
 * @returns {string|null}  matched category, or null if nothing matched
 */
export function categorize(text, userRules = {}) {
  if (!text) return null;
  // User rules take precedence - a correction you've made should always
  // beat the built-in guess for the same word, which is also why it's
  // checked first rather than after.
  return matchRules(text, userRules) || matchRules(text, DEFAULT_RULES);
}

// The first of `rules` found in the text. On its own for bank.js, which puts
// the bank's own category between what the person taught the app and the
// built-in guesses.
export function matchRules(text, rules) {
  for (const [kw, cat] of Object.entries(rules || {})) {
    if (matchesKeyword(text, kw)) return cat;
  }
  return null;
}

// Words that say WHAT was bought, never WHERE. Every one is also a category
// keyword above, which is how "lunch" files an expense under Food, but none
// of them is a merchant.
const KIND_OF_PURCHASE = new Set([
  "coffee", "lunch", "dinner", "breakfast", "brunch", "restaurant", "groceries", "grocery",
  "sushi", "bakery", "deli", "diner", "cafe", "brewery", "bagel", "pizza", "burger", "taco",
  "sandwich", "takeout",
  "electric", "water", "internet", "wifi", "cable", "sewer", "electricity", "propane",
  "gas", "metro", "transit", "parking", "flight", "airline", "toll", "tolls", "taxi", "train",
  "gym", "rent", "mortgage", "hoa",
  "pharmacy", "doctor", "dentist", "dental", "hospital", "clinic", "urgentcare", "optometrist",
  "vision", "chiropractor", "therapist", "therapy", "copay", "prescription", "vet", "veterinary",
  "movie", "movies", "cinema", "theater", "theatre", "concert", "museum", "zoo", "aquarium",
  "bowling", "arcade", "golf", "karaoke", "comedy", "festival",
]);
const JOINING_WORDS = new Set(["at", "from", "for", "the", "a", "an", "and", "with", "to", "on", "in", "my", "of", "via"]);

/**
 * The merchant in a typed description: where the money went.
 *
 * It used to be the first word, so "lunch chipotle" was filed under the
 * merchant "lunch". That is the app's own headline example, and it matters
 * beyond the label: the Q&A's merchant questions ("how much have I spent at
 * Chipotle") match the stored merchant exactly, so they found nothing.
 *
 * In order: a word the rules already know as a place wins wherever it sits;
 * failing that, the first word that is not a kind of purchase or a joining
 * word; failing that, the first word, which is what "lunch" on its own has to
 * be. Punctuation is stripped from the edges, and a bare number is never a
 * merchant.
 * @param {string} desc       the description with the amount already removed
 * @param {object} userRules  keyword -> category the user has taught the app
 */
export function pickMerchant(desc, userRules = {}) {
  const words = String(desc || "").split(/\s+/)
    .map((w) => w.replace(/^[^A-Za-z0-9&]+|[^A-Za-z0-9&]+$/g, ""))
    .filter((w) => /[A-Za-z]/.test(w));
  if (!words.length) return null;
  const lower = words.map((w) => w.toLowerCase());
  const couldBeAPlace = (w) => !KIND_OF_PURCHASE.has(w) && !JOINING_WORDS.has(w);
  const known = lower.findIndex((w) => couldBeAPlace(w)
    && (Object.prototype.hasOwnProperty.call(DEFAULT_RULES, w) || Object.prototype.hasOwnProperty.call(userRules || {}, w)));
  if (known !== -1) return words[known];
  const first = lower.findIndex(couldBeAPlace);
  return words[first !== -1 ? first : 0];
}

/**
 * Very small free-text pre-parser, and the fallback whenever Gemma is unavailable.
 * Extracts a leading/embedded dollar amount and a payment-type hint.
 * Everything unparsed stays in raw_input for the user to confirm.
 * e.g. "$14 lunch chipotle debit" -> {amount:14, payment_type:'debit', rest:'lunch chipotle'}
 */
export function quickParse(text) {
  const out = { amount: null, payment_type: null, rest: text || "" };
  if (!text) return out;
  // Thousands separators are allowed, and stripped before parseFloat, which
  // stops at the first comma. Without this, "1,234.56 rent" matched just the
  // leading "1" and quietly logged a $1 expense instead of $1,234.56 - a real
  // money bug, and one csvImport.js's own parseAmount() already handled.
  const amtMatch = text.match(/\$?\s*(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/);
  if (amtMatch) out.amount = parseFloat(amtMatch[1].replace(/,/g, ""));
  const lower = text.toLowerCase();
  if (/\bcredit\b/.test(lower)) out.payment_type = "credit";
  else if (/\bdebit\b/.test(lower)) out.payment_type = "debit";
  else if (/\bcash\b/.test(lower)) out.payment_type = "cash";
  out.rest = text
    // Must match the amount pattern above, or the digits after a comma would
    // be left behind in the description ("234.56 rent").
    .replace(/\$?\s*(?:\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/, "")
    .replace(/\b(credit|debit|cash)\b/i, "")
    .trim();
  return out;
}

export const CATEGORIES = [
  "Food", "Transport", "Subscriptions", "Shopping",
  "Utilities", "Housing", "Health", "Entertainment", "Other",
];
