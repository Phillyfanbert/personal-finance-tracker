// ============================================================================
// Questions about what the app HOLDS rather than what was spent: accounts,
// debts, bills, pay, savings goals, budgets, investments, things owned, trips
// and net worth over time (2026-12-21, from "How many accounts do I have?"
// getting no answer).
//
// No model runs here, so it is instant and works with the home machine off.
// A question is reduced to a skeleton: what it names becomes @x, a field
// ("interest rate") becomes @rate and so on, dates become @date, and words
// that carry no meaning ("currently", "the") are dropped. The skeleton must
// then match one of the SHAPES below WORD FOR WORD. A word nobody accounted
// for ("joint", "except", "over $1,000") means no match and no answer from
// here, which is the same rule tier 1 keeps (see questionSkeleton, wiki.js)
// and for the same reason: answering the part that was understood is how a
// question gets a figure for a different question.
//
// Where a name could mean several records ("my Riverbank accounts") every one
// is answered BY NAME rather than one being picked, and every answer comes
// with a Counted line, so a reading that is not what was meant can be seen.
//
// Every figure arrives in `book`, built by app.js (qaBook()) from the same
// functions the pages draw from. Nothing here works out a balance itself.
//
// Pure by contract like the other logic modules: no DOM, no fetch.
// ============================================================================
import { formatMoney as money, monthName } from "./wiki.js";
import { readDates, runQuery, dayLabel } from "./qaReader.js";
import { localDateISO, localMonthKey } from "./dates.js";
import { advanceRenewal } from "./subscriptions.js";
import { advanceIncomeDate } from "./income.js";

const r2 = (n) => Math.round(n * 100) / 100;
const num = (v) => Number(v || 0);
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const listWords = (xs) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const capped = (xs, n = 15) => (xs.length > n ? `${xs.slice(0, n).join(", ")} and ${xs.length - n} more` : listWords(xs));
/** A sentence and its items: in the sentence when there are one or two, on lines of their own when there are more. */
const listed = (lead, items, after = "") => {
  const shown = items.length > 25 ? [...items.slice(0, 25), `and ${items.length - 25} more`] : items;
  return shown.length < 3 ? `${lead ? `${lead}: ` : ""}${shown.join("; ")}.${after ? ` ${after}` : ""}` : `${lead ? `${lead}:\n` : ""}${shown.map((x) => `• ${x}`).join("\n")}${after ? `\n${after}` : ""}`;
};
const signed = (v) => (r2(v) === 0 ? "level" : `${v > 0 ? "up" : "down"} ${money(Math.abs(v))}`);
const pctText = (v) => `${(Math.round(Math.abs(v) * 10) / 10).toFixed(1)}%`;
const qty = (v) => String(Math.round(num(v) * 1e6) / 1e6);
const sum = (xs, f) => r2(xs.reduce((s, x) => s + num(f(x)), 0));

// ---- What a question can be about -------------------------------------------

const CARD_TYPES = new Set(["credit_card", "charge_card", "secured_credit_card", "store_card", "medical_credit_card"]);
const LINE_TYPES = new Set(["personal_line_of_credit", "heloc", "overdraft_line", "bnpl"]);
const LOAN_TYPES = new Set(["loan", "personal_loan", "auto_loan", "mortgage", "home_equity_loan", "student_loan", "payday_loan", "title_loan", "credit_builder_loan", "retirement_plan_loan"]);
const DEPOSIT_TYPES = new Set(["bank", "savings", "money_market", "cash_management", "cd", "second_chance_checking"]);
const K401 = new Set(["traditional_401k", "roth_401k", "solo_401k", "retirement_employer"]);
const IRAS = new Set(["traditional_ira", "roth_ira", "sep_ira", "simple_ira", "rollover_inherited_ira", "ira"]);
const RETIREMENT = new Set([...K401, ...IRAS, "plan_403b", "plan_457b", "tsp", "pension"]);

const owed = (e) => e.side === "owed";
const holdsMoney = (e) => e.pool === "money" && !owed(e);
const type = (...ts) => (e) => e.pool === "money" && ts.includes(e.type);
const inSet = (s) => (e) => e.pool === "money" && s.has(e.type);
// Something typed in on its own can only be called Loan, Mortgage, Investment
// or Other, so its name is what says it is a car loan or a 401(k).
const VAGUE = new Set(["loan", "other", "investment"]);
const orNamed = (test, re, side) => (e) => test(e) || (e.pool === "money" && VAGUE.has(e.type) && e.side === side && re.test(e.label));

// Longest and most specific wording first: each is taken out of the question
// before the next is looked for. `one`/`many` are how the answer names it.
const KINDS = [
  ["bills", /\b(?:(?:bills|subscriptions)(?: ?\/ ?| and | or )(?:bills|subscriptions)|recurring (?:bills?|payments?|charges?|expenses?)|subscriptions?|bills?|memberships?)\b/, (e) => e.pool === "bills", "bill or subscription", "bills and subscriptions"],
  ["income", /\b(?:income sources?|sources? of income|jobs?|pay ?che(?:ck|que)s?|salary|salaries|wages?|annual income|yearly income)\b/, (e) => e.pool === "income", "source of regular pay", "sources of regular pay"],
  ["goals", /\b(?:(?:savings?|financial|money) goals?|goals?|sinking funds?)\b/, (e) => e.pool === "goals", "savings goal", "savings goals"],
  ["budgets", /\b(?:budgets?)\b/, (e) => e.pool === "budgets", "budget", "budgets"],
  ["trips", /\b(?:trips?|vacations?|holidays)\b/, (e) => e.pool === "trips", "trip", "trips"],
  ["tracked", /\b(?:(?:companies|stocks|tickers|symbols) (?:(?:do|am|are) )?i (?:am )?(?:track|follow|watch)(?:ing)?|tracked (?:companies|stocks)|watch ?list)\b/, (e) => e.pool === "tracked", "tracked company", "companies you track"],
  ["cards", /\b(?:credit cards?|store cards?|charge cards?|cards?)(?: (?:bills?|debts?))?\b/, orNamed(inSet(CARD_TYPES), /\b(?:card|visa|mastercard|amex)\b/i, "owed"), "credit card", "credit cards"],
  ["mortgage", /\b(?:mortgages?|home loans?|house loans?)(?: (?:debts?|loans?|bills?))?\b/, orNamed(type("mortgage", "home_equity_loan"), /\b(?:mortgage|home loan|house loan)\b/i, "owed"), "mortgage", "mortgages"],
  ["student", /\b(?:student|college|school) (?:loans?|debts?)(?: debts?)?\b/, orNamed(type("student_loan"), /\b(?:student|college|school|tuition)\b/i, "owed"), "student loan", "student loans"],
  ["auto", /\b(?:car|auto|vehicle) (?:loans?|debts?)(?: debts?)?\b|\bcar(?= payments?\b)/, orNamed(type("auto_loan"), /\b(?:car|auto|vehicle|truck)\b/i, "owed"), "car loan", "car loans"],
  ["personal", /\bpersonal loans?\b/, orNamed(type("personal_loan"), /\bpersonal\b/i, "owed"), "personal loan", "personal loans"],
  ["loans", /\bloans?(?: debts?)?\b/, inSet(LOAN_TYPES), "loan", "loans"],
  ["lines", /\b(?:lines? of credit|heloc)\b/, inSet(LINE_TYPES), "line of credit", "lines of credit"],
  ["debts", /\b(?:debts?|liabilit(?:y|ies)|(?:things?|everything|anything|everyone|who) (?:that )?i owe(?: money)?(?: on| to)?)\b/, (e) => e.pool === "money" && owed(e) && e.value > 0, "debt", "debts"],
  ["roth", /\broth iras?\b/, orNamed(type("roth_ira"), /\broth ira\b/i, "has"), "Roth IRA", "Roth IRAs"],
  ["iras", /\b(?:traditional |sep |simple )?iras?\b/, orNamed(inSet(IRAS), /\bira\b/i, "has"), "IRA", "IRAs"],
  ["k401", /\b401ks?\b/, orNamed(inSet(K401), /\b401 ?\(?k/i, "has"), "401(k)", "401(k)s"],
  ["hsa", /\b(?:hsas?|health savings accounts?)\b/, type("hsa"), "HSA", "HSAs"],
  ["retirement", /\bretirement(?: (?:accounts?|savings|funds?|plans?|money))?\b/, orNamed(inSet(RETIREMENT), /\b(?:retirement|pension|ira|401 ?\(?k)/i, "has"), "retirement account", "retirement accounts"],
  ["crypto", /\bcrypto(?:currenc(?:y|ies))?\b/, orNamed(type("crypto"), /\b(?:crypto|bitcoin|ethereum|btc|eth)\b/i, "has"), "crypto account", "crypto accounts"],
  ["brokerage", /\bbrokerages?(?: accounts?)?\b/, type("brokerage"), "brokerage account", "brokerage accounts"],
  ["investAccounts", /\b(?:investment|investing) accounts?\b/, (e) => e.pool === "money" && !!e.investment, "investment account", "investment accounts"],
  ["portfolio", /\b(?:(?:investment |stock )?portfolio|investments)\b/, (e) => e.pool === "holdings", "investment", "investments"],
  ["holdings", /\b(?:stocks?|holdings?|positions?|securities|investment)\b/, (e) => e.pool === "holdings", "holding", "holdings"],
  ["checking", /\b(?:(?:checking|debit) accounts?|checking)\b/, type("bank", "second_chance_checking"), "checking account", "checking accounts"],
  ["savings", /\bsavings(?: accounts?)?\b/, type("savings", "money_market"), "savings account", "savings accounts"],
  ["cds", /\b(?:cds?|certificates? of deposit)\b/, type("cd"), "certificate of deposit", "certificates of deposit"],
  ["bank", /\b(?:bank accounts?|deposit accounts?|(?<=\bin (?:the )?)bank)\b/, inSet(DEPOSIT_TYPES), "bank account", "bank accounts"],
  ["credit", /\bcredit accounts?\b/, (e) => e.pool === "money" && (CARD_TYPES.has(e.type) || LINE_TYPES.has(e.type)), "credit account", "credit accounts"],
  ["accounts", /\b(?:(?:financial |money )?accounts?)\b/, (e) => e.pool === "money" && e.isAccount, "account", "accounts"],
  ["cash", /\bcash\b/, type("cash"), "Cash account", "Cash account"],
  ["cars", /\b(?:cars?|vehicles?)\b/, orNamed(type("vehicle"), /\b(?:car|truck|van|motorcycle|vehicle)\b/i, "has"), "vehicle", "vehicles"],
  ["homes", /\b(?:houses?|homes?|propert(?:y|ies)|real estate)\b/, orNamed(type("property"), /\b(?:house|home|condo|apartment|land)\b/i, "has"), "property", "properties"],
  ["assets", /\b(?:assets?|(?:things?|stuff|everything|anything) (?:that )?(?:i|do i) own|possessions)\b/, holdsMoney, "thing you own", "things you own"],
  ["banks", /\b(?:banks|institutions)\b/, (e) => e.pool === "money" && !!e.bank, "bank", "banks"],
];

const OWED_KINDS = new Set(["cards", "mortgage", "student", "auto", "personal", "lines", "loans"]);
const SPECIFIC = new Set([...OWED_KINDS, "roth", "iras", "k401", "retirement", "crypto", "brokerage", "cars", "homes"]);
const KIND_POOL = { bills: "bills", income: "income", goals: "goals", budgets: "budgets", trips: "trips", tracked: "tracked", portfolio: "holdings", holdings: "holdings" };

// Words that say what kind of record a name belongs to: "Northstar card" is a
// card, whatever else is called Northstar.
const TAIL = [
  [/^(?:credit cards?|cards?|visa|mastercard)$/, inSet(CARD_TYPES)],
  [/^credit$/, (e) => e.pool === "money" && owed(e)],
  [/^checking$/, type("bank", "second_chance_checking")],
  [/^savings$/, type("savings", "money_market")],
  [/^accounts?$/, (e) => e.pool === "money"],
  [/^mortgage$/, type("mortgage", "home_equity_loan")],
  [/^loans?$/, inSet(LOAN_TYPES)],
  [/^(?:stocks?|shares?|holdings?|position)$/, (e) => e.pool === "holdings" || e.pool === "tracked"],
  [/^(?:subscriptions?|bills?|memberships?|plan)$/, (e) => e.pool === "bills"],
  [/^(?:goals?|fund)$/, (e) => e.pool === "goals"],
  [/^(?:jobs?|salary|pay ?che(?:ck|que)s?|wages?)$/, (e) => e.pool === "income"],
  [/^budgets?$/, (e) => e.pool === "budgets"],
];
const TAIL_RE = "credit cards?|cards?|visa|mastercard|credit|checking|savings|accounts?|mortgage|loans?|stocks?|shares?|holdings?|position|subscriptions?|bills?|memberships?|plan|goals?|fund|jobs?|salary|pay ?che(?:ck|que)s?|wages?|budgets?";
// Words in a name that say nothing about which record it is.
const GENERIC = new Set(("bank card cards credit debit account accounts checking savings saving loan loans mortgage the and for cash fund goal plan stock stocks shares inc corp company companies money market new old big car auto house home student personal ira roth 401k traditional brokerage investment investments trip monthly weekly bill bills job pay paycheck salary income budget emergency vacation insurance general other my our one two first second main everyday "
  + "certificate deposit line equity management health brokerage retirement pension custodial treasury annuity store charge secured medical prepaid payroll digital wallet currency crypto property vehicle union rate rent work food transport transportation subscriptions subscription shopping utilities utility housing health entertainment").split(" "));
// Tickers that are also words, taken only when typed in capitals.
const WORDY = new Set("a all am an and any are at be can car cost do for go has have how i in is it low ma me my new now of on one open or out pay real see so the to up us v was well who you".split(" "));

// Fields a question can ask for, and the token each becomes.
const FIELD_WORDS = [
  [/\bcredit (?:score|rating|report)s?\b|\bfico(?: score)?\b/g, "@score"],
  [/\bnet ?worth\b/g, "@nw"],
  [/\b(?:end|close) of(?= @?(?:last |this )?(?:month|year|january|february|march|april|may|june|july|august|september|october|november|december|20\d\d)\b)/g, ""],
  [/\bsafe[- ]to[- ]spend\b/g, "@safe"],
  [/\b(?:contribution|contributions) (?:limits?|room|space)\b/g, "@room"],
  [/\b(?:interest rates?|rates? of interest|aprs?|apys?)\b/g, "@rate"],
  [/\b(?:credit |card )?(?:utili[sz]ation|usage)(?: rate| ratio| percentage)?\b/g, "@util"],
  [/\b(?:available credit|credit available|remaining credit)\b/g, "@avail"],
  [/\b(?:credit limits?|credit lines?(?! of))\b/g, "@limit"],
  [/\b(?:minimum|min|smallest)(?: allowed| monthly)? (?:payments?|amounts?)(?: due)?\b|\bminimums?(?: due)?\b/g, "@min"],
  [/\bstatement (?:closing |close )?(?:dates?|days?)\b|\bclosing dates?\b/g, "@stmt"],
  [/\bpay ?off dates?\b/g, "@payoff"],
  [/\b(?:payment )?due dates?\b|\brenewal dates?\b/g, "@due"],
  [/\bmaturity dates?\b/g, "@matur"],
  [/\bsavings rates?\b/g, "@savingsrate"],
  [/(?<![@\w])rates?\b/g, "@rate"],
  [/\b(?:cost basis|average cost)\b/g, "@basis"],
  [/\b(?:(?:share|stock|current|market|live) )?prices?\b/g, "@price"],
  [/\bbalances?\b/g, "@bal"],
  [/\b(?:asset |portfolio |investment )?(?:allocations?|mix)\b/g, "@alloc"],
  [/\bpay ?days?\b/g, "@payday"],
  [/\b(?:a|per|each|every) month\b|\bmonthly\b/g, "@pm"],
  [/\b(?:a|per|each|every) year\b|\byearly\b|\bannually\b|\bannual\b/g, "@py"],
];

const POLITE = /^(?:(?:please|hey|hi|ok|okay|so|and|also) )*(?:(?:can|could|would) you )?(?:please )?(?:(?:i (?:want|need|would like) to (?:know|see)|do you know|remind me(?: of)?|let me know|tell me|show me|give me|can i see)(?: (?:about|a list of))? )?/;
const HAVE = /\b(?:do i (?:currently |actually |really |still )?(?:own|hold|got|keep|use)|have i got|i have got|am i holding|have i(?= (?:in|at|on|with|altogether|total)\b)|(?<!do |did |have )i (?:have|own|hold)|are there)\b/g;
// Words that change nothing about what is asked. Anything NOT here that a
// shape does not name stops the question, so be sure before adding one:
// "joint", "closed" and "inactive" are qualifiers, not filler.
const FILLER = /\b(?:and what (?:are|is) (?:they|it)|set up(?= *$)|(?:kinds?|types?|sorts?) of|if i add(?: up)?|added up|for me|right now|at the moment|at present|as of (?:now|today)|in total|in all|all together|altogether|overall|to my name|the|my|a|an|of|please|currently|now|actually|exactly|really|just|different|separate|distinct|open|active|current|total|sum|combined|on hand|all|both|own|still|personal|total amount|amount)\b/g;

/** The question in one plain spelling. */
function plain(question) {
  return ` ${String(question || "").replace(/[\u2018\u2019`]/g, "'").toLowerCase()
    .replace(/\b(401|403|457) ?\(?([kb])\)?/g, "$1$2").replace(/&/g, " and ")
    .replace(/\bwhat'?s\b/g, "what is").replace(/\b(where|when|who|how|there)'?s\b/g, "$1 is").replace(/\bwhat're\b/g, "what are")
    .replace(/\bi've\b/g, "i have").replace(/\bi'm\b/g, "i am").replace(/\bi'll\b/g, "i will")
    .replace(/[?!;:"()]/g, " ").replace(/\.(?!\d)/g, " ").replace(/,(?!\d{3})/g, " , ").replace(/\s+/g, " ")} `;
}

/** Every record, one shape: which pool it is in, what to call it, its figures. */
function entities(book) {
  return [
    ...(book.money || []).map((e) => ({ ...e, pool: "money" })),
    ...(book.bills || []).map((e) => ({ ...e, pool: "bills" })),
    ...(book.income || []).map((e) => ({ ...e, pool: "income" })),
    ...(book.goals || []).map((e) => ({ ...e, label: e.name, pool: "goals" })),
    ...(book.budgets || []).map((e) => ({ ...e, label: e.category, pool: "budgets" })),
    ...(book.holdings || []).map((e) => ({ ...e, pool: "holdings" })),
    ...(book.trips || []).map((e) => ({ ...e, label: e.name, pool: "trips" })),
    ...(book.tracked || []).map((e) => ({ ...e, label: e.company ? `${e.company} (${e.symbol})` : e.symbol, pool: "tracked" })),
  ];
}
const wordsOf = (s) => String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** Names a record can be called by, longest first when matched. */
function namesOf(e) {
  if (e.pool === "holdings" || e.pool === "tracked") return [e.company, e.company && e.symbol ? `${e.company} (${e.symbol})` : null];
  return [e.label, e.alias];
}
function strongWords(e) {
  if (e.pool === "tracked") return [];
  const from = e.pool === "holdings" ? e.company : `${e.label || ""} ${e.bank || ""} ${e.alias || ""}`;
  return [...new Set(wordsOf(from).filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !GENERIC.has(w) && !vocabulary().has(w)))];
}

/**
 * The skeleton of a question and what each @x in it stands for, or null when
 * its dates cannot be read. A name no record matches is left where it is, and
 * a word left over is what stops a shape matching.
 */
export function readRecords(question, book, { today = new Date() } = {}) {
  const raw = String(question || "");
  const all = entities(book);
  // A company both owned and tracked is one thing here: the holding.
  const owns = new Set(all.filter((e) => e.pool === "holdings").map((e) => e.symbol));
  const called = all.filter((e) => e.pool !== "tracked" || !owns.has(e.symbol));
  let t = plain(raw);
  const xs = [];
  const put = (x) => { xs.push(x); return ` @x${xs.length - 1} `; };

  // Tickers, before case is lost: "V" is Visa only when typed as V.
  for (const sym of new Set(all.filter((e) => e.pool === "holdings").map((e) => e.symbol))) {
    const low = sym.toLowerCase();
    const typed = new RegExp(`(?<![A-Za-z0-9])${escRe(sym)}(?![A-Za-z0-9])`).test(raw);
    if (!typed && (low.length < 3 || WORDY.has(low))) continue;
    t = t.replace(new RegExp(`(?<![a-z0-9@])${escRe(low)}(?:'s)?(?: (?:stocks?|shares?|holdings?|position))?(?![a-z0-9])`, "g"),
      () => put({ named: true, set: all.filter((e) => e.pool === "holdings" && e.symbol === sym) }));
  }

  // Whole names, longest first, unless the name is only a kind of thing
  // ("Savings"), which the kinds below read with everything else of that kind.
  const isKindWord = (n) => KINDS.some(([, re]) => new RegExp(`^(?:${re.source})$`).test(n));
  const full = new Map();
  // A category is only a budget when the question is about budgets.
  const budgeting = /\bbudget/.test(t);
  for (const e of called) for (const n of e.pool === "budgets" && !budgeting ? [] : namesOf(e)) {
    const key = plain(n || "").trim();
    if (key.length < 3 || isKindWord(key)) continue;
    full.set(key, [...(full.get(key) || []), e]);
  }
  for (const [name, set] of [...full].sort((a, b) => b[0].length - a[0].length)) {
    t = t.replace(new RegExp(`(?<![a-z0-9@])${escRe(name)}(?:'s)?((?: (?:${TAIL_RE}))*)(?![a-z0-9])`, "g"), (m, tail) => {
      const kept = narrow(set, tail);
      return kept.length ? put({ named: true, set: kept }) : m;
    });
  }

  // A goal called "Car" is only meant when the question is about saving.
  if (/\b(?:sav(?:e|ed|ing|ings)|goals?|fund(?:ed)?|need for|put (?:away|aside)|set aside|on track)\b/.test(t)) {
    for (const g of all.filter((e) => e.pool === "goals")) {
      const n = plain(g.label).trim();
      if (n.length >= 3 && isKindWord(n) && n !== "savings") t = t.replace(new RegExp(`(?<![a-z0-9@])(?:new )?${escRe(n)}(?: (?:goal|fund))?(?![a-z0-9])`, "g"), () => put({ named: true, set: [g] }));
    }
  }
  t = t.replace(/\btake[- ]home (?:pay|income|salary)\b/g, "salary").replace(/\b(?:bring|take|taking|bringing) home\b/g, "make").replace(/\b((?:credit |store |charge )?card|mortgage|loan) bills?\b/g, "$1").replace(/\b(?:who do i bank with|(?:what|which) banks? (?:do i use|am i with|do i have))\b/g, "what banks")
    .replace(/\b(?:at |from |since )?(?:the )?(?:start|beginning) of (?:the|this) year\b/g, (m) => `${/since|from/.test(m) ? "since" : "on"} 1 january ${today.getFullYear()}`);
  for (const [re, tok] of FIELD_WORDS) t = t.replace(re, ` ${tok} `);

  // Part of a name plus what it is: "Northstar card", "Riverbank accounts".
  const strong = new Map();
  for (const e of all) for (const w of strongWords(e)) strong.set(w, [...(strong.get(w) || []), e]);
  if (strong.size) {
    const any = [...strong.keys()].sort((a, b) => b.length - a.length).map(escRe).join("|");
    t = t.replace(new RegExp(`(?<![a-z0-9@])((?:(?:${any})(?:'s)? ?)+)((?:(?:${TAIL_RE})(?:'s)? ?)*)(?![a-z0-9])`, "g"), (m, named, tail) => {
      const said = wordsOf(named.replace(/'s\b/g, ""));
      const score = (e) => said.filter((w) => strongWords(e).includes(w)).length;
      const pool = all.filter((e) => score(e) === said.length);
      const kept = narrow(pool, tail);
      if (!kept.length) return m;
      return put({ named: true, set: kept, bank: kept.every((e) => e.bank && said.every((w) => wordsOf(e.bank).includes(w))) ? kept[0].bank : null });
    });
  }

  // Dates, forward when the question is about what is due.
  const future = /\b(?:due|coming up|upcoming|renew\w*|bills?|next)\b|@due/.test(t);
  const dates = readDates(t, { today, future });
  if (dates.reason) return null;
  t = dates.text.replace(/#+/g, " @date ");

  const owing = /\b(?:owe|owed|paid off|pay(?:ing)? off|interest|payments?)\b|@rate|@min|@payoff/.test(t);
  for (const [key, re, test, one, many] of KINDS) {
    // "What do I owe on the car" is about its loan, not what it is worth.
    const loan = owing && { cars: "auto", homes: "mortgage" }[key];
    const k = loan ? KINDS.find((o) => o[0] === loan) : [key, re, test, one, many];
    const set = all.filter(k[2]);
    // Nothing of that kind may only mean it was entered without saying so.
    const vague = set.length || !SPECIFIC.has(k[0]) ? [] : all.filter((e) => e.pool === "money" && VAGUE.has(e.type) && owed(e) === OWED_KINDS.has(k[0]));
    // A bill can carry the same name as the kind: a bill called "Mortgage".
    const bills = all.filter((e) => e.pool === "bills" && new RegExp(`^(?:${re.source})$`).test(plain(e.label).trim()));
    t = t.replace(new RegExp(re.source, "g"), () => put({ key: k[0], set, one: k[3], many: k[4], vague, bills }));
  }

  t = t.replace(HAVE, "do i have").replace(/\s+/g, " ").trim().replace(POLITE, "").replace(FILLER, " ").replace(/'s\b/g, "").replace(/\s+/g, " ").trim();

  // "checking and savings" is one thing asked about; "accounts at Riverbank"
  // is the accounts that are at Riverbank.
  const order = [];
  const join = (a, b) => ({ set: [...new Set([...a.set, ...b.set])], union: true, named: a.named && b.named, many: `${nameX(a)} and ${nameX(b)}`, one: `${nameX(a)} and ${nameX(b)}` });
  t = t.replace(/@x(\d+)(?:(?: ,| and| or| plus| , and)+ @x(\d+))+/g, (m) => {
    const ids = [...m.matchAll(/@x(\d+)/g)].map((g) => xs[+g[1]]);
    return put(ids.reduce(join)).trim();
  });
  // "over budget on food" is about the food budget.
  t = t.replace(/@x(\d+) (?:for|on|in|at) @x(\d+)/g, (m, a, b) => (xs[+a].key === "budgets" && xs[+b].named && xs[+b].set.every((e) => e.pool === "budgets") ? `@x${b}` : m));
  // "my debts except the mortgage" is the first set without the second.
  t = t.replace(/@x(\d+)(?: do i have)? (?:besides|except(?: for)?|excluding|not counting|not including|other than|apart from|aside from|without|minus) @x(\d+)/g, (m, a, b) => {
    const A = xs[+a]; const B = xs[+b];
    if (!A.key || !B.set.length || !B.set.every((e) => A.set.includes(e))) return m;
    return `${put({ ...A, set: A.set.filter((e) => !B.set.includes(e)), many: `${A.many} besides ${nameX(B)}`, one: `${A.one} besides ${nameX(B)}` }).trim()}${/do i have/.test(m) ? " do i have" : ""}`;
  });
  let empty = false;
  t = t.replace(/@x(\d+)(?: do i have)? (?:at|with|from|in|through) @x(\d+)(?: do i have)?/g, (m, a, b) => {
    const A = xs[+a]; const B = xs[+b];
    if (!A.key || !B.bank || !A.set.every((e) => e.pool === "money")) return m;
    const set = A.set.filter((e) => B.set.includes(e));
    if (!set.length) { empty = true; return m; }
    return `${put({ ...A, set, many: `${A.many} at ${B.bank}`, one: `${A.one} at ${B.bank}` }).trim()}${/do i have/.test(m) ? " do i have" : ""}`;
  });
  if (empty) return null;
  t = t.replace(/@x(\d+)/g, (m, i) => { order.push(xs[+i]); return "@x"; }).replace(/ ,/g, "").replace(/\s+/g, " ").trim();
  return { skeleton: t, xs: order, spans: dates.spans };
}

/** A set cut down to what the words after its name say it is. */
function narrow(set, tail) {
  let out = set;
  const words = String(tail || "").trim().match(new RegExp(`(?:${TAIL_RE})(?![a-z0-9])`, "g")) || [];
  for (const w of words) {
    const rule = TAIL.find(([re]) => re.test(w));
    if (rule) out = out.filter(rule[1]);
  }
  return out;
}
const nameX = (x) => (x.key ? (x.set.length === 1 && x.key !== "accounts" && !x.many.startsWith("things") ? x.one : x.many) : x.union ? x.many : capped(x.set.map((e) => e.label), 4));

// ---- Fields -------------------------------------------------------------------

/** The next day a bill or pay day lands, stepping a date nobody moved on. */
function nextOn(date, step, t0) {
  let d = date; let guard = 0;
  while (d && d < t0 && guard++ < 2000) { const n = step(d); if (!n || n === d) return null; d = n; }
  return d || null;
}
export const nextBillDate = (b, t0) => (b.next ? nextOn(b.next, (d) => advanceRenewal(d, b.cycle), t0) : null);
export const nextPayDate = (s, t0) => (s.next ? nextOn(s.next, (d) => advanceIncomeDate(d, s.cadence, s.day1, s.day2), t0) : null);

/** The next time a day of the month comes round, today included. */
export function nextDayOfMonth(day, today = new Date()) {
  if (!day) return null;
  const at = (y, m) => new Date(y, m, Math.min(day, new Date(y, m + 1, 0).getDate()));
  const here = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const d = at(here.getFullYear(), here.getMonth());
  return localDateISO(d >= here ? d : at(here.getFullYear(), here.getMonth() + 1));
}

const CYCLE = { monthly: "a month", quarterly: "every 3 months", semiannual: "every 6 months", annual: "a year", other: "each time" };
const CADENCE = { weekly: "every week", biweekly: "every 2 weeks", semimonthly: "twice a month", monthly: "a month", annual: "a year", one_time: "once" };
const billCost = (b) => `${money(b.amount)} ${CYCLE[b.cycle] || "each time"}`;

const FIELDS = {
  rate: { noun: "interest rate", nouns: "interest rates", on: (e) => e.pool === "money" && (owed(e) || e.earns), of: (e) => (e.rate != null && (num(e.rate) > 0 || owed(e)) ? num(e.rate) : null),
    say: (v) => `${v}%`, line: (e, v) => `${e.label} ${owed(e) ? "charges" : "pays"} ${v}% a year.` },
  limit: { noun: "credit limit", nouns: "credit limits", on: (e) => e.pool === "money" && e.hasLimit, of: (e) => (num(e.limit) > 0 ? num(e.limit) : null), adds: true,
    say: money, line: (e, v) => `${e.label} has a ${e.limitNoun || "credit limit"} of ${money(v)}.` },
  avail: { noun: "credit limit", nouns: "credit left to use", on: (e) => e.pool === "money" && e.hasLimit, of: (e) => (num(e.limit) > 0 ? r2(e.limit - e.value) : null), adds: true,
    say: (v) => (v < 0 ? `${money(-v)} over its limit` : money(v)), line: (e, v) => (v < 0 ? `${e.label} is ${money(-v)} over its ${money(e.limit)} limit.` : `You have ${money(v)} left to use on ${e.label}, out of ${money(e.limit)}.`) },
  util: { noun: "credit limit", nouns: "credit used", on: (e) => e.pool === "money" && e.hasLimit, of: (e) => (num(e.limit) > 0 ? (e.value / e.limit) * 100 : null),
    say: (v) => pctText(v), line: (e, v) => `You are using ${pctText(v)} of the limit on ${e.label}: ${money(e.value)} of ${money(e.limit)}.` },
  min: { noun: "minimum payment", nouns: "minimum payments", on: (e) => e.pool === "money" && owed(e), of: (e) => (num(e.minimum) > 0 ? num(e.minimum) : null), adds: true,
    say: money, line: (e, v) => `The minimum payment on ${e.label} is ${money(v)} a month.` },
  stmt: { noun: "statement day", nouns: "statement days", on: (e) => e.pool === "money" && owed(e), of: (e) => e.statementDay || null,
    say: (v) => `day ${v} of the month`, line: (e, v) => `The ${e.label} statement closes on day ${v} of each month.` },
  matur: { noun: "maturity date", nouns: "maturity dates", on: (e) => e.pool === "money" && e.type === "cd", of: (e) => e.maturity || null,
    say: dayLabel, line: (e, v) => `${e.label} matures on ${dayLabel(v)}.` },
  basis: { noun: "cost", nouns: "costs", on: (e) => e.pool === "holdings", of: (e) => e.cost, adds: true,
    say: money, line: (e, v) => `You paid ${money(v)} for ${qty(e.quantity)} ${shares(e.quantity)} of ${e.label}${e.quantity ? `, ${money(r2(v / e.quantity))} each on average` : ""}.` },
  price: { noun: "live price", nouns: "prices", on: (e) => e.pool === "holdings" || e.pool === "tracked", of: (e) => e.price,
    say: money, line: (e, v) => `${e.label} was last priced at ${money(v)} a share.` },
};
const shares = (n) => (num(n) === 1 ? "share" : "shares");
const verb = (n, one, many) => (n === 1 ? one : many);

/** One field of everything in a set, each by name, with a total where one means something. */
function fieldOf(key, x, all) {
  const f = FIELDS[key];
  const base = x ? x.set : all;
  const set = base.filter(f.on);
  if (!set.length) return x && !x.set.length ? nothing(x) : null;
  const got = set.map((e) => ({ e, v: f.of(e) })).filter((r) => r.v != null);
  const counted = `The ${set.length === 1 ? f.noun : f.nouns} recorded for ${capped(set.map((e) => e.label), 6)}.`;
  const none = set.filter((e) => f.of(e) == null).map((e) => e.label);
  if (!got.length) return { answer: `No ${f.noun} is recorded for ${capped(none, 6)}.`, counted };
  const missing = none.length ? `No ${f.noun} is recorded for ${capped(none, 6)}.` : "";
  if (got.length === 1) return { answer: `${f.line(got[0].e, got[0].v)} ${missing}`.trim(), counted };
  const total = key === "util" ? `Together that is ${pctText((sum(got, (r) => r.e.value) / sum(got, (r) => r.e.limit)) * 100)}, ${money(sum(got, (r) => r.e.value))} of ${money(sum(got, (r) => r.e.limit))}.`
    : f.adds ? `${money(sum(got, (r) => r.v))} in total.` : "";
  return { answer: listed("", got.map((r) => `${r.e.label}: ${f.say(r.v)}`), `${total} ${missing}`.trim()), counted };
}
// Parts of one answer: on separate lines once any of them is a list.
const joined = (parts) => { const p = parts.filter(Boolean); return p.join(p.some((x) => x.includes("\n")) ? "\n" : " "); };
const nothing = (x) => ({ answer: `You have no ${x.many || "records like that"} recorded.${x.vague?.length ? ` Recorded without saying what kind: ${x.vague.map((e) => `${e.label} (${money(e.value)}${owed(e) ? " owed" : ""})`).join("; ")}.` : ""}`, counted: `Your ${x.many || "records"} in the app.` });

/** What a set is worth, or what is owed on it, each by name and added up. */
function valueOf(x, { only = null } = {}) {
  if (!x.set.length) return nothing(x);
  const hold = x.set.filter((e) => e.pool === "holdings");
  if (hold.length === x.set.length) return holdingValue(x, hold);
  if (!x.set.every((e) => e.pool === "money")) return null;
  const has = x.set.filter((e) => !owed(e)); const owe = x.set.filter(owed);
  const useHas = only !== "owed" ? has : []; const useOwe = only !== "has" ? owe : [];
  if (!useHas.length && !useOwe.length) return null;
  const parts = [];
  const each = (rows) => rows.map((e) => `${e.label} ${money(e.value)}`);
  if (useHas.length === 1) parts.push(useHas[0].isAccount ? `Your ${useHas[0].label} balance is ${money(useHas[0].value)}.` : `${useHas[0].label} is recorded at ${money(useHas[0].value)}.`);
  else if (useHas.length) parts.push(listed(`You have ${money(sum(useHas, (e) => e.value))} across ${useHas.length} ${useHas.every((e) => e.isAccount) ? "accounts" : "items"}`, each(useHas)));
  if (useOwe.length === 1) parts.push(`You owe ${money(useOwe[0].value)} on ${useOwe[0].label}.`);
  else if (useOwe.length) parts.push(listed(`You owe ${money(sum(useOwe, (e) => e.value))} across ${useOwe.length}`, each(useOwe)));
  return { answer: joined(parts), counted: `What ${capped([...useHas, ...useOwe].map((e) => e.label), 8)} ${verb(useHas.length + useOwe.length, "holds", "hold")} now, as the app has ${verb(useHas.length + useOwe.length, "it", "them")}.` };
}

function holdingValue(x, rows) {
  const one = rows.length === 1 || new Set(rows.map((e) => e.symbol)).size === 1;
  const counted = `${one ? rows[0].label : "Your holdings"} as the Investments page has ${one ? "it" : "them"} now.`;
  if (one) {
    const n = rows.reduce((s, e) => s + num(e.quantity), 0);
    return { answer: `You have ${qty(n)} ${shares(n)} of ${rows[0].label}, worth ${money(sum(rows, (e) => e.value))}${rows[0].price != null ? ` at ${money(rows[0].price)} each` : ""}.`, counted };
  }
  return { answer: listed(`Your holdings are worth ${money(sum(rows, (e) => e.value))}`, rows.map((e) => `${e.label} ${money(e.value)}`)), counted };
}

function gainOf(rows, period) {
  const label = rows[0].label; const one = new Set(rows.map((e) => e.symbol)).size === 1;
  const day = rows.filter((e) => e.dayChange != null); const priced = rows.filter((e) => e.gain != null);
  const parts = [];
  if (period !== "today") {
    if (!priced.length) return { answer: `No cost is recorded for ${one ? label : "those holdings"}, so there is no gain or loss to show.`, counted: `${one ? label : "Those holdings"} against what they cost.` };
    const g = sum(priced, (e) => e.gain); const c = sum(priced, (e) => e.cost);
    parts.push(`${one ? `${label} is` : "They are"} ${signed(g)}${c ? ` (${pctText((g / c) * 100)})` : ""} on the ${money(c)} you paid.`);
  }
  if (day.length) parts.push(`${period === "today" ? (one ? `${label} is` : "They are") : "On the last trading day it was"} ${signed(sum(day, (e) => e.dayChange))}${period === "today" ? " on the last trading day" : ""}.`);
  else if (period === "today") return { answer: `There is no change recorded yet for ${one ? label : "those holdings"} on the last trading day.`, counted: `${label} on the last trading day.` };
  return { answer: parts.join(" "), counted: `${one ? label : "Those holdings"} now against what ${one ? "it" : "they"} cost, as the Investments page works it out.` };
}

function tripsIn(x, spans) {
  if (!spans.length) return listOf(x);
  if (spans.length > 1) return null;
  const s = spans[0]; const set = x.set.filter((t) => t.start && t.start <= s.to && (t.end || t.start) >= s.from);
  return set.length ? { ...listOf({ ...x, set }), counted: `Trips with days in ${s.label}.` } : { answer: `No trip has days in ${s.label}.`, counted: "Your trips and their dates." };
}
function listOf(x) {
  if (!x.set.length) return nothing(x);
  const p = x.set[0].pool; const n = x.set.length;
  const counted = `Your ${x.many || "records"} in the app now.`;
  if (x.key === "banks") {
    const banks = [...new Set(x.set.map((e) => e.bank))];
    return { answer: `You use ${banks.length} ${verb(banks.length, "bank", "banks")}: ${capped(banks)}.`, counted: "The bank names on your accounts." };
  }
  const line = {
    money: (e) => `${e.label} (${owed(e) ? `${money(e.value)} owed` : money(e.value)})`,
    bills: (b) => `${b.label} ${billCost(b)}`,
    income: (i) => `${i.label}, ${money(i.amount)} ${CADENCE[i.cadence] || ""}`.trim(),
    goals: (g) => `${g.label}, ${money(g.saved)} of ${money(g.target)}`,
    budgets: (b) => `${b.label} ${money(b.limit)} a month`,
    holdings: (h) => `${h.label}, ${qty(h.quantity)} ${shares(h.quantity)} worth ${money(h.value)}`,
    trips: (t) => `${t.label} (${t.range})`,
  }[p];
  if (!x.set.every((e) => e.pool === p)) return null;
  if (p === "tracked") return { answer: `You track ${n} ${verb(n, "company", "companies")}: ${capped(x.set.map((e) => e.label), 60)}.`, counted };
  const noun = p === "holdings" ? verb(n, "holding", "holdings") : verb(n, x.one, x.many);
  return { answer: listed(`You have ${n} ${noun}`, x.set.map(line)), counted: x.key === "accounts" ? "Every account in the app now, investment accounts included, archived ones left out." : counted };
}

function goalLine(g) {
  const when = g.complete ? "It is fully saved."
    : g.overdue ? `It was needed by ${dayLabel(g.targetDate)}, and ${money(g.remaining)} is still short.`
      : g.monthlyNeeded != null && g.monthsLeft > 0 ? `${money(g.remaining)} to go, which is ${money(g.monthlyNeeded)} a month to be ready by ${dayLabel(g.targetDate)}.`
        : g.targetDate ? `${money(g.remaining)} to go, all of it needed by ${dayLabel(g.targetDate)}.`
          : `${money(g.remaining)} to go, with no date set.`;
  return `${g.label}: ${money(g.saved)} of ${money(g.target)} saved (${g.pct}%). ${when}`;
}
const goalsOf = (x) => (x.set.length ? { answer: x.set.length > 1 ? x.set.map(goalLine).join("\n") : goalLine(x.set[0]), counted: "Your savings goals, as the Plan page shows them." } : nothing(x));

function payOf(x, book, per) {
  const rows = x.set.filter((e) => e.pool === "income");
  if (!rows.length) return { answer: "No pay has come in on a steady schedule yet, so there is nothing to work that out from.", counted: "Deposits under the same name, three times or more on a steady schedule." };
  const year = sum(rows, (s) => s.yearly);
  const each = rows.map((s) => `${s.label} pays ${money(s.amount)} ${CADENCE[s.cadence] || ""}`.trim()).join("; ");
  const total = per === "month" ? `${money(r2(year / 12))} a month on average, or ${money(year)} a year` : `${money(year)} a year, or ${money(r2(year / 12))} a month on average`;
  return { answer: `${each}. That is ${total}.`, counted: "Pay that has come in three times or more on a steady schedule, at its usual amount." };
}

function dueOf(x, t0) {
  const dated = (x.bills || []).filter((b) => nextBillDate(b, t0));
  const set = dated.length && !x.set.some((e) => e.due && e.due >= t0) ? dated : x.set;
  if (!set.length) return nothing(x);
  const rows = set.filter((e) => e.pool === "bills" || e.pool === "income" || (e.pool === "money" && owed(e)));
  if (!rows.length) return null;
  const at = (e) => (e.pool === "bills" ? nextBillDate(e, t0) : e.pool === "income" ? nextPayDate(e, t0) : e.due && e.due >= t0 ? e.due : null);
  const got = rows.map((e) => ({ e, d: at(e) })).filter((r) => r.d).sort((a, b) => a.d.localeCompare(b.d));
  const none = rows.filter((e) => !at(e)).map((e) => e.label);
  const names = capped(rows.map((e) => e.label), 6);
  const counted = rows.every((e) => e.pool === "income") ? `When ${names} should come in next, going by the dates so far.` : `The next due ${verb(rows.length, "date", "dates")} recorded for ${names}.`;
  if (!got.length) return { answer: `No upcoming date is recorded for ${capped(none, 6)}.`, counted };
  const what = (r) => (r.e.pool === "money" ? (r.e.minimum ? ` (minimum ${money(r.e.minimum)})` : "") : ` (${money(r.e.amount)})`);
  return { answer: `${got.length === 1 ? `${got[0].e.label} is next ${got[0].e.pool === "income" ? "expected" : "due"} on ${dayLabel(got[0].d)}${what(got[0])}` : got.map((r) => `${r.e.label} on ${dayLabel(r.d)}${what(r)}`).join("; ")}.${none.length ? ` No upcoming date is recorded for ${capped(none, 6)}.` : ""}`, counted };
}

function payoffOf(rows, whole) {
  const debts = rows.filter((e) => e.pool === "money" && owed(e));
  if (!debts.length) return null;
  const live = debts.filter((e) => e.value > 0);
  const counted = `${capped(debts.map((e) => e.label), 6)} paid down at the minimum payment, with interest, and nothing new added.`;
  if (!live.length) return { answer: whole ? "You owe nothing now." : `Nothing is owed on ${capped(debts.map((e) => e.label), 6)} now.`, counted };
  const line = (e) => {
    const p = e.payoff;
    if (!p) return `${e.label} has no ${e.rate == null ? "interest rate" : "minimum payment"} recorded, so its payoff date cannot be worked out.`;
    if (p.neverPaysOff) return `The minimum on ${e.label} does not cover its interest, so at that pace it never clears.`;
    return `At the ${money(e.minimum)} minimum, ${e.label} is paid off in ${p.months} ${verb(p.months, "month", "months")} (${monthName(p.payoffDate.slice(0, 7))}), with ${money(p.totalInterest)} of interest on the way.`;
  };
  return { answer: live.length > 1 ? live.map(line).join("\n") : line(live[0]), counted };
}

/** The highest or lowest of a set by one measure, naming a tie. */
function extremeOf(x, metric, high) {
  if (!x.set.length) return nothing(x);
  const M = {
    value: { of: (e) => (e.pool === "money" || e.pool === "holdings" ? e.value : null), say: (e) => (owed(e) ? `with ${money(e.value)} owed` : `at ${money(e.value)}`), what: "balance" },
    rate: { of: FIELDS.rate.of, say: (e) => `at ${e.rate}%`, what: "interest rate" },
    limit: { of: FIELDS.limit.of, say: (e) => `at ${money(e.limit)}`, what: "credit limit" },
    min: { of: FIELDS.min.of, say: (e) => `at ${money(e.minimum)} a month`, what: "minimum payment" },
    monthly: { of: (e) => (e.pool === "bills" ? e.monthly : null), say: (e) => `at ${billCost(e)}`, what: "monthly cost" },
    yearly: { of: (e) => (e.pool === "income" ? e.yearly || null : null), say: (e) => `at ${money(e.amount)} ${CADENCE[e.cadence]}`, what: "yearly pay" },
    avail: { of: FIELDS.avail.of, say: (e) => `with ${money(r2(e.limit - e.value))} left to use`, what: "credit limit" },
    pct: { of: (e) => (e.pool === "goals" ? e.pct : null), say: (e) => `${e.pct}% saved, ${money(e.remaining)} to go`, what: "progress" },
    target: { of: (e) => (e.pool === "goals" ? e.target : null), say: (e) => `at ${money(e.target)}`, what: "target" },
    gain: { of: (e) => (e.pool === "holdings" ? e.gainPct : null), say: (e) => `${signed(e.gain)} (${pctText(e.gainPct)}) since you bought it`, what: "gain on what it cost" },
    day: { of: (e) => (e.pool === "holdings" ? e.dayPct : null), say: (e) => `${signed(e.dayChange)} (${pctText(e.dayPct)})`, what: "move on the last trading day" },
    budget: { of: (e) => (e.pool === "budgets" ? e.limit : null), say: (e) => `at ${money(e.limit)} a month`, what: "monthly limit" },
  }[metric];
  const got = x.set.map((e) => ({ e, v: M.of(e) })).filter((r) => r.v != null && Number.isFinite(Number(r.v)));
  const counted = `Your ${x.many || "records"} compared by ${M.what}.`;
  if (!got.length) return { answer: `No ${M.what} is recorded for your ${x.many}.`, counted };
  got.sort((a, b) => (high ? b.v - a.v : a.v - b.v));
  const top = got.filter((r) => r.v === got[0].v);
  const left = x.set.length - got.length;
  return { answer: `${top.length > 1 ? `A tie: ${top.map((r) => `${r.e.label}, ${M.say(r.e)}`).join("; ")}` : `${got[0].e.label}, ${M.say(got[0].e)}`}.${left ? ` ${left} ${verb(left, "has", "have")} no ${M.what} recorded, so ${verb(left, "is", "are")} not compared.` : ""}`, counted };
}

/** Money that went in as value less what is still owed on it. */
function equity(c, x) {
  const loans = { homes: LOAN_HOME, cars: new Set(["auto_loan"]) }[x.key === "mortgage" ? "homes" : x.key === "auto" ? "cars" : x.key];
  const own = x.set.filter((e) => e.pool === "money" && !owed(e));
  if (!loans || own.length !== 1) return null;
  const owe = c.all.filter((e) => e.pool === "money" && loans.has(e.type));
  const due = sum(owe, (e) => e.value);
  return { answer: `${own[0].label} is recorded at ${money(own[0].value)}${owe.length ? ` and ${money(due)} is owed on ${capped(owe.map((e) => e.label), 4)}, which leaves ${money(r2(own[0].value - due))}` : ", with no loan recorded against it"}.`, counted: "The value you recorded less what you owe on it." };
}
const LOAN_HOME = new Set(["mortgage", "home_equity_loan", "heloc"]);

function interestNow(c, x) {
  const rows = x.set.filter((e) => e.pool === "money" && owed(e) && e.value > 0);
  if (!rows.length) return { answer: "Nothing is owed there now, so no interest is building up.", counted: "Your debts and their yearly rates." };
  const got = rows.filter((e) => e.rate > 0); const none = rows.filter((e) => !(e.rate > 0));
  const each = (e) => r2((e.value * e.rate) / 1200);
  return { answer: joined([got.length ? listed(`At today's balances, about ${money(sum(got, each))} a month`, got.map((e) => `${e.label} ${money(each(e))} (${e.rate}%)`)) : "", none.length ? `No interest rate is recorded for ${capped(none.map((e) => e.label), 6)}.` : ""]), counted: "An estimate: each balance times its yearly rate, for one month. A card paid in full each month is charged none." };
}

function earning(x) {
  const got = x.set.filter((e) => e.earns && e.rate > 0 && e.value > 0);
  const counted = "An estimate: each balance times its yearly rate, for one month.";
  if (!got.length) return { answer: `No interest rate is recorded for ${capped(x.set.map((e) => e.label), 6)}.`, counted };
  const each = (e) => r2((e.value * e.rate) / 1200);
  return { answer: `At today's ${verb(got.length, "balance", "balances")}, about ${got.map((e) => `${money(each(e))} a month from ${e.label} (${e.rate}%)`).join("; ")}.`, counted };
}

function moving(x, up) {
  const rows = x.set.filter((e) => e.pool === "holdings" && e.gain != null && (up ? e.gain > 0 : e.gain < 0));
  const counted = "Each holding now against what it cost.";
  return { answer: rows.length ? `${rows.map((e) => `${e.label} is ${signed(e.gain)} (${pctText(e.gainPct)})`).join("; ")}.` : `None of them is ${up ? "up" : "down"} on what it cost.`, counted };
}

function belowZero(c, x) {
  const pool = (x ? x.set : c.all).filter((e) => e.pool === "money" && !owed(e) && e.isAccount);
  if (!pool.length) return null;
  const rows = pool.filter((e) => e.value < 0);
  return { answer: rows.length ? `${rows.map((e) => `${e.label} is at ${money(e.value)}`).join("; ")}.` : "No. None of those accounts is below zero.", counted: "The balances of your accounts now." };
}

// ---- Things that happened ------------------------------------------------------

/** Rows of the app's money history in the span asked about, or a reason. */
function history(ctx, test, dflt = "months") {
  const { book, spans, t0 } = ctx;
  if (spans.length > 1) return null;
  const span = spans[0] || (dflt === "year" ? { from: `${t0.slice(0, 4)}-01-01`, to: t0, label: `${t0.slice(0, 4)} so far` } : { from: book.activityFrom, to: t0, label: `the last ${book.activityMonths} months` });
  if (span.from < book.activityFrom) return { early: true };
  const rows = (book.activity || []).filter((r) => (r.occurred_at || "") >= span.from && (r.occurred_at || "") <= span.to && test(r));
  return { rows: rows.sort((a, b) => b.occurred_at.localeCompare(a.occurred_at)), span };
}
const EARLY = { decline: "history" };
const isTo = (x) => { const ids = new Set(x.set.map((e) => e.id)); const debts = new Set(x.set.map((e) => e.debtId).filter(Boolean)); return (r) => debts.has(r.liability_id) || (r.related_account_id && ids.has(r.related_account_id)); };

function payments(ctx, x) {
  if (x && !x.set.length) return nothing(x);
  if (x && !x.set.every((e) => e.pool === "money" && owed(e))) return null;
  const h = history(ctx, (r) => r.kind === "liability_payment" && (!x || isTo(x)(r)));
  if (!h) return null; if (h.early) return EARLY;
  const who = x ? capped(x.set.map((e) => e.label), 6) : "what you owe";
  const counted = `Payments recorded toward ${who} in ${h.span.label}.`;
  if (!h.rows.length) return { answer: `No payment toward ${who} is recorded in ${h.span.label}.`, counted };
  return { answer: `You paid ${money(sum(h.rows, (r) => Math.abs(r.amount)))} toward ${who} in ${h.span.label}, over ${h.rows.length} ${verb(h.rows.length, "payment", "payments")}.`, counted };
}

function netWorthOver(ctx, dflt) {
  const { book, spans, t0 } = ctx;
  if (!book.snapshots) return { needs: "snapshots" };
  if (spans.length > 1) return null;
  const rows = [...book.snapshots].sort((a, b) => a.date.localeCompare(b.date));
  const counted = "Your net worth as the app recorded it each day it was opened.";
  if (!rows.length) return { answer: "No net worth has been recorded yet.", counted };
  const span = spans[0] || (dflt ? { from: rows[0].date, to: t0 } : null);
  if (!span) return null;
  const upTo = (iso) => rows.filter((r) => r.date <= iso).at(-1);
  // The record nearest the day asked about, before or after it, and the
  // answer names the day it is from.
  const gap = (r) => Math.abs(new Date(`${r.date}T00:00:00`) - new Date(`${span.from}T00:00:00`));
  let start = [upTo(span.from), rows.find((r) => r.date > span.from)].filter(Boolean).sort((a, b) => gap(a) - gap(b))[0];
  const until = span.to >= t0 ? null : upTo(span.to);
  if (until && start && until.date <= start.date) start = upTo(span.from) || rows[0];
  const end = span.to >= t0 ? { date: t0, value: book.netWorth } : upTo(span.to);
  if (!end || end.date <= start.date) return { answer: `There is nothing recorded back then to compare with. The first net worth recorded is ${money(rows[0].value)} on ${dayLabel(rows[0].date)}.`, counted };
  const d = r2(end.value - start.value);
  const early = start === rows[0] && start.date > span.from && spans.length ? " That is the earliest one recorded." : "";
  return { answer: `Your net worth was ${money(start.value)} on ${dayLabel(start.date)} and ${end.date === t0 ? "is" : "was"} ${money(end.value)} ${end.date === t0 ? "now" : `on ${dayLabel(end.date)}`}, so it is ${d === 0 ? "unchanged" : signed(d)}.${early}`, counted };
}
function netWorthThen(ctx) {
  const { book, spans } = ctx;
  if (!book.snapshots) return { needs: "snapshots" };
  if (spans.length !== 1) return null;
  const s = spans[0];
  const sorted = [...book.snapshots].sort((a, b) => a.date.localeCompare(b.date));
  const hit = sorted.filter((r) => r.date <= s.to).at(-1);
  const counted = "Your net worth as the app recorded it each day it was opened.";
  if (s.from === s.to && (!hit || hit.date < s.from) && sorted.some((r) => r.date > s.to)) {
    const next = sorted.find((r) => r.date > s.to);
    const parts = [hit, next].filter(Boolean).map((r) => `${money(r.value)} on ${dayLabel(r.date)}`);
    return { answer: `None is recorded for ${dayLabel(s.from)}. The nearest ${parts.length === 1 ? "is" : "are"} ${listWords(parts)}.`, counted };
  }
  if (!hit) return { answer: `No net worth is recorded that far back.`, counted };
  if (hit.date < s.from) return { answer: `None is recorded in ${s.label}. The one before it is ${money(hit.value)} on ${dayLabel(hit.date)}.`, counted };
  return { answer: `Your net worth was ${money(hit.value)} on ${dayLabel(hit.date)}${s.from === s.to ? "" : `, the last day recorded in ${s.label}`}.`, counted };
}

function contributionsOf(ctx, x) {
  const { book, spans, t0 } = ctx;
  const year = t0.slice(0, 4);
  if (spans.length > 1 || (spans.length === 1 && spans[0].from !== `${year}-01-01`)) return null;
  if (!x.set.length) return nothing(x);
  if (!x.set.every((e) => e.pool === "money" && !owed(e))) return null;
  const groups = (book.limits || []).filter((g) => x.set.some((e) => g.types.includes(e.type)));
  const counted = `Money you put into those accounts in ${year}, against the yearly limit the app knows.`;
  if (!groups.length) return { answer: `The app does not track a yearly limit for ${capped(x.set.map((e) => e.label), 6)}.`, counted };
  // A connected account says what it holds, not what was put in, so there is no
  // total for the year to give.
  if (groups.some((g) => g.unseen)) {
    const unseen = [...new Set(groups.map((g) => g.unseen).filter(Boolean))].join(" and ");
    return { answer: `The app can't tell what you have put into ${unseen} this year. It is connected, and the connection says what is in it, not what went in.`, counted: "Whether each account is connected." };
  }
  return { answer: groups.map((g) => `${g.label}: ${money(g.contributed)} of the ${money(g.limit)} limit for ${g.limitKnown === false ? `${g.limitYear}, the newest one the app has` : year}, ${g.remaining < 0 ? `${money(-g.remaining)} over it` : `${money(g.remaining)} left`}.`).join(" "), counted };
}

// ---- The shapes ------------------------------------------------------------------

const HI = "highest|largest|biggest|most|greatest|top|best";
const LO = "lowest|smallest|least|worst|cheapest";
const ON = "(?: (?:on|for|in|at|with|from|to|across|between|under))*";
const only = (...pools) => (x) => !!x && (x.set.length ? x.set.every((e) => pools.includes(e.pool)) : pools.includes(x.key ? KIND_POOL[x.key] || "money" : ""));
const isMoney = only("money"); const isHold = only("holdings"); const isBills = only("bills"); const isPay = only("income"); const isGoals = only("goals"); const isBudget = only("budgets");
// A question about now may say "today" and nothing else.
const futureTrips = (c, x) => { const set = x.set.filter((t) => t.start > c.t0); return set.length ? { ...listOf({ ...x, set, many: "trips coming up", one: "trip coming up" }), counted: "Trips that have not started yet." } : { answer: "You have no trips coming up.", counted: "Your trips and their dates." }; };
const nowish = (c) => c.spans.every((s) => s.from === c.t0 && s.to === c.t0);
const thisMonth = (c) => c.spans.every((s) => s.label.includes("rest of") || s.from === `${c.t0.slice(0, 7)}-01`);
const metricFor = (x, w, said) => {
  if (/^@rate$|^interest$/.test(said || "")) return "rate";
  if (said === "@limit") return "limit"; if (/^(?:@avail|room|credit)$/.test(said || "")) return "avail"; if (said === "@min") return "min";
  if (isBills(x)) return "monthly"; if (isPay(x)) return "yearly"; if (isBudget(x)) return "budget"; if (isGoals(x)) return "target";
  if (isHold(x)) return /best|worst|top/.test(w) ? "gain" : "value";
  return isMoney(x) ? "value" : null;
};
const extreme = (x, w, said) => { const m = metricFor(x, w, said); return m ? extremeOf(x, m, new RegExp(`^(?:${HI})$`).test(w)) : null; };
const bills = (c) => ({ set: c.all.filter((e) => e.pool === "bills"), key: "bills", one: "bill or subscription", many: "bills and subscriptions" });
const pays = (c) => ({ set: c.all.filter((e) => e.pool === "income"), key: "income", one: "source of regular pay", many: "sources of regular pay" });
const goals = (c) => ({ set: c.all.filter((e) => e.pool === "goals"), key: "goals", one: "savings goal", many: "savings goals" });
const debtsX = (c) => ({ set: c.all.filter((e) => e.pool === "money" && owed(e) && e.value > 0), key: "debts", one: "debt", many: "debts" });
const reader = (c, measure) => {
  const r = runQuery("", { measure }, { spans: measure === "bills_due" ? c.spans : [], wholeCats: [] }, c.data);
  return r.answer ? { answer: r.answer, counted: r.counted } : null;
};
const holdingsX = (c) => ({ set: c.all.filter((e) => e.pool === "holdings"), key: "holdings", one: "holding", many: "holdings" });
const portfolio = (c) => reader(c, "portfolio");
const NOT_KEPT = { decline: "not kept" };

const SHAPES = [
  // How many, and which.
  [`how many @x have i(?: (?:added|entered|recorded|set up|made|opened|got))?`, (c, [x]) => (x.key && x.key !== "trips" && !/opened/.test(c.sk) && nowish(c) ? listOf(x) : null)],
  [`do i have any @x`, (c, [x]) => (x.named && nowish(c) ? named(c, x) : null)],
  [`what do i have${ON} @x`, (c, [x]) => (isMoney(x) ? valueOf(x) : null)],
  [`do i have(?: any)? money${ON} @x`, (c, [x]) => (isMoney(x) ? valueOf(x, { only: "has" }) : null)],
  [`(?:how much is )?@x(?: worth)? (?:minus|less|after) @x`, (c, [x, y]) => (x.key === "assets" && y.key === "debts" ? reader(c, "net_worth") : null)],
  [`how much(?: money)? (?:do i have|do i have saved) (?:minus|less|after) what i owe`, (c) => reader(c, "net_worth")],
  [`how much(?: money)? is (?:invested)`, (c) => portfolio(c)],
  [`(?:(?:what|which|how many) )?(?:next |upcoming |future )?@x(?: (?:do i have|have i got))?(?: (?:planned|coming up|booked|next|upcoming))`, (c, [x]) => (x.key === "trips" ? futureTrips(c, x) : null)],
  [`(?:when|what) is next @x`, (c, [x]) => (x.key === "trips" ? futureTrips(c, x) : null)],
  [`(?:am i|is any @x|are any @x|is @x|are @x|do i have any @x)(?: (?:in|that is|that are))?(?: (?:overdrawn|negative|below zero|under zero|in the red|in red))`, (c, [x]) => belowZero(c, x)],
  [`how much equity(?: do i have)?${ON} @x(?: do i have)?`, (c, [x]) => equity(c, x)],
  [`(?:what is )?equity${ON} @x`, (c, [x]) => equity(c, x)],
  [`(?:how much|what) interest(?: rate)? (?:am i|do i|i am|i)(?: (?:being|getting))? (?:paying|pay|charged|get charged)(?: @pm)?(?:${ON} @x)?(?: @pm)?`, (c, [x]) => interestNow(c, x || debtsX(c))],
  [`(?:are|is)(?: any)? @x (?:maxed out|maxed|at limit|over limit|near limit|close to limit|at @limit|over @limit|near @limit|close to @limit)`, (c, [x]) => fieldOf("util", x, c.all)],
  [`(?:how many|number|count|what is number) @x(?: (?:do i have|am i paying(?: for)?|do i pay(?: for)?|am i subscribed to|have i set(?: up)?|did i set(?: up)?|have i (?:taken|been on|made|gone on)|did i (?:take|go on|make)))?`, (c, [x]) => (x.key === "trips" ? tripsIn(x, c.spans) : x.key && nowish(c) ? listOf(x) : null)],
  [`how many @x (?:have i (?:taken|been on|made|gone on)|did i (?:take|go on|make)) @date`, (c, [x]) => (x.key === "trips" ? tripsIn(x, c.spans) : null)],
  [`(?:what|which) @x (?:have i (?:taken|been on|made|gone on)|did i (?:take|go on|make)) @date`, (c, [x]) => (x.key === "trips" ? tripsIn(x, c.spans) : null)],
  [`(?:(?:what|which|show|list|what are|what is) )?@pm @x(?: do i have)?`, (c, [x]) => (x.key === "bills" ? billsCost(c, x, true) : isBudget(x) ? budgetTotal(x) : null)],
  [`(?:what|which) @x do i (?:pay|have to pay|need to pay|have) @pm`, (c, [x]) => (x.key === "bills" ? billsCost(c, x, true) : null)],
  [`(?:(?:what is|what are|how much is) )?(?:@py|@pm)? ?costs?${ON} @x(?: (?:@pm|@py))?`, (c, [x]) => (isBills(x) ? billsCost(c, x) : null)],
  [`(?:how much|what) (?:is|are|do|does) @pm @x(?: (?:cost|come to|add up to|run))?`, (c, [x]) => (isBills(x) ? billsCost(c, x) : isPay(x) ? payOf(x, c.book, "month") : null)],
  [`(?:how much|what) (?:do|does) @x (?:cost|come to|add up to|total|run|come out to)(?: me)?(?: @pm| @py)?`, (c, [x]) => (isBills(x) ? billsCost(c, x) : null)],
  [`(?:what|which things) (?:do i pay for|am i paying for|am i subscribed to|do i subscribe to)(?: @pm)?`, (c) => billsCost(c, bills(c), true)],
  [`(?:(?:what|which) )?(?:what|which) @x|what @x`, (c, [x]) => (x.key === "banks" ? listOf(x) : null)],
  [`do i have @x`, (c, [x]) => (!nowish(c) ? null : x.key ? listOf(x) : x.set.length === 1 ? about(c, x.set[0]) : null)],
  [`(?:(?:what is|how is|show|give|how are) )?(?:(?:financial|money) (?:situation|position|picture|health|overview|summary|status)|(?:summary|overview|snapshot|breakdown)(?: (?:finances|money|everything|financial situation))?|finances)(?: looking| doing)?`, (c) => overview(c)],
  [`(?:how am i doing(?: (?:financially|with money|money wise))?|where do i stand(?: financially)?|how are finances(?: looking| doing)?)`, (c) => (/financ|money|stand/.test(c.q) ? overview(c) : null)],
  [`(?:(?:list|show|name|what|which|what are|which are|list out|see) )?@x(?: (?:do i have|am i paying(?: for)?|do i pay(?: for)?|am i subscribed to|have i set(?: up)?|are they|have i (?:taken|been on)))?`, (c, [x]) => (!nowish(c) ? null : x.key === "portfolio" ? portfolio(c) || listOf(x) : x.key && KIND_POOL[x.key] === undefined && /\b(?:total|sum|combined|added up)\b/.test(c.q) ? valueOf(x) : x.key ? listOf(x) : null)],
  [`how many @x do i have @x (?:with|at|in)`, (c, [x, y]) => (x.key === "banks" && isMoney(y) ? listOf(x) : null)],
  [`(?:do i have|have i got) any @x`, (c, [x]) => (x.key ? listOf(x) : null)],
  [`(?:what|which) (?:is|are) (?:in|inside) @x`, (c, [x]) => (isMoney(x) && x.set.length === 1 ? insideOf(c, x.set[0]) : x.key === "portfolio" ? listOf(x) : null)],
  [`what do i have`, (c) => listOf({ set: c.all.filter(holdsMoney), one: "thing with a value", many: "things with a value" })],

  // What is owed.
  [`(?:am i in @x|do i have @x|do i owe(?: (?:anything|anyone|money|anyone money|any money))?|who do i owe(?: money)?(?: to)?|what do i owe(?: money)?(?: on)?)`, (c, [x]) => { if (x && x.key !== "debts") return null; const d = debtsX(c); const live = d.set.filter((e) => e.value > 0); return live.length ? valueOf({ ...d, set: live }) : { answer: "You owe nothing that the app has recorded.", counted: "Every debt recorded in the app." }; }],
  [`(?:how much|what) (?:do i|i) (?:owe|have left to pay|have to pay off)${ON}(?: (?:off))?(?: @x)`, (c, [x]) => (isMoney(x) ? valueOf(x, { only: "owed" }) : null)],
  [`how much(?: money)? is owed${ON} @x`, (c, [x]) => (isMoney(x) ? valueOf(x, { only: "owed" }) : null)],
  [`how much (?:is|do i have)?(?: ?left| ?remaining) (?:on|to pay(?: on| off)?|to pay off) @x`, (c, [x]) => (isMoney(x) && x.set.every((e) => LOAN_TYPES.has(e.type)) ? valueOf(x, { only: "owed" }) : null)],

  // Balances and values.
  [`(?:(?:what is|how much is) )?(?:how much(?: money)? do i have(?: available| saved| saved up| put away)?|@bal(?: across everything)?)`, (c) => (nowish(c) ? liquid(c) : null)],
  [`@bal${ON} @x`, (c, [x]) => valueOf(x)],
  [`how much (?:do i have|have i|do i have been|money do i have) invested`, (c) => portfolio(c)],
  [`what am i invested in`, (c) => listOf(holdingsX(c))],
  [`how much(?: money)?(?: do i have)?(?: is)? (?:left|remaining)(?: over)? @x`, (c, [x]) => (isBudget(x) && thisMonth(c) ? budgetState(x) : null)],
  [`how much @x (?:is |do i have )?(?:left|remaining)(?: @date)?`, (c, [x]) => (isBudget(x) && thisMonth(c) ? budgetState(x) : isMoney(x) && x.set.length && x.set.every((e) => LOAN_TYPES.has(e.type)) ? valueOf(x) : null)],
  [`how much(?: money)?(?: is| do i have| have i)?(?: (?:saved|invested|sitting|left|held|kept))*(?: (?:in|at|on|with|across|between))* @x(?: do i have)?(?: @date)?`, (c, [x]) => (!nowish(c) ? null : isBudget(x) ? budgetState(x) : isGoals(x) ? goalsOf(x) : x.key === "portfolio" ? portfolio(c) : isMoney(x) ? (/\bdo i have\b|\bsaved\b|\binvested\b/.test(c.sk) && x.set.some((e) => !owed(e)) ? valueOf(x, { only: "has" }) : valueOf(x)) : isHold(x) ? valueOf(x) : isBills(x) ? billsCost(c, x) : isPay(x) ? payOf(x, c.book) : null)],
  [`(?:(?:what is|what are|show|check|how much is|how much are) )?(?:@bal|value|worth)${ON} @x(?: @date)?`, (c, [x]) => (nowish(c) ? (x.key === "portfolio" ? portfolio(c) : valueOf(x)) : null)],
  [`(?:(?:what is|what are|show|check|how much is|how much are) )?@x (?:@bal|value|worth)(?: @date)?`, (c, [x]) => (nowish(c) ? (x.key === "portfolio" ? portfolio(c) : valueOf(x)) : null)],
  [`(?:what is|what are|how much is|how much are) @x(?: pay)?(?: (?:@pm|@py))?`, (c, [x]) => (isBills(x) ? billsCost(c, x) : isPay(x) ? payOf(x, c.book, /@pm/.test(c.sk) ? "month" : "year") : isBudget(x) ? budgetTotal(x) : isGoals(x) ? goalsOf(x) : x.named ? valueOf(x) : isMoney(x) ? valueOf(x) : null)],
  [`(?:about|details${ON}|everything about) @x`, (c, [x]) => (x.set.length === 1 ? about(c, x.set[0]) : listOf(x))],
  [`(?:how much|what) am i worth`, (c) => reader(c, "net_worth")],
  [`(?:what is|show|how much is) @nw(?: @date)?`, (c) => (!c.spans.length || nowish(c) ? reader(c, "net_worth") : null)],
  [`where (?:is|do i keep)(?: most)? money(?: do i have)?`, (c) => listOf({ set: c.all.filter((e) => holdsMoney(e) && e.isAccount).sort((a, b) => b.value - a.value), one: "account with money in it", many: "accounts with money in them" })],

  // One field of one or more records.
  [`(?:am i|are any @x|is any @x|is @x|are @x)(?: (?:close|near|at|over|up|to|under|within|nearly))+(?: (?:my|its|their))? @limit(?:${ON} @x)?`, (c, [x]) => fieldOf("util", x || null, c.all)],
  [`how much @x (?:limit|@limit|credit)(?: line)? (?:have i|am i|do i|is)(?: (?:used|using|use))+`, (c, [x]) => fieldOf("util", x, c.all)],
  [`(?:how much|what (?:percent|percentage|share)) (?:credit|@limit|@avail)(?: am i using| have i used| is used| do i use)${ON}(?: @x)?`, (c, [x]) => fieldOf("util", x || null, c.all)],
  ...["rate", "limit", "avail", "util", "min", "stmt", "matur", "basis", "price"].flatMap((f) => [
    [`(?:(?:what|which|show|how much|how high)(?: is| are)? )?@${f}(?: (?:do i (?:have|pay|get|earn|owe)|am i (?:paying|getting|earning|charged|using)))?${ON}(?: @x)?(?: @pm)?`, (c, [x]) => (nowish(c) && (x || f !== "price") && (x || f !== "basis") ? fieldOf(f, x || null, c.all) : null)],
    [`(?:(?:what|which|show|how much|how high)(?: is| are)? )?@x @${f}`, (c, [x]) => fieldOf(f, x, c.all)],
    [`what @${f} (?:does|do) @x (?:have|pay|charge|earn|get)`, (c, [x]) => fieldOf(f, x, c.all)],
  ]),
  [`how much (?:more )?credit(?: do i have)?(?: is)?(?: left| available| remaining| to use)*${ON} @x`, (c, [x]) => (isMoney(x) ? fieldOf("avail", x, c.all) : null)],
  [`(?:what |which )(?:rate|interest) (?:is|does|do|are) @x (?:paying|pay|charging|charge|earning|earn|getting|get)(?: me)?`, (c, [x]) => fieldOf("rate", x, c.all)],
  [`(?:what is |how much is )?@x (?:rate|interest)`, (c, [x]) => fieldOf("rate", x, c.all)],
  [`(?:what is |how much is )?@x limit`, (c, [x]) => fieldOf("limit", x, c.all)],
  [`how much (?:credit )?(?:do i have )?(?:left|available|remaining)(?: to (?:use|spend|charge))?${ON} @x`, (c, [x]) => (/\bcredit\b/.test(c.q) && isMoney(x) && x.set.every((e) => e.hasLimit) && /credit (?:do i|left|available|remaining|is)/.test(c.q) ? fieldOf("avail", x, c.all) : null)],
  [`how much (?:more )?credit(?: do i have)?(?: left| available| remaining)?`, (c) => fieldOf("avail", null, c.all)],
  [`how much (?:more )?can i (?:charge|put|spend|borrow)(?: (?:on|to|with|from|using))* @x`, (c, [x]) => (isMoney(x) && x.set.length && x.set.every((e) => e.hasLimit) ? fieldOf("avail", x, c.all) : null)],
  [`(?:what is |how much is )interest${ON} @x`, (c, [x]) => fieldOf("rate", x, c.all)],
  [`(?:how much|what is|how much is) @x payments?(?: @pm)?`, (c, [x]) => (isMoney(x) ? fieldOf("min", x, c.all) : null)],
  [`(?:what is |how much is )?@min(?: do i have to| i have to| i need to| do i need to)? (?:pay|make)${ON} @x`, (c, [x]) => fieldOf("min", x, c.all)],
  [`how much (?:do i pay|am i paying)(?: @pm)?${ON} @x(?: @pm)?`, (c, [x]) => (isBills(x) ? billsCost(c, x) : isMoney(x) ? fieldOf("min", x, c.all) : null)],

  // When something is due.
  [`(?:what|how much) (?:do i have|do i need|do i|must i)(?: to)? pay(?: next| soon)?(?: @date)?`, (c) => (c.spans.length && c.spans.every((s) => s.kind === "future") ? reader(c, "bills_due") : null)],
  [`(?:is|are) @x (?:paid|charged|billed|due) (?:@pm|@py|weekly)`, (c, [x]) => howOften(x)],
  [`(?:what|which) @x (?:is|are) due first`, (c, [x]) => (x.key === "bills" ? dueAsk(c, x) : null)],
  [`when (?:does|do|will|is) @x (?:mature|maturing|maturity|up|end)`, (c, [x]) => fieldOf("matur", x, c.all)],
  [`what day (?:is|are) @x(?: payments?)?(?: due)?`, (c, [x]) => dueAsk(c, x)],
  [`when (?:is|are|does|do|will)(?: next)? @x(?: (?:payments?|bills?))?(?: next)?(?: (?:be |get )?(?:due|renew|renews|charge|charged|bill|billed|come out|payment due|due next|paid))?(?: next)?`, (c, [x]) => (nowish(c) ? dueAsk(c, x) : null)],
  [`when (?:do|will|must) i (?:need to |have to |next )?(?:pay|get charged for|be charged for|owe)(?: for)? @x(?: next| due)?`, (c, [x]) => (isPay(x) ? null : dueAsk(c, x))],
  [`when (?:is|are)(?: next)? (?:payments?|@due)(?: due)?${ON} @x(?: due)?`, (c, [x]) => dueAsk(c, x)],
  [`(?:(?:what|when)(?: is| are)?(?: next)? )@due${ON} @x`, (c, [x]) => dueAsk(c, x)],
  [`(?:what is |when is )?(?:next )?@x @due`, (c, [x]) => dueAsk(c, x)],
  [`(?:what|when|which)(?: is)? next @x(?: is)?(?: due| coming up)?`, (c, [x]) => dueAsk(c, x)],
  [`(?:what|which) @x(?: is| are)?(?: due| coming up| up)? next`, (c, [x]) => dueAsk(c, x)],
  [`(?:(?:what|which|show|list|any|do i have any) )?(?:(?:upcoming )?@x|@x)(?: is| are| do i have)?(?: due| coming up| upcoming| to pay)?(?: soon)?(?: @date)?`, (c, [x]) => (x.key === "bills" && /\b(?:due|upcoming|coming|soon)\b|@date/.test(c.sk) && c.spans.every((s) => s.kind === "future") ? reader(c, "bills_due") : null)],
  [`(?:what|anything|is anything)(?: is)? due(?: soon)?(?: @date)?`, (c) => (c.spans.every((s) => s.kind === "future") ? reader(c, "bills_due") : null)],

  // Paying a debt off.
  [`when (?:will|would|do|can|could) i (?:be done (?:paying|with)|finish paying|pay off|have paid off|clear)(?: off| for)? @x`, (c, [x]) => payoffOf(x.set)],
  [`how much interest will i(?: (?:end up|have to))?(?: (?:pay|paying|owe))(?: in)?${ON} @x`, (c, [x]) => payoffOf(x.set)],
  [`how much interest (?:does|do|is|are) @x (?:charge|charging|cost|costing|adding)(?: me)?(?: @pm)?`, (c, [x]) => (isMoney(x) ? interestNow(c, x) : null)],
  [`when (?:will|would|do|can|could) i (?:pay|have) @x (?:off|paid off)`, (c, [x]) => payoffOf(x.set)],
  [`when (?:will|is|are) @x (?:be |going to be )?(?:paid off|gone|cleared|finished)`, (c, [x]) => payoffOf(x.set)],
  [`how long (?:until|till|will it take(?: me)? to|before|to|does it take to) (?:i )?(?:pay off|have paid off|finish paying(?: off)?|clear) @x`, (c, [x]) => payoffOf(x.set)],
  [`how long (?:until|till|before) @x (?:is |are )?(?:paid off|gone|cleared)`, (c, [x]) => payoffOf(x.set)],
  [`(?:what is )?@payoff${ON} @x`, (c, [x]) => payoffOf(x.set)],
  [`(?:when (?:will|can) i be|how long (?:until|till|before) i am) (?:@x[- ]free|out @x|done with @x)`, (c, [x]) => (x.key === "debts" ? payoffOf(x.set, true) : null)],

  // The most and the least.
  [`(?:what|which) @x do i owe(?: (?:the))? (${HI}|${LO})(?: money)?(?: (?:on|to))?`, (c, [x], m) => (isMoney(x) ? extremeOf({ ...x, set: x.set.filter((e) => owed(e) && e.value > 0) }, "value", new RegExp(`^(?:${HI})$`).test(m[1])) : null)],
  [`(?:what|which|who) do i owe (?:the )?most(?: money)?(?: (?:on|to))?`, (c) => extremeOf(debtsX(c), "value", true)],
  [`(?:what|which)(?: one)? @x (?:has|have|is|are|with|charges|pays|carries|earns|holds|costs)(?: me)? (${HI}|${LO})(?: (@rate|@bal|@limit|@avail|@min|room|credit|money|value|interest|expensive|valuable))?(?: in it| on it| left)?`, (c, [x], m) => (/^(?:interest|@avail|room|credit|@limit)$/.test(m[2] || "") && !isMoney(x) ? null : extreme(x, m[1], m[2]))],
  [`(?:(?:what|which)(?: is| are| one is)? )?(${HI}|${LO})(?: (@rate|expensive|performing|valuable))? @x`, (c, [x], m) => (m[2] === "performing" ? (isHold(x) ? extremeOf(x, "gain", new RegExp(`^(?:${HI})$`).test(m[1])) : null) : extreme(x, m[1], m[2]))],
  [`(?:what is |which is )?(${HI}|${LO}) @rate(?: do i (?:pay|have)| am i paying)?`, (c, _, m) => extremeOf({ set: c.all.filter((e) => FIELDS.rate.on(e) && (owed(e) || !/pay/.test(c.q))), many: "accounts and debts with a rate" }, "rate", new RegExp(`^(?:${HI})$`).test(m[1]))],
  [`(?:what|which) @x (?:is|are|has|have|did)(?: been)? (?:doing|done|do|performing|performed|perform|up|down|gained|lost)(?: (?:the))? (best|worst|most|least)(?: @date)?`, (c, [x], m) => (!isHold(x) || !nowish(c) ? null : extremeOf(x, c.spans.length ? "day" : "gain", (m[1] === "best" || m[1] === "most") !== /\b(?:down|lost)\b/.test(c.sk)))],
  [`(?:what|which)(?: is)? (?:most expensive|priciest) @x`, (c, [x]) => extreme(x, "most")],
  [`(?:what|which) @x am i closest to(?: (?:finishing|reaching|hitting))?`, (c, [x]) => (isGoals(x) ? extremeOf({ ...x, set: x.set.filter((g) => !g.complete) }, "pct", true) : null)],
  [`what do i have (?:that )?(?:is )?worth most`, (c) => extremeOf({ set: c.all.filter(holdsMoney), many: "things you own" }, "value", true)],
  [`what do i have most money in`, (c) => extremeOf({ set: c.all.filter((e) => holdsMoney(e) && e.isAccount), many: "accounts" }, "value", true)],

  // Investments.
  [`how much (?:did|has|have|is|are) @x (?:go|gone|going|moved?|changed?|up|down)(?: (?:up|down))?(?: @date)?`, (c, [x]) => (nowish(c) ? gains(c, x) : null)],
  [`(?:did|has|have) @x (?:go up|gone up|go down|gone down|go up or down|move|moved|change|changed)(?: @date)?`, (c, [x]) => (nowish(c) ? gains(c, x) : null)],
  [`(?:what|how much)(?: (?:percent|percentage|share|part))?(?: (?:of|in))* @x is(?: in)? @x`, (c, [x, y]) => (x.key === "portfolio" && y.key === "holdings" ? split(c) : null)],
  [`(?:have i|did i) (?:sold|sell|ever sold|ever sell) anything(?: @date)?`, (c) => sales(c, null)],
  [`(?:what|which) @x (?:is|are|have) (up|down|gained|lost|losing|making)(?: money)?`, (c, [x], m) => (x.key && isHold(x) ? moving(x, /up|gained|making/.test(m[1])) : null)],
  [`(?:have i|did i) (?:sold|sell|ever sold|ever sell)(?: any)? @x(?: @date)?`, (c, [x]) => sales(c, x)],
  [`how many (?:shares|units|coins)(?: do i have)?${ON} @x(?: do i have)?`, (c, [x]) => (isHold(x) && x.set.length ? holdingValue(x, x.set) : null)],
  [`how many @x(?: (?:shares|units|coins))? do i have`, (c, [x]) => (isHold(x) && x.named ? holdingValue(x, x.set) : null)],
  [`how much @x do i have`, (c, [x]) => (isHold(x) && x.named ? holdingValue(x, x.set) : isMoney(x) ? valueOf(x) : null)],
  [`(?:how much|what) did i pay for @x`, (c, [x]) => (isHold(x) && x.named ? fieldOf("basis", x, c.all) : null)],
  [`(?:what is|how much is) @x(?: (?:trading|selling))?(?: (?:at|for))?(?: @date)?`, (c, [x]) => (isHold(x) && x.named && nowish(c) ? holdingValue(x, x.set) : null)],
  [`how much(?: money)? (?:have i|did i|am i) (?:made|make|gained|gain|lost|lose|up|down|earned|making|losing)(?: (?:on|with|from|in|so far))* @x(?: @date)?`, (c, [x]) => (nowish(c) ? gains(c, x) : null)],
  [`(?:am i )?(?:up or down|up|down|making money|losing money)(?: (?:on|with|in))* @x(?: @date)?`, (c, [x]) => (nowish(c) ? gains(c, x) : null)],
  [`how (?:is|are|has|have|did) @x(?: been)? (?:doing|performing|done|performed|going|do|perform)(?: @date)?`, (c, [x]) => (isGoals(x) ? goalsOf(x) : isBudget(x) ? budgetState(x) : nowish(c) ? gains(c, x) : null)],
  [`(?:is|are) @x (?:up|down|up or down|making money|profitable)(?: @date)?`, (c, [x]) => (nowish(c) ? gains(c, x) : null)],
  [`(?:what is |what are |how much is )?(?:gains?|returns?|profits?|loss|losses)(?: or loss(?:es)?)?(?: so far)?`, (c) => portfolio(c)],
  [`(?:what is |how much is )?(?:gain|gains|return|returns|profit|loss)(?: or loss)?${ON} @x(?: @date)?`, (c, [x]) => (nowish(c) ? gains(c, x) : null)],
  [`(?:(?:what is|how is|show) )?@alloc`, (c) => split(c)],
  [`how (?:is|are) @x (?:split|allocated|divided|spread|split up|spread out)`, (c, [x]) => (x.key === "portfolio" || x.key === "holdings" ? split(c) : null)],
  [`(?:how much|what)(?: money)? (?:have i|did i) (?:made|make|gained|gain|lost|lose|earned|earn)(?: (?:from|by|on))? (?:selling|sales)(?: @x)?(?: @date)?`, (c, [x]) => sales(c, x)],
  [`(?:what|how much) (?:are |is |were )?(?:realized|realised) (?:gains?|losses|profits?)(?: @date)?`, (c) => sales(c, null)],
  [`(?:how much|what)(?: money)?(?: in)? dividends?(?: income)?(?: (?:have i|did i|do i|were|was i))?(?: (?:earned|earn|received|receive|gotten|got|get|made|make|been paid|paid))*(?:${ON} @x)?(?: @date)?`, (c, [x]) => dividends(c, x)],
  [`how much(?: money)? (?:have i|did i) (?:earned|earn|received|receive|gotten|got|get|made|make|been paid|get paid)(?: (?:in|from|as))* dividends?(?:${ON} @x)?(?: @date)?`, (c, [x]) => dividends(c, x)],

  // Pay.
  [`how often (?:do i|am i|will i) (?:get paid|paid|getting paid|be paid)`, (c) => howOften({ ...pays(c), named: true })],
  [`how much(?: money)? (?:comes in|do i have coming in|is coming in) (@pm|@py)`, (c, _, m) => payOf(pays(c), c.book, m[1] === "@pm" ? "month" : "year")],
  [`(?:did i|have i) (?:get paid|been paid|got paid|gotten paid|receive @x|get @x)(?: yet)?(?: @date)`, (c, [x]) => (!x || isPay(x) ? paidIn(c) : null)],
  [`(?:how much|what) (?:do i|am i|i) (?:get paid|make|earn|earning|making|bring in|paid|getting paid)(?: (@pm|@py))?(?: (?:from|at) @x)?(?: in)?(?: (@pm|@py))?`, (c, [x], m) => (nowish(c) && (!x || isPay(x)) ? payOf(x || pays(c), c.book, (m[1] || m[2]) === "@pm" ? "month" : "year") : null)],
  [`(?:how much|what) does @x pay(?: me)?(?: (@pm|@py))?`, (c, [x], m) => (isPay(x) ? payOf(x, c.book, m[1] === "@pm" ? "month" : "year") : isMoney(x) && x.set.some((e) => e.earns) ? fieldOf("rate", x, c.all) : null)],
  [`what (?:is|are) (?:@pm|@py) (?:pay|income|earnings)`, (c) => payOf(pays(c), c.book, /@pm/.test(c.sk) ? "month" : "year")],
  [`when (?:do i|will i|am i) (?:next )?(?:get paid|paid|getting paid|be paid|get(?: next)? @x|receive(?: next)? @x)(?: next)?(?: (?:from|by|for) @x)?(?: next)?`, (c, [x]) => (!x || isPay(x) ? dueOf(x || pays(c), c.t0) : null)],
  [`(?:when is|what day is|how long until|how long till)(?: next)? (?:@payday|i get paid)`, (c) => dueOf(pays(c), c.t0)],
  [`when (?:did i last get paid|was i last paid|did i last receive @x|was last @x|was last time i got paid)`, (c, [x]) => (!x || isPay(x) ? lastPay(c) : null)],
  [`how much was last @x`, (c, [x]) => (isPay(x) ? lastPay(c) : null)],

  // Saving up for something.
  [`how much (?:have i|did i|do i have)(?: (?:saved|save|put away|put aside|set aside|saved up))+(?: (?:for|toward|towards|in))* @x`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`(?:do i have|have i saved|have i got) enough(?: money)?(?: saved(?: up)?)?(?: (?:for|to))* @x`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`how much is saved (?:for|toward|towards) @x`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`how close am i to(?: (?:reaching|saving for|finishing|hitting|meeting))? @x`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`how (?:far|much)(?: more)?(?: am i| do i)? (?:need|have left|have to save|from|need to save|left to save|have left to save)(?: (?:for|to reach|to hit))? @x`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`(?:am i )?on track(?: (?:for|with|to reach))? @x`, (c, [x]) => (isGoals(x) ? goalsOf(x) : isBudget(x) ? budgetState(x) : null)],
  [`how (?:is|are) @x (?:coming along|coming|going)`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`(?:have i|did i) (?:hit|reached|reach|met|meet|finished|finish|completed|complete)(?: saving(?: for)?)? @x(?: yet)?`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`when (?:will i|do i|can i)(?: (?:reach|hit|meet|finish|complete|have enough|have saved|be done|saving))+(?: for)? @x`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`what is @x at`, (c, [x]) => (isGoals(x) ? goalsOf(x) : x.named ? valueOf(x) : null)],
  [`what am i saving(?: up)? for`, (c) => goalsOf(goals(c))],
  [`how much (?:do i need to|must i|should i|do i have to) (?:save|set aside|put away)(?: @pm)?(?: for @x)?(?: @pm)?`, (c, [x]) => (!x || isGoals(x) ? goalsOf(x || goals(c)) : null)],

  // Room to spend.
  [`(?:do i have|is there)(?: any)? (?:money|anything) left(?: to spend)?(?: @date)?`, (c) => (thisMonth(c) ? safe(c) : null)],
  [`(?:(?:what is|how much is) )?@safe(?: @date)?`, (c) => (thisMonth(c) ? safe(c) : null)],
  [`how much(?: money)? (?:can i|do i have|is)(?: left)?(?: to)?(?: safely)? spend(?: safely)?(?: @date)?`, (c) => (thisMonth(c) ? safe(c) : null)],
  [`how much(?: money)? (?:do i have|is) left(?: to spend)?(?: in @x)?(?: @date)?`, (c, [x]) => (!thisMonth(c) || (!x && !/spend/.test(c.sk)) ? null : !x ? safe(c) : isBudget(x) ? budgetState(x) : null)],
  [`(?:how (?:is|are)|what is|what are) @x(?: (?:looking|going|doing))?(?: like)?(?: @date)?`, (c, [x]) => (isBudget(x) && thisMonth(c) ? budgetState(x) : null)],
  [`(?:did i|have i) (?:go|gone|been|stay|stayed)(?: (?:over|under|within))? @x(?: @date)?`, (c, [x]) => (isBudget(x) && thisMonth(c) ? budgetState(x) : null)],
  [`(?:am i|are)(?: (?:going|gone))? (?:over|within|under|on|sticking to|over any|staying within)(?: any)? @x(?: anywhere)?(?: @date)?`, (c, [x]) => (isBudget(x) && thisMonth(c) ? budgetState(x) : null)],

  // Yearly limits on paying in.
  [`how much (?:more )?(?:room|space)(?: do i have)?(?: left)?(?: do i have)?${ON} @x(?: @date)?`, (c, [x]) => contributionsOf(c, x)],
  [`(?:did i|have i) (?:max out|maxed out|max|maxed|fill|filled)(?: out)? @x(?: @date)?`, (c, [x]) => contributionsOf(c, x)],
  [`how much (?:more )?(?:can i|am i allowed to) (?:contribute|put|add|pay)(?: (?:in|into|to|toward))* @x(?: @date)?`, (c, [x]) => contributionsOf(c, x)],
  [`how much (?:have i|did i) (?:contributed|contribute|put|added|add|paid)(?: (?:in|into|to))+ @x(?: @date)?`, (c, [x]) => (isMoney(x) && x.set.some((e) => (c.book.limits || []).some((g) => g.types.includes(e.type))) ? contributionsOf(c, x) : null)],
  [`(?:(?:what is|how much is|how much) )?@room(?: do i have)?(?: left)?${ON} @x`, (c, [x]) => contributionsOf(c, x)],
  [`how much @x @room(?: do i have)?(?: left)?`, (c, [x]) => contributionsOf(c, x)],
  [`(?:what is )?@x @room`, (c, [x]) => contributionsOf(c, x)],

  // Payments, transfers, and which account a bill uses.
  [`how much (?:have i|did i) (?:paid|pay) (?:on|to) @x(?: so far)?(?: @date)?(?: so far)?`, (c, [x]) => (isMoney(x) && x.set.length && x.set.every((e) => LOAN_TYPES.has(e.type)) ? payments(c, x) : null)],
  [`(?:is|are|does|do) @x (?:on|paid (?:from|with|by)|charged to|billed to|come out(?: from)?|go into|go on) @x`, (c, [b, a]) => (isMoney(a) ? paidFrom(a, b) : null)],
  [`how much (?:have i|did i) (?:paid|pay|put)(?: (?:toward|towards|off|down|against))+(?: on)? @x(?: @date)?`, (c, [x]) => payments(c, x)],
  [`how much (?:have i|did i) (?:paid|pay) @x (?:off|down)(?: @date)?`, (c, [x]) => payments(c, x)],
  [`how much @x (?:have i|did i) (?:paid|pay) (?:off|down)(?: @date)?`, (c, [x]) => payments(c, x)],
  [`(?:have i paid|did i pay|did i make payment on|have i made payment on)(?: off)? @x(?: @date)?`, (c, [x]) => (isMoney(x) && c.spans.length ? payments(c, x) : null)],
  [`(?:when|how much) (?:was|did i make) last payment${ON} @x`, (c, [x]) => lastPayment(c, x)],
  [`when did i last (?:pay|make payment on|make payment to) @x`, (c, [x]) => lastPayment(c, x)],
  [`how much(?: money)? (?:have i|did i) (?:transferred|transfer|moved|move)(?: money)? (to|into|in|from|out)(?: of)? @x(?: @date)?`, (c, [x], m) => transfers(c, x, /^(?:from|out)$/.test(m[1]))],
  [`(?:what|which) @x (?:pays|pays for|covers|is used for|do i use for|do i use to pay|do i use to pay for) @x`, (c, [a, b]) => paidFrom(a, b)],
  [`(?:what|which) @x (?:is|are|does|do) @x (?:on|charged to|billed to|paid (?:from|with|by)|come out|come out from|get charged to|go into|go to|go in|get paid into|land in|deposited(?: in| into| to)?)`, (c, [a, b]) => paidFrom(a, b)],
  [`(?:what|which) @x do i pay @x (?:with|from|on)`, (c, [a, b]) => paidFrom(a, b)],
  [`where (?:does|do|is|are) @x (?:come out|come out from|go|get deposited|land|deposited|charged|get charged|get paid(?: from)?|paid from)`, (c, [b]) => paidFrom(null, b)],
  [`(?:what|how much) (?:comes|goes|is coming|is going|gets paid)(?: out)?${ON} @x(?: @pm)?`, (c, [a]) => (isMoney(a) && a.named ? billsOn(a, bills(c)) : null)],
  [`(?:what|which) @x (?:are|is|come|comes|get|gets|do i pay|do i have)(?: (?:charged|paid|coming|billed|set))?(?: (?:out|on|to|from|with|by|through|up))+ @x`, (c, [b, a]) => billsOn(a, b)],
  [`how often (?:is|am i|does|do i|do)(?: (?:charged|billed|pay|get charged))?(?: for)? @x(?: (?:charged|charge|bill|billed|renew|due|get charged|paid|pay))?`, (c, [x]) => howOften(x)],

  // Net worth over time.
  [`how (?:has|did|is|much has|much did) @nw (?:trending|changed?|changing|grown?|growing|gone(?: up| down)?|go(?: up| down)?|done|do|doing|increased?|decreased?|moved?)(?: @date)?`, (c) => netWorthOver(c, true)],
  [`(?:has|did|is) @nw (?:gone|go|going|been|changed?|grown?|growing|increased?|increasing|decreased?|dropped|risen|up|down|falling|rising)(?: (?:up|down|up or down|going up|going down|growing))?(?: @date)?`, (c) => netWorthOver(c, true)],
  [`(?:what is )?change in @nw(?: @date)?`, (c) => netWorthOver(c, true)],
  [`how much was i worth @date`, (c) => netWorthThen(c)],
  [`(?:what|how much) (?:was|were) @nw(?: @date)?`, (c) => (c.spans.length ? netWorthThen(c) : null)],

  // Other ways of putting the questions above.
  [`what (?:is|are) income(?: (@pm|@py))?`, (c, _, m) => (m[1] ? payOf(pays(c), c.book, m[1] === "@pm" ? "month" : "year") : null)],
  [`when (?:does|do|will|is) @x (?:pay|paying)(?: me)?(?: next)?`, (c, [x]) => (isPay(x) ? dueOf(x, c.t0) : null)],
  [`how much (?:do i get|do i earn|do i make|money do i get)${ON} @x(?: (?:@pm|@py))?`, (c, [x]) => (isPay(x) ? payOf(x, c.book) : null)],
  [`(?:what|which) @x (?:is|are) (?:negative|overdrawn|below zero|in the red|in red)`, (c, [x]) => belowZero(c, x)],
  [`(?:what is |how much is )?@x equity`, (c, [x]) => equity(c, x)],
  [`(?:what is |how much is )?@x (?:valued|recorded|worth)(?: (?:at|for))?`, (c, [x]) => (isMoney(x) || (isHold(x) && x.named) ? valueOf(x) : null)],
  [`what do i pay${ON} @x(?: @pm)?`, (c, [x]) => (isBills(x) ? billsCost(c, x) : isMoney(x) ? fieldOf("min", x, c.all) : null)],
  [`(?:what is|how much is) in @x`, (c, [x]) => (isMoney(x) ? valueOf(x) : null)],
  [`(?:how much|what) do i owe`, (c) => { const d = debtsX(c); return d.set.length ? valueOf(d) : { answer: "You owe nothing that the app has recorded.", counted: "Every debt recorded in the app." }; }],
  [`what is (?:left|remaining)${ON} @x`, (c, [x]) => (isMoney(x) && x.set.every(owed) ? valueOf(x) : isBudget(x) ? budgetState(x) : isGoals(x) ? goalsOf(x) : null)],
  [`(?:what is |how much is )?@pm @x payments?`, (c, [x]) => (isMoney(x) ? fieldOf("min", x, c.all) : null)],
  [`(?:what is |how much is )?limit${ON} @x`, (c, [x]) => fieldOf("limit", x, c.all)],
  [`(?:when|what day|what date) (?:does|do|will) @x (?:charge|bill|come out|get charged|go out|get paid)(?: me)?(?: next)?`, (c, [x]) => (isBills(x) ? dueAsk(c, x) : null)],
  [`(?:what is |how much is )(?:@py|each|every) @x`, (c, [x]) => (isPay(x) ? payOf(x, c.book) : isBills(x) ? billsCost(c, x) : null)],
  [`how much is left to save${ON} @x`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`(?:when|by when) (?:do i need|must i have|is) @x(?: money)?(?: by| for)?`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`(?:what|which) (?:shares|units|coins) do i have`, (c) => listOf(holdingsX(c))],
  [`how much did i (?:put|invest|spend) (?:into|in|on) @x`, (c, [x]) => (isHold(x) && x.named ? fieldOf("basis", x, c.all) : null)],
  [`can i (?:put|add|contribute)(?: (?:more|any|money|any money|more money))?(?: (?:in|into|to))+ @x(?: @date)?`, (c, [x]) => contributionsOf(c, x)],
  [`how (?:is|has|does) @nw (?:compared?|compare)(?: (?:to|with))? @date`, (c) => netWorthOver(c, false)],
  [`is @nw (?:higher|lower|more|less|bigger|smaller|better|worse)(?: than)? @date`, (c) => netWorthOver(c, false)],
  [`when was last @x payment`, (c, [x]) => (isMoney(x) ? lastPayment(c, x) : null)],
  [`have i (?:received|gotten|got|earned|been paid)(?: any)? dividends?(?:${ON} @x)?(?: @date)?`, (c, [x]) => dividends(c, x)],
  [`how much (?:profit|money|gain)?(?: ?(?:did i|have i))? ?(?:make|made)(?: (?:from|by|on))? selling @x(?: @date)?`, (c, [x]) => sales(c, x)],
  [`what @x have i (?:recorded|added|entered)`, (c, [x]) => (x.key ? listOf(x) : null)],
  [`how much interest (?:does|do|is|are) @x (?:earn|earning|pay|paying|make|making)(?: me)?(?: @pm)?`, (c, [x]) => (isMoney(x) && !x.set.some(owed) ? earning(x) : null)],
  [`how much(?: money)? do i have access to`, (c) => liquid(c)],
  [`(?:what|which) @x (?:is|are) @x`, (c, [x, y]) => (y.bank && x.key ? listOf({ ...x, set: x.set.filter((e) => y.set.includes(e)), many: `${x.many} at ${y.bank}`, one: `${x.one} at ${y.bank}` }) : null)],
  [`how (?:big|large|high|much) is @x`, (c, [x]) => (isMoney(x) ? valueOf(x) : isGoals(x) ? goalsOf(x) : isBills(x) ? billsCost(c, x) : null)],
  [`how much (?:more|else) do i owe${ON} @x`, (c, [x]) => (isMoney(x) ? valueOf(x, { only: "owed" }) : null)],
  [`what (?:is|do) (?:it )?i owe${ON} @x`, (c, [x]) => (isMoney(x) ? valueOf(x, { only: "owed" }) : null)],
  [`do i owe(?: (?:anything|any|money|any money))?${ON} @x`, (c, [x]) => (isMoney(x) ? valueOf(x, { only: "owed" }) : null)],
  [`(?:(?:what|which) is )?(${HI}|${LO}) (?:interest|@rate) @x`, (c, [x], m) => (isMoney(x) ? extreme(x, m[1], "@rate") : null)],
  [`(?:what|which) @x (?:is|are) (?:costing|charging)(?: me)? most(?: (?:in )?interest)?`, (c, [x]) => (isMoney(x) ? interestNow(c, x) : null)],
  [`(?:how much|what) (?:does|do) @x cost(?: me)?(?: @pm)?`, (c, [x]) => (isMoney(x) && x.set.length && x.set.every((e) => LOAN_TYPES.has(e.type)) ? fieldOf("min", x, c.all) : isBills(x) ? billsCost(c, x) : null)],
  [`(?:what is |how much is )?@x costing(?: me)?(?: @pm)?`, (c, [x]) => (isBills(x) ? billsCost(c, x) : null)],
  [`am i @x free`, (c, [x]) => (x.key !== "debts" ? null : x.set.length ? valueOf(x) : { answer: "Yes. Nothing is owed on anything the app has recorded.", counted: "Every debt recorded in the app." })],
  [`(?:is|are) @x (?:paid off|clear|cleared)`, (c, [x]) => (isMoney(x) ? valueOf(x, { only: "owed" }) : null)],
  [`how much do i spend${ON} @x @pm`, (c, [x]) => (isBills(x) ? billsCost(c, x) : null)],
  [`how much (?:do|does) @x (?:pay|make|earn)(?: me)?(?: (?:@pm|@py))?`, (c, [x]) => (isPay(x) ? payOf(x, c.book) : null)],
  [`how much (?:will|do) i (?:get paid|be paid|get)(?: next| next time)`, (c) => dueOf(pays(c), c.t0)],
  [`how much(?: money)? do i (?:make|earn|get paid)(?: (?:every|each|per))(?: (?:week|two weeks|2 weeks|other week|paycheck|pay period|@x))`, (c) => payOf(pays(c), c.book)],
  [`(?:how much|what (?:percent|percentage|share|part))(?: @pm)?${ON} @x (?:have i|did i|do i have|is)(?: (?:saved|save|put away|funded|done|finished))*(?: so far)?`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`how much(?: @pm)?(?: more)? do i (?:need|have to save|need to save)(?: @pm)?${ON} @x(?: @pm)?`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`(?:is|are) @x (?:fully |all )?(?:funded|saved|done|finished|reached|complete|on track)`, (c, [x]) => (isGoals(x) ? goalsOf(x) : null)],
  [`(?:how much|what) am i saving(?: up)?(?: @pm)?`, (c) => goalsOf(goals(c))],
  [`(?:what|how much)(?: money)? do i have invested${ON} @x`, (c, [x]) => (isHold(x) || isMoney(x) ? valueOf(x) : null)],
  [`how many (?:shares|units|coins) do i have`, (c) => listOf(holdingsX(c))],
  [`(?:what|which) @x (?:did|is|was|are)(?: (?:doing|up|down))? (best|worst|most)(?: @date)?`, (c, [x], m) => (isHold(x) && nowish(c) ? extremeOf(x, c.spans.length ? "day" : "gain", (m[1] !== "worst") !== /\bdown\b/.test(c.sk)) : null)],
  [`(?:how much|what) (?:is|are) (?:shares|units|stock|coins)${ON} @x(?: worth)?`, (c, [x]) => (isHold(x) && x.named ? holdingValue(x, x.set) : null)],
  [`how much (?:profit|gain|money|loss)(?: (?:have i|did i))?(?: (?:made|make|gotten|got|lost|lose))?${ON} @x`, (c, [x]) => (isHold(x) ? gains(c, x) : null)],
  [`(?:what|which|how many) @x (?:is|are|do i have) (?:in|inside) @x`, (c, [x, y]) => (isHold(x) && isMoney(y) && y.set.length === 1 ? insideOf(c, y.set[0]) : null)],
  [`what do i have and what do i owe`, (c) => overview(c)],
  [`(?:what|which) banks? (?:has|have|holds) (${HI}|${LO}) money`, (c, _, m) => bankMost(c, new RegExp(`^(?:${HI})$`).test(m[1]))],
  [`(?:what|which) @x (?:has|have|holds) (${HI}|${LO}) money`, (c, [x], m) => (x.key === "banks" ? bankMost(c, new RegExp(`^(?:${HI})$`).test(m[1])) : null)],

  // Things people ask that the app does not hold.
  [`(?:(?:what is|what|how is|how good is|show|check|do i have good) )?@score(?: .*)?`, () => NOT_KEPT],
].map(([re, run]) => ({ re: new RegExp(`^(?:${re})$`), run }));

function liquid(c, withNet = true) {
  const rows = c.all.filter((e) => e.pool === "money" && !owed(e) && (DEPOSIT_TYPES.has(e.type) || e.type === "cash" || e.type === "digital_wallet" || e.type === "prepaid_card"));
  if (!rows.length) return { answer: "You have no bank accounts or cash recorded.", counted: "Your bank accounts and cash." };
  return { answer: listed(`You have ${money(sum(rows, (e) => e.value))} in your bank accounts and cash`, rows.map((e) => `${e.label} ${money(e.value)}`), withNet ? `Counting everything you own and owe, your net worth is ${money(c.book.netWorth)}.` : ""), counted: "Your bank accounts and cash now, not investments, things you own or what you owe." };
}
function bankMost(c, high) {
  const by = new Map();
  for (const e of c.all) if (e.pool === "money" && !owed(e) && e.bank) by.set(e.bank, r2((by.get(e.bank) || 0) + e.value));
  const rows = [...by].sort((a, b) => (high ? b[1] - a[1] : a[1] - b[1]));
  if (!rows.length) return { answer: "None of your accounts has a bank name set.", counted: "Your accounts by bank." };
  return { answer: `${rows[0][0]}, with ${money(rows[0][1])}.${rows.length > 1 ? ` Then ${rows.slice(1).map(([b, v]) => `${b} ${money(v)}`).join("; ")}.` : ""}`, counted: "What your accounts hold at each bank, leaving out what is owed." };
}
function billsCost(c, x, each = false) {
  if (!x.set.length) return nothing(x);
  if (each && x.key === "bills") return { answer: joined([listOf(x).answer, billsCost(c, x)?.answer]), counted: "Your active bills and subscriptions." };
  if (x.key === "bills") {
    const set = x.set.filter((b) => b.monthly > 0); const m = r2(set.reduce((s, b) => s + b.monthly, 0)); const left = x.set.length - set.length;
    if (!set.length) return null;
    return { answer: `Your ${set.length} active ${verb(set.length, "bill or subscription costs", "bills and subscriptions cost")} ${money(m)} a month, which is ${money(r2(set.reduce((s, b) => s + b.monthly * 12, 0)))} a year.${left ? ` ${left} on no set schedule ${verb(left, "is", "are")} not counted.` : ""}`, counted: "What your active bills and subscriptions cost, with yearly ones spread over the months." };
  }
  return { answer: `${x.set.map((b) => `${b.label} costs ${billCost(b)}`).join("; ")}.`, counted: `What ${capped(x.set.map((b) => b.label), 6)} ${verb(x.set.length, "costs", "cost")}, as you entered it.` };
}
function budgetState(x) {
  if (!x.set.length) return { answer: "You have no budgets set.", counted: "The budgets on the Plan page." };
  const line = (b) => { const left = r2(b.limit - b.spent); return `${b.label}: ${money(b.spent)} of ${money(b.limit)} spent, ${left < 0 ? `${money(-left)} over` : `${money(left)} left`}`; };
  return { answer: listed("", [...x.set].sort((a, b) => (a.limit - a.spent) - (b.limit - b.spent)).map(line)), counted: `This month's spending against ${x.set.length === 1 ? `your ${x.set[0].label} budget` : "your budgets"}.` };
}
function overview(c) {
  const parts = [reader(c, "net_worth")?.answer, liquid(c, false).answer];
  const owe = debtsX(c).set.filter((e) => e.value > 0);
  if (owe.length) parts.push(valueOf({ set: owe }).answer);
  const cost = bills(c).set.length ? billsCost(c, bills(c)) : null;
  if (cost) parts.push(cost.answer);
  if (pays(c).set.length) parts.push(payOf(pays(c), c.book).answer);
  return { answer: joined(parts), counted: "What you own and owe now, your active bills and your regular pay." };
}
function budgetTotal(x) {
  if (!x.set.length) return { answer: "You have no budgets set.", counted: "The budgets on the Plan page." };
  const line = (b) => `${b.label} ${money(b.limit)} a month, ${money(b.spent)} spent so far`;
  return { answer: x.set.length === 1 ? `${line(x.set[0])}.` : listed(`Your budgets add up to ${money(sum(x.set, (b) => b.limit))} a month`, x.set.map(line)), counted: "The monthly limits you have set, and this month's spending against them." };
}
function insideOf(c, e) {
  const rows = c.all.filter((h) => h.pool === "holdings" && h.parentId === e.assetId);
  if (!rows.length) return valueOf({ set: [e] });
  return { answer: listed(`${e.label} holds ${money(e.value)}`, rows.map((h) => `${h.label}, ${qty(h.quantity)} ${shares(h.quantity)} worth ${money(h.value)}`)), counted: `What is recorded inside ${e.label}.` };
}
const named = (c, x) => { const parts = x.set.slice(0, 6).map((e) => about(c, e)); return parts.every(Boolean) ? { answer: parts.map((p) => p.answer).join(parts.length > 1 ? "\n" : " "), counted: `${capped(x.set.map((e) => e.label), 6)} as the app has ${verb(x.set.length, "it", "them")} now.` } : null; };
function about(c, e) {
  if (e.pool === "income") { const d = nextPayDate(e, c.t0); return { answer: `${e.label} pays ${money(e.amount)} ${CADENCE[e.cadence] || ""}${e.account ? ` into ${e.account}` : ""}.${d ? ` It is next expected on ${dayLabel(d)}.` : ""}`, counted: `Deposits from ${e.label} so far, at their usual amount.` }; }
  if (e.pool === "budgets") return budgetState({ set: [e] });
  if (e.pool === "trips") return listOf({ set: [e], one: "trip by that name", many: "trips by that name" });
  if (e.pool === "tracked") return { answer: `You track ${e.label}${e.price != null ? `, last priced at ${money(e.price)} a share` : ""}.`, counted: "The companies you track." };
  if (e.pool === "goals") return goalsOf({ set: [e] });
  if (e.pool === "holdings") { const v = holdingValue({}, [e]); const g = gainOf([e]); return { answer: `${v.answer} ${g.answer}`, counted: v.counted }; }
  if (e.pool === "bills") { const d = dueOf({ set: [e] }, c.t0); return { answer: `${e.label} costs ${billCost(e)}. ${d.answer}${e.account ? ` It is paid from ${e.account}.` : ""}`, counted: `${e.label} as you entered it.` }; }
  if (e.pool !== "money") return null;
  const parts = [valueOf({ set: [e] }).answer];
  for (const k of ["rate", "avail", "min", "matur"]) { const f = FIELDS[k]; const v = f.on(e) ? f.of(e) : null; if (v != null) parts.push(f.line(e, v)); }
  if (owed(e) && e.due && e.due >= c.t0) parts.push(`The next payment is due on ${dayLabel(e.due)}.`);
  return { answer: parts.join(" "), counted: `${e.label} as the app has it now.` };
}
function dueAsk(c, x) {
  if (isBills(x) && !x.named) {
    const d = x.set.map((b) => ({ b, d: nextBillDate(b, c.t0) })).filter((r) => r.d).sort((a, b) => a.d.localeCompare(b.d));
    if (!x.set.length) return nothing(x);
    if (!d.length) return { answer: "None of your bills has a date set.", counted: "The dates on your bills and subscriptions." };
    // "When is my next bill" is one bill, or all of them on that day.
    const first = d.filter((r) => r.d === d[0].d);
    return { answer: `Next is ${listWords(first.map((r) => `${r.b.label} (${money(r.b.amount)})`))} on ${dayLabel(d[0].d)}.`, counted: "The earliest date on your active bills and subscriptions." };
  }
  if (x.set.some((e) => e.type === "cd") && x.set.length === 1) return fieldOf("matur", x, c.all);
  return dueOf(x, c.t0);
}
function gains(c, x) {
  if (!x.set.length) return x.key ? nothing(x) : null;
  if (x.key === "portfolio" || x.key === "holdings") return portfolio(c);
  return isHold(x) ? gainOf(x.set, c.spans.length ? "today" : null) : null;
}
function split(c) {
  const rows = c.book.split || [];
  const counted = "What your investments are in, by the type you gave each one.";
  if (!rows.length) return { answer: "None of your investments has a type set, so there is no split to show.", counted };
  const total = sum(rows, (r) => r.value);
  return { answer: listed("", rows.map((r) => `${r.bucket} ${money(r.value)} (${total ? pctText((r.value / total) * 100) : "0%"}${r.target != null ? `, target ${r.target}%` : ""})`)), counted };
}
function sales(c, x) {
  if (x && !(x.set.length && isHold(x))) return x.key ? sales(c, null) : null;
  if (c.spans.length > 1) return null;
  const s = c.spans[0]; const syms = x && x.named ? new Set(x.set.map((e) => e.symbol)) : null;
  const rows = (c.book.sales || []).filter((r) => (!s || (r.date >= s.from && r.date <= s.to)) && (!syms || syms.has(r.symbol)));
  const when = s ? ` in ${s.label}` : ""; const counted = `Sales you recorded${when}, against the average cost. This is not a tax figure.`;
  if (!rows.length) return { answer: `No sale is recorded${when}.`, counted };
  const g = sum(rows, (r) => r.gain);
  return { answer: `You ${g >= 0 ? "made" : "lost"} ${money(Math.abs(g))} from ${rows.length} ${verb(rows.length, "sale", "sales")}${when}, which brought in ${money(sum(rows, (r) => r.proceeds))}.`, counted };
}
function dividends(c, x) {
  if (x && !isHold(x)) return null;
  const ids = x && x.named ? new Set(x.set.map((e) => e.id)) : null;
  const h = history(c, (r) => r.kind === "income" && String(r.description || "").startsWith("Dividend from ") && (!ids || ids.has(r.asset_id)));
  if (!h) return null; if (h.early) return EARLY;
  const from = ids ? ` from ${x.set[0].label}` : "";
  const counted = `Dividends you recorded${from} in ${h.span.label}.`;
  return { answer: h.rows.length ? `You recorded ${money(sum(h.rows, (r) => r.amount))} of dividends${from} in ${h.span.label}.` : `No dividends${from} are recorded in ${h.span.label}.`, counted };
}
function lastPay(c) {
  const h = history(c, (r) => r.kind === "income" && !/^(?:Interest|Dividend) from /.test(String(r.description || "")));
  if (!h) return null; if (h.early) return EARLY;
  const counted = "The latest money you recorded as coming in, leaving out interest and dividends.";
  if (!h.rows.length) return { answer: `Nothing is recorded as coming in over ${h.span.label}.`, counted };
  return { answer: `The latest was ${money(h.rows[0].amount)} on ${dayLabel(h.rows[0].occurred_at)}${h.rows[0].description ? ` (${h.rows[0].description})` : ""}.`, counted };
}
function paidIn(c) {
  const h = history(c, (r) => r.kind === "income" && !/^(?:Interest|Dividend) from /.test(String(r.description || "")));
  if (!h) return null; if (h.early) return EARLY;
  return { answer: h.rows.length ? `Yes. ${h.rows.length === 1 ? `${money(h.rows[0].amount)} is recorded on ${dayLabel(h.rows[0].occurred_at)}` : `${money(sum(h.rows, (r) => r.amount))} is recorded over ${h.rows.length} payments`} in ${h.span.label}.` : `Nothing is recorded as coming in for ${h.span.label}.`, counted: `Money you recorded as coming in for ${h.span.label}, leaving out interest and dividends.` };
}
function lastPayment(c, x) {
  if (!isMoney(x) || !x.set.length || !x.set.every(owed) || c.spans.length) return x.set.length ? null : nothing(x);
  const h = history(c, (r) => r.kind === "liability_payment" && isTo(x)(r));
  const who = capped(x.set.map((e) => e.label), 6); const counted = `The latest payment recorded toward ${who}.`;
  if (!h.rows.length) return { answer: `No payment toward ${who} is recorded in ${h.span.label}.`, counted };
  return { answer: `The latest was ${money(Math.abs(h.rows[0].amount))} on ${dayLabel(h.rows[0].occurred_at)}${x.set.length > 1 ? ` (${h.rows[0].description})` : ` to ${who}`}.`, counted };
}
function transfers(c, x, out) {
  if (!isMoney(x) || !x.set.length || x.set.some(owed)) return null;
  const ids = new Set(x.set.map((e) => e.id));
  const h = history(c, (r) => r.kind === "transfer" && ids.has(out ? r.account_id : r.related_account_id));
  if (!h) return null; if (h.early) return EARLY;
  const who = capped(x.set.map((e) => e.label), 6);
  const counted = `Transfers you recorded ${out ? "out of" : "into"} ${who} in ${h.span.label}.`;
  return { answer: h.rows.length ? `You moved ${money(sum(h.rows, (r) => Math.abs(r.amount)))} ${out ? "out of" : "into"} ${who} in ${h.span.label}, over ${h.rows.length} ${verb(h.rows.length, "transfer", "transfers")}.` : `No transfer ${out ? "out of" : "into"} ${who} is recorded in ${h.span.label}.`, counted };
}
function paidFrom(a, b) {
  if (a && !isMoney(a)) return null;
  if (!b.set.length) return nothing(b);
  if (!b.set.every((e) => e.pool === "bills" || e.pool === "income")) return null;
  return { answer: `${b.set.map((e) => (e.account ? `${e.label} ${e.pool === "bills" ? "is paid from" : "goes into"} ${e.account}` : `${e.label} has no account set`)).join("; ")}.`, counted: `The account set on ${capped(b.set.map((e) => e.label), 6)}.` };
}
function billsOn(a, b) {
  if (!isMoney(a) || !isBills(b) || !b.key || !a.set.length) return null;
  const ids = new Set(a.set.map((e) => e.id));
  const rows = b.set.filter((e) => ids.has(e.accountId)); const who = capped(a.set.map((e) => e.label), 6);
  const counted = `Active bills and subscriptions with ${who} set as their account.`;
  return { answer: rows.length ? listed(`${rows.length} ${verb(rows.length, "is", "are")} paid from ${who}`, rows.map((e) => `${e.label} ${billCost(e)}`)) : `No bill has ${who} set as its account.`, counted };
}
const OFTEN = { monthly: "every month", quarterly: "every 3 months", semiannual: "every 6 months", annual: "once a year", weekly: "every week", biweekly: "every 2 weeks", semimonthly: "twice a month", one_time: "just once" };
function howOften(x) {
  if (!x.named || !x.set.length || !x.set.every((e) => e.pool === "bills" || e.pool === "income")) return null;
  return { answer: `${x.set.map((e) => `${e.label}: ${OFTEN[e.cycle || e.cadence] || "on no set schedule"}`).join("; ")}.`, counted: `The schedule set on ${capped(x.set.map((e) => e.label), 6)}.` };
}
function safe(c) {
  const s = c.book.safe; const counted = "Safe to spend, as the Plan page works it out for this month.";
  if (!s) return { answer: "Safe to spend needs at least one budget, and you have none set.", counted };
  const less = [s.upcoming > 0 && `${money(s.upcoming)} of bills still due this month`, s.funds > 0 && `${money(s.funds)} for savings goals`].filter(Boolean);
  const month = monthName(localMonthKey(c.today));
  const room = s.budgetedRoom < 0 ? `your budgets are ${money(-s.budgetedRoom)} over in all` : `${money(s.budgetedRoom)} is left across your budgets`;
  return { answer: `${s.available < 0 ? `Nothing is safe to spend for the rest of ${month}. You are ${money(-s.available)} short` : `${money(s.available)} is safe to spend for the rest of ${month}`}: ${room}${less.length ? `, ${s.budgetedRoom < 0 ? "with" : "less"} ${listWords(less)}${s.budgetedRoom < 0 ? " on top" : ""}` : ""}.`, counted };
}

// Every word the questions themselves are made of. Part of a name that is also
// one of these ("Total" in a fund's name, "Best" in Best Buy) never picks that
// record out on its own: "my total balance" is not a question about the fund.
let vocab = null;
function vocabulary() {
  if (!vocab) vocab = new Set([...SHAPES.map((s) => s.re), ...FIELD_WORDS.map((f) => f[0]), ...KINDS.map((k) => k[1]), FILLER, HAVE, POLITE].flatMap((re) => wordsOf(re.source.replace(/\\b|\?[:=!]|\?<[!=]/g, " "))));
  return vocab;
}

/**
 * Answer a question from the app's records: { answer, counted }, or
 * { needs: "snapshots" } when it is about net worth over time and `book` has
 * none loaded, or { decline: reason }, or null when it is not a question this
 * understands word for word. `data` is what runQuery() takes.
 */
export function answerRecords(question, book, data, { today = new Date() } = {}) {
  const f = readRecords(question, book, { today });
  if (!f) return null;
  const c = { sk: f.skeleton, q: plain(question), spans: f.spans, all: entities(book), book, data: { ...data, today }, today, t0: localDateISO(today) };
  return shaped(c, f);
}

/**
 * The same records for a WRITTEN answer ("should I pay off the card or
 * save?"), with every figure, count and date in them, so the answer can be
 * checked against them (verifyAnswerFigures, wiki.js). No stock or fund is
 * named here: the prompt tells the model there is none, which is what stops
 * it saying anything about one.
 */
export function recordsContext(book) {
  const rows = book.money || []; const has = rows.filter((e) => !owed(e)); const owe = rows.filter((e) => owed(e) && e.value > 0);
  const figures = []; const dates = [];
  // Written out as they should be read, so the model has nothing to format.
  const cash = (v) => { if (v == null) return null; figures.push(Math.abs(r2(num(v)))); return money(v); };
  const rate = (e) => { if (e.rate == null) return "not recorded"; figures.push(num(e.rate)); return `${num(e.rate)}%`; };
  const day = (iso) => { if (!iso) return null; dates.push(iso); return iso; };
  const context = {
    net_worth: cash(book.netWorth),
    total_owed: cash(sum(owe, (e) => e.value)),
    accounts_and_things_owned: has.map((e) => ({ name: e.label, type: e.typeLabel || e.type, value: cash(e.value), ...(e.earns ? { interest_rate_it_earns: rate(e) } : {}) })),
    debts: owe.map((e) => ({ name: e.label, type: e.typeLabel || e.type, owed: cash(e.value), interest_rate_it_charges: rate(e), minimum_payment: cash(e.minimum), limit: cash(e.limit), next_due: day(e.due) })),
    bills: (book.bills || []).map((b) => ({ name: b.label, amount: cash(b.amount), how_often: OFTEN[b.cycle] || "no set schedule", next_date: day(b.next) })),
    regular_pay: (book.income || []).map((i) => ({ name: i.label, amount: cash(i.amount), how_often: OFTEN[i.cadence] || null, a_year: cash(i.yearly || null) })),
    savings_goals: (book.goals || []).map((g) => ({ name: g.name, target: cash(g.target), saved: cash(g.saved), still_needed: cash(g.remaining), needed_by: day(g.targetDate), needed_each_month: cash(g.monthlyNeeded) })),
    budgets_this_month: (book.budgets || []).map((b) => ({ category: b.category, limit: cash(b.limit), spent: cash(b.spent) })),
    safe_to_spend_this_month: book.safe ? cash(book.safe.available) : null,
  };
  return { context, figures, dates, counts: [has.length, owe.length, (book.bills || []).length, (book.income || []).length, (book.goals || []).length, (book.budgets || []).length] };
}

/**
 * What the app holds about whatever a question names, for a question no part
 * of the app could answer exactly. Never presented as the answer: the caller
 * labels it as related records.
 */
export function relatedRecords(question, book, data, { today = new Date() } = {}) {
  const f = readRecords(question, book, { today });
  if (!f) return null;
  const c = { sk: f.skeleton, q: plain(question), spans: [], all: entities(book), book, data: { ...data, today }, today, t0: localDateISO(today) };
  const parts = []; const seen = new Set();
  const add = (got) => { if (got?.answer && !parts.includes(got.answer)) parts.push(got.answer); };
  for (const x of f.xs.slice(0, 3)) {
    const fresh = x.set.filter((e) => !seen.has(e.id || e.label));
    if (!fresh.length) { if (x.key && !x.set.length) add(nothing(x)); continue; }
    fresh.forEach((e) => seen.add(e.id || e.label));
    add(x.key === "portfolio" ? portfolio(c) : fresh.length <= (x.key ? 1 : 4) ? named(c, { set: fresh }) : listOf({ ...x, set: fresh, many: x.many || "matching records" }));
  }
  // The field asked for, across what was named or across everything with one.
  const on = f.xs.length ? { set: [...new Set(f.xs.flatMap((x) => x.set))], many: "records" } : null;
  for (const [re, key] of [[/@rate|\binterest\b/, "rate"], [/@limit|@avail|@util|\bcredit\b/, "avail"], [/@min/, "min"], [/@stmt/, "stmt"], [/@matur/, "matur"]]) {
    if (re.test(f.skeleton) && (!on || on.set.length > 1)) add(fieldOf(key, on, c.all));
  }
  if (/@due/.test(f.skeleton) && on) add(dueOf(on, c.t0));
  if (/@nw/.test(f.skeleton)) add(reader(c, "net_worth"));
  if (/@safe/.test(f.skeleton)) add(safe(c));
  if (/@alloc/.test(f.skeleton)) add(split(c));
  return parts.length ? joined(parts.slice(0, 4)) : null;
}

function shaped(c, f) {
  for (const s of SHAPES) {
    const m = f.skeleton.match(s.re);
    if (!m) continue;
    const got = s.run(c, f.xs, m);
    if (got) return got;
  }
  return null;
}
