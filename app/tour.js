// ============================================================================
// First-run guided tour: what each page's steps are, and which of them can
// actually be shown right now.
//
// Data + pure logic only, no DOM and no sb.from(...) - same separation every
// other logic module here keeps (see the project notes' JS style section). app.js
// owns the spotlight positioning, the card rendering and the persistence;
// this file owns what the tour SAYS and which steps survive filtering.
//
// A step's `target` is an element id. `placement` is a preference only -
// app.js flips it when there isn't room, so a step near the bottom of the
// viewport still gets a readable card.
//
// **A step whose target is missing or hidden is dropped, not shown empty.**
// That is the whole reason visibleSteps() exists: a large share of this app's
// cards only appear once real data exists (the budget warning, Market
// overview, Realized gain/loss), and a brand-new user -
// exactly the person taking this tour - has none of it. Pointing an arrow at
// a collapsed or absent element is worse than skipping it silently.
// ============================================================================

// `diagram` on the first step of each page names the help modal's existing
// per-page SVG. app.js clones that node into the tour card rather than this
// file restating the layout: it is already written, already in the app's colours, and
// already kept current, so a diagram here could only ever drift from it.
export const TOUR_STEPS = {
  log: [
    {
      target: "logView",
      diagram: "helpDiagramLog",
      title: "Welcome",
      body: "This app keeps track of your money: what you spend, what you have, and what you owe. Nobody else who uses it can see yours, and it can never move your real money. This page is called Log, and here is what is on it, top to bottom.",
      placement: "center",
    },
    {
      target: "nav",
      title: "The four pages",
      body: "Log is the one you are on: your day-to-day money, including bills. Plan is for deciding what happens next: a spending limit, money to put aside for something big, and where your balance is heading. Reports turns what you have entered into charts. Investments shows how the stock market is doing, and any money you have invested. Whichever page you leave off on is the one you come back to. A blue dot beside a name means something on that page is new or needs a look.",
      placement: "bottom",
    },
    {
      target: "logTotals",
      title: "Your numbers at a glance",
      body: "How much you have spent so far this month, how many things you have written down, and how much has come in this month. The Income tab lists what came in.",
      placement: "bottom",
    },
    {
      // Dropped once a bank is connected, and for accounts that can't connect
      // one: the card is hidden for both.
      target: "bankStartCard",
      title: "Connecting your accounts",
      body: "Press this to sign in to your bank or investment company, and the app reads your accounts there for you. New purchases wait in a list, and nothing counts until you save it. What you have invested, and what you owe on a loan, update by themselves. It can only read, so it can never move your money.",
      placement: "bottom",
    },
    {
      // Dropped by visibleSteps() whenever the strip is hidden, which is the
      // normal state: it only exists while something is set up but not
      // running, so this step is only ever read by someone looking at it.
      target: "setupStrip",
      title: "Things to finish",
      body: "This box only shows up when something is set up but not working yet, like a bill with no account to pay from, or pay with nowhere to go. Each line has a button that takes you straight to the fix. Not now puts a line away on this device. When nothing is left, the box goes away by itself.",
      placement: "bottom",
    },
    {
      target: "logSubTabs",
      title: "Four tabs on this page",
      body: "Spending is what you bought. Income is what came in. Bills is anything that charges you on a schedule, like a phone plan. Overview is what you have and what you owe. The three numbers above stay put whichever tab you are on, and the app remembers which one you were last using.",
      placement: "bottom",
    },
    {
      target: "quickAddCard",
      subtab: "logSubSpending",
      title: "Writing down something you bought",
      body: "Type it however you would say it out loud, like \"14 lunch chipotle debit\". The app pulls out the amount, where you spent it, and which card or account you used, then shows you what it worked out before saving. Nothing is saved until you press Save, so it is safe to experiment. If you are travelling, pick the trip in the Trip box to keep that spending together. If you have a file of transactions from your bank, Import CSV brings those in instead. Money received is the other direction: money that came IN once, like a side job or a gift.",
      placement: "bottom",
    },
    {
      // The other half of bankStartCard's step: shown once one is connected.
      target: "banksCard",
      subtab: "logSubSpending",
      title: "Your connected accounts",
      body: "The banks, cards, investments and loans the app reads for you. New purchases and deposits wait in a list, and nothing counts until you save it. Connect adds another.",
      placement: "top",
    },
    {
      target: "recentHistoryCard",
      subtab: "logSubSpending",
      title: "Everything you have written down",
      body: "A list of everything, newest first, which you can search or narrow down. Tap any item to change it if you got something wrong. Every row also has an undo arrow that removes it and puts your balance back the way it was.",
      placement: "top",
    },
    {
      target: "moneyInCard",
      subtab: "logSubIncome",
      title: "What came in",
      body: "Under the Income tab, everything you received: pay, deposits from a connected bank, interest, a gift. The figure on top is this month. Money received adds something that came in once.",
      placement: "bottom",
    },
    {
      target: "incomeSourcesCard",
      subtab: "logSubIncome",
      title: "Telling the app about your pay",
      body: "Add your paycheck once: how much, how often it arrives (weekly, every two weeks, twice a month, monthly, or one time only), which account it lands in, and when it is next due. After that the app adds it for you each time, so you do not have to remember. If that account is connected, the deposit comes from your bank instead, so it is never counted twice.",
      placement: "top",
    },
    {
      target: "addSubBtn",
      subtab: "logSubBills",
      title: "Bills that charge you every month",
      body: "Under the Bills tab, add anything that takes money on a schedule: a phone plan, streaming, insurance, rent. Tell the app once, with the account it comes out of and the date it is next due, and it records the charge each time, so your balances stay right without you doing anything. On a connected account the bank's own charge is used instead, so nothing is counted twice. Leave the account off and it is only a reminder. A payment that keeps coming back is offered here, ready to add with one tap.",
      placement: "bottom",
    },
    {
      target: "netWorthCard",
      subtab: "logSubOverview",
      title: "Net worth, in plain terms",
      body: "Net worth is just everything you have, minus everything you owe. If you have $500 in the bank and owe $200 on a card, your net worth is $300. It can be a negative number, which is normal and very common, especially with student loans. This updates itself from everything listed below it. Once a month, press Check balances to compare each figure with your bank and correct any that have drifted.",
      placement: "top",
    },
    {
      target: "accountsCard",
      subtab: "logSubOverview",
      title: "Accounts: where your money sits",
      body: "Add each bank account, card or wallet you actually use. You pick the type and the bank, and the app sets up the rest. These are how you answer \"what did I pay with\" when you write down a purchase. Each type also tells you its real-world rules, like needing to be 18 to open it.",
      placement: "top",
    },
    {
      target: "assetsCard",
      subtab: "logSubOverview",
      title: "What you have, and what you owe",
      body: "Two lists. One is what you have that is worth money: savings, a car, investments. The other is what you owe, like a credit card balance or a loan. Both feed into the net worth number above. You do not need to fill in everything at once; add what you know and come back later.",
      placement: "top",
    },
    {
      target: "helpLogBtn",
      title: "If you get stuck",
      body: "Every page has this Help button. It explains each part of that page in more detail, and you can replay this walkthrough from there any time. Next to it is Feedback, for telling us something is broken or suggesting a change, and we read every one. You will not lose anything by clicking around, so have a look.",
      placement: "bottom",
    },
  ],

  plan: [
    {
      target: "planView",
      diagram: "helpDiagramPlan",
      title: "Planning ahead",
      body: "The other pages record what already happened. This one is about what happens next: a limit you want to stick to, money to put aside for something big, and where your balance is heading. Nothing here moves any of your money on its own. It only does the arithmetic and shows you.",
      placement: "center",
    },
    {
      target: "safeToSpendCard",
      title: "How much you can still spend",
      body: "Once you have set at least one limit below, this shows what is actually left to spend: what is under your limits right now, minus anything already coming due before the month ends and anything you are setting aside. If you have gone over on something, that counts against this number and the card says so. It will not tell you money is free to spend when it already went somewhere.",
      placement: "bottom",
    },
    {
      target: "sinkingFundsCard",
      title: "Saving up for something",
      body: "Some costs do not come every month: car registration, a yearly insurance bill, presents. Put in the total and when you need it by, and the app works out how much to put aside each month so it is already covered when it arrives. Nothing here moves your money; it only keeps track of what you have set aside.",
      placement: "bottom",
    },
    {
      target: "budgetsCard",
      title: "Setting a spending limit",
      body: "If you want to cap how much you spend on something each month, say $200 on eating out, set it here, and tap a budget's name later to change it. The app warns you as you get close, not only once you have gone over, and the warning shows up on the Log page where you are actually spending. You can also tag a category as a need, a want, or savings. A small bar then shows how your budget divides between the three, and under it each one says what you have actually spent against what you set aside for it, so you can see whether the plan is holding up. Tagging is optional: some categories are honestly both, and an untagged one is simply left out rather than guessed at.",
      placement: "bottom",
    },
    {
      target: "forecastChart",
      title: "Where your balance is heading",
      body: "Pick an account and see the next 30 days, built only from bills and pay you have already told the app about. It does not try to guess your everyday spending, so treat it as the floor rather than a prediction.",
      placement: "top",
    },
    {
      target: "helpPlanBtn",
      title: "More on this page",
      body: "Help explains each card in more detail, and you can replay this walkthrough from there any time.",
      placement: "bottom",
    },
  ],

  reports: [
    {
      target: "reportsView",
      diagram: "helpDiagramReports",
      title: "Seeing where your money went",
      body: "This page takes everything you have written down and turns it into charts and totals, so patterns are easier to spot than in a long list. You do not need to set anything up. It fills in as you use the app.",
      placement: "center",
    },
    {
      target: "tripsCard",
      title: "What a trip cost",
      body: "Going away somewhere? Make a trip here with its name and dates, then pick it when you write down what you spend. Its report shows what the whole trip cost, how much a day, and where the money went. It is only a label, so your monthly totals still count the spending as usual.",
      placement: "bottom",
    },
    {
      target: "monthSel",
      title: "Pick a month, or a whole year",
      body: "Most of this page shows whichever month you choose here, so you can look back at any point. Press Year to see a whole year added up instead. The three charts at the bottom do not follow it, because they show how things have moved over time.",
      placement: "bottom",
    },
    {
      target: "reportTotals",
      title: "The three totals",
      body: "What you spent in the month you picked, how much of that was subscriptions, and a third that changes with what you have recorded: what a normal month costs you, or what you have left over after paying for everything once the app knows about any money coming in. The small line underneath always says how many months it is based on, so a figure resting on very little is obvious.",
      placement: "bottom",
    },
    {
      target: "insightsCard",
      title: "A report for each month",
      body: "On the evening of a month's last day, the app writes that month up for you: what you spent, the biggest category, and anything that stood out. Every figure is counted from your own records. Only the suggestion at the end is written by an AI model.",
      placement: "bottom",
    },
    {
      target: "qaCard",
      title: "Just ask a question",
      body: "Type a plain question about anything you have written down, like \"how many accounts do I have\" or \"how much did I spend on food last month\", and tap the arrow. The figure is counted from your own records, and the answer says what it counted. If there is no exact answer, the app says so instead of guessing.",
      placement: "bottom",
    },
    {
      target: "rptExpListCard",
      title: "That month's list",
      body: "Everything from the month you picked. Tap one to change it, or tick several to change them together. CSV and Print/PDF save a copy outside the app; both ask you to confirm first, since that puts your spending somewhere anyone with the device can read it.",
      placement: "top",
    },
    {
      target: "breakdownCard",
      title: "Where it went",
      body: "The same spending as a picture. The buttons on this card switch between what it went on, which account it came from, and how you paid.",
      placement: "top",
    },
    {
      target: "budgetActualCard",
      title: "How a past month went",
      body: "The Budgets card on the Plan page is always about the month you are in. This one looks back: pick any month above and it shows what you actually spent against the limits you had set at the time. It uses that month's own limits, not the ones you have now, so raising a limit today never makes a past month look better than it was. Pick a whole year and it adds up the months that were recorded, and tells you how many that was. A month from before you started budgeting has no record, and says so rather than guessing.",
      placement: "top",
    },
    {
      target: "trendCard",
      title: "How things have moved",
      body: "What came in against what went out over the last six months. Under it, one account's balance over time, and your net worth over time. These three ignore the month picker on purpose. They are about the whole run of your history, not one month.",
      placement: "top",
    },
    {
      target: "helpReportsBtn",
      title: "More on this page",
      body: "Help explains each chart one at a time, and which ones ignore the month picker.",
      placement: "bottom",
    },
  ],

  invest: [
    {
      target: "investView",
      diagram: "helpDiagramInvest",
      title: "Investments",
      body: "A new account opens here, because this page has something to show before you have typed anything: how the stock market did today, which is the same for everyone. If you have money invested, whether in a retirement account through work or in shares you have bought, this page tracks that too. If you do not, nothing else depends on it. Importantly, this app never tells you what to buy or sell. It only shows you the numbers.",
      placement: "center",
    },
    {
      // A new account lands on this page, so this tour is the first one it
      // sees and has to say where the everyday part of the app is. Without it
      // someone could finish this walkthrough and never learn Log exists.
      target: "navLog",
      title: "Where the everyday part is",
      body: "Log is where you write down what you spend, your bills, what you have and what you owe. A blue dot beside it means something there is set up but not working yet. Beside the other pages, a blue dot means something new to look at. Go there when you are ready, it has its own short walkthrough.",
      placement: "bottom",
    },
    {
      target: "investTabBar",
      title: "Two halves",
      body: "Market is about the stock market generally: things that are true for everyone, whether or not you own any of it. My portfolio is only your own money. Each is one short page, and a card with nothing to show yet stays out of the way.",
      placement: "bottom",
    },
    {
      // `subtab` names the top-level tab panel: visibleSteps() drops a step
      // whose target has no client rects, and a hidden tab's children have
      // none. The tour switches to it before pointing.
      target: "marketOverviewCard",
      subtab: "investTabMarket",
      title: "The market today",
      body: "How the big parts of the US stock market did today. Under it are the companies you track, and the day's biggest moves among about 500 large US companies. Tap a company you own or track to see a chart of its price.",
      placement: "bottom",
    },
    {
      // The wrapper, not the Edit list button: that button is inside a card
      // that hides itself while it has nothing to show, which is the state a
      // first-run reader is most often in. The wrapper always holds either
      // the card or its empty state, and both carry the button.
      target: "trackedArea",
      subtab: "investTabMarket",
      title: "Choosing what to follow",
      body: "This card is built from your own list of companies, and so are the price charts. The rest of the Market tab is the market as a whole and does not use it. Use the button on this card to add any you want to keep an eye on. Anything you already own is added for you automatically. You can also put them in whatever order you like: drag a row by the handle on its left, or tap that handle and use the up and down arrow keys.",
      placement: "bottom",
    },
    {
      // Hidden until something is owned, which is the right call: a summary
      // of nothing is not worth a step, and the next step covers getting
      // started.
      target: "investHealthCard",
      subtab: "investTabPortfolio",
      title: "The short version",
      body: "What everything you own is worth, and what it has been worth over time. Under the chart, a few plain sentences built from real numbers, never a made-up rating. After the market closes, a short note on how your own things did that day. The figures are worked out by this app, and the wording comes from an AI model on a computer belonging to the person who runs this app, not from an AI company.",
      placement: "bottom",
    },
    {
      // Targets the card, which is always there: with nothing owned it says
      // how to add an account, which is exactly the reader this is for.
      target: "investHoldingsCard",
      subtab: "investTabPortfolio",
      title: "What you own",
      body: "One row per thing you own, under the account holding it: what it is worth now, a small picture of the last month, how much it moved today, and what you have made or lost on it. An account you have connected fills this in by itself. Tap a name for a chart of its price. To change the order, drag a row by its handle, or tap the handle and use the arrow keys. What you have sold, how much more a retirement account can take this year, and a target mix you can set appear under this card once there is something to show.",
      placement: "bottom",
    },
    {
      target: "helpInvestBtn",
      title: "More on this page",
      body: "Every card here also has a small \"i\" you can tap for an explanation of that card, and Help covers the whole page.",
      placement: "bottom",
    },
  ],
};

export const TOUR_VIEWS = Object.keys(TOUR_STEPS);

/**
 * Steps that can actually be pointed at right now.
 *
 * `isShowable(step)` is supplied by app.js (it needs the DOM); this stays
 * pure so the filtering rule itself can be tested without a browser. A step
 * is kept only when its target both exists and is currently visible - see
 * this file's header for why a hidden target must be dropped rather than
 * shown.
 *
 * It takes the whole STEP, not just the target id, because a step carrying
 * `subtab` lives behind a sub-tab panel that is very often hidden right now.
 * Such a step is genuinely reachable (app.js switches to that panel before
 * showing it), so the caller needs the panel id to answer correctly.
 *
 * @param {Array<object>} steps
 * @param {(step: object) => boolean} isShowable
 * @returns {Array<object>}
 */
export function visibleSteps(steps, isShowable) {
  if (!Array.isArray(steps)) return [];
  return steps.filter((s) => s && s.target && isShowable(s));
}

/**
 * Clamp a step index into range. Returns -1 for an empty tour so callers can
 * treat "nothing to show" as a single case rather than guarding separately.
 */
export function clampStep(index, total) {
  if (!Number.isFinite(total) || total <= 0) return -1;
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(Math.trunc(index), total - 1));
}
