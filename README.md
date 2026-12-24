# Personal Finance Tracker

A private app for tracking where your money goes, what you own and owe, and
what your investments are doing, deliberately kept small enough that one person
can understand all of it.

It has a small number of users for now, and the reason is cost rather than
who is allowed in: everything runs on free tiers, which have real limits (see
[What it costs to run](#what-it-costs-to-run)). Anyone can make an account.
What nobody can do is see anyone else's information, and that is enforced by
the database itself rather than by the app (see [Privacy](#privacy)).

It runs for **$0 a month with no credit card on file anywhere**, which is a
design constraint rather than a boast: it shapes what the app is allowed to
depend on, and a good deal of what follows exists because of it.

This is not a commercial product: there is no company behind it and nothing
to pay for. The code is published so anyone can check how it works, and so
anyone who would rather run their own copy can.

---

## What it does

**Record spending quickly.** Type `$14 lunch chipotle debit` into one box and
it works out the amount, the merchant, the category and which of your accounts
you paid from. That runs on a keyword parser built into the app, so it works
offline and with no setup. If you point the app at a language model on your own
machine, a second pass fills in whatever the parser missed.

**Import from your bank.** Feed it a CSV, TSV or Excel export and it detects
the columns, the date format, whether amounts are US or European style, and
which rows you have already imported. Files with no header row are handled too.
Every row is categorised before you confirm, so you can see what you are
getting rather than finding out afterwards. Correcting a category teaches the
app that merchant for next time.

**Or connect the bank itself, on accounts allowed to.** New purchases are read
from the bank and wait in a list to be added with one tap. Each is checked
against the records first, so a purchase already typed in, a bill the app
already wrote down, or the two ends of one card payment is never counted twice.
A connected investment or retirement account goes further: what it holds is
copied from the company on every read, with nothing to type or approve.
It can only read, never move money, and the bank password is typed on the
bank's side, never here. The free plan it uses allows ten connections for the
whole app, for good, so it is switched on per account rather than for everyone.

**Track what you own and owe.** Around 24 kinds of account, from checking and
savings through credit cards, mortgages, 401(k)s and HSAs. Net worth is assets
minus tracked debts, and every balance changes only through a real, dated,
undoable entry. If you would rather correct balances once a month than log
every purchase, a check-in lists every balance you keep by hand on one sheet,
and a short list on the first page says what is set up but cannot run yet.

**Plan ahead.** Per-category budgets that warn before you go over rather than
after, tagged as needs, wants or savings so you can see the shape of the plan
they add up to, a "safe to spend" figure that nets off bills already committed,
sinking funds for costs that do not arrive monthly, and a 30-day cash-flow
projection.

**See what a trip cost.** Name a trip ("New York 2026"), give it its dates and,
if you like, a budget, and tag spending to it as you go (once a trip has both
its dates, spending dated during it starts on that trip). Its report gives the
total, the amount per day while you were there (with flights and hotels booked
ahead counted in the total but not the daily figure), a day-by-day chart, what
it went on, which card paid, and what you paid in local money. While you are
away the Log page says which day of the trip it is and how much budget is
left per remaining day. Tagging never changes a balance or a monthly total.

**Follow your investments.** Holdings priced every fifteen minutes while the
market is open, laid out the way a phone's stocks list is and in whatever order
you drag them into, a daily written recap of what moved and why, the biggest
movers across the whole market rather than only the stocks you hold, and a
target allocation you set yourself. For an account with a yearly IRS limit, what
you spend buying inside it counts towards that limit on its own and a purchase
that would take you over is refused, so the figure is worked out rather than
remembered.

**Find cheaper subscriptions.** The app knows which plans you might qualify for
from what your profile says: a current student, a teacher, someone working in
healthcare, military or veteran status. When a cheaper plan you can actually
get exists, it says so and says which detail qualified you.

**Ask about your own money.** "How many accounts do I have", "when is my card
due", "when will I be debt free", "how much did I spend on food last month",
"how has my net worth changed this year". Questions about what you hold
(accounts, debts, bills, pay, goals, budgets, investments, net worth) are
answered instantly from your records with no AI at all, and only when every
word of the question is accounted for. A spending question the app cannot read
on its own is read by a model into a small query, which the app checks against
its own reading of the dates, places, accounts and amounts before counting.
Every answer says what it counted and how it was produced. When there is no
exact answer you get a reason, or what your records say about the thing you
named, clearly labelled as not the answer.

**Get your data out.** Every page exports to CSV, Excel or JSON, reports print
to PDF, and a single button downloads everything you have ever recorded.

---

## What it costs to run

Every outbound call the project makes, and what it costs. Re-verified
2026-09-02.

| Component | Free tier | Credit card? |
|-----------|-----------|--------------|
| Supabase (database, auth, row-level security) | 500 MB Postgres, ~5 GB egress | No |
| Cloudflare Workers (hosting and the price proxy) | 100k requests/day | No |
| Cloudflare Tunnel (reaching the home machine) | Yes | No |
| Ollama + Gemma (language model, local; also writes the market recap when Gemini is busy) | Your own hardware | No |
| jsDelivr (three JavaScript libraries) | Public CDN | No |
| Tavily (subscription pricing and the day's market headlines) | 1,000 credits/month | No |
| Gemini (text extraction, written recaps, tried first) | 20 requests **per day** | No, and deliberately no billing account |
| Finnhub (share prices, company news) | 60 calls/min | No |
| Alpha Vantage (market-wide movers) | 25 requests/day | No |
| Plaid (reading a connected bank, optional) | 10 connections in total | No |
| Installed as a web app rather than a native one | Yes | No, avoids Apple's $99/yr |
| Email and password sign-in rather than SMS | Yes | No, texts cost money |

**What actually makes this safe is that no card is on file anywhere, not that
usage stays under the caps.** With no payment method attached, exceeding a free
tier makes requests *fail*. It cannot produce a bill.

That is why the rule is "no card anywhere" rather than the softer "nothing that
actually bills us". Consider the Brave Search API, which in February 2026
converted the card it had promised would "only be used to confirm your identity
and will not be charged" into an active billing instrument with no published
spending cap. A promise not to charge a stored card is a reversible policy, not
a guarantee.

Two things here are genuinely not free and are not vendor charges:
**electricity, and the home machine itself**, which runs the language model and
the scheduled background jobs.

---

## How it is put together

Three zones, which are also the three privacy boundaries:

```
┌──────────────────────┐        store & read          ┌──────────────────────────┐
│  Phone or browser    │ <──────────────────────────> │  Supabase (cloud)        │
│  · quick entry       │                              │  · Postgres + Auth       │
│  · charts & reports  │                              │  · Row-Level Security    │
│  installed as an app │ ──────┐                      │  per-user data isolation │
└──────────────────────┘       │ parse text, answer   └──────────────────────────┘
                               ▼ questions
                        ┌──────────────────────────┐
                        │  Home machine            │
                        │  · Gemma via Ollama      │
                        │  · scheduled agents      │
                        │  reachable via a tunnel  │
                        └──────────────────────────┘
```

The **browser** holds no secrets beyond your own session. **Supabase** is the
source of truth and where privacy is actually enforced. The **home machine** is
optional enrichment that never blocks the app: with it switched off, everything
still works apart from the written summaries and the live price refresh.

**Written summaries cost nothing either way.** Each one is asked of Gemini first
and, when Gemini's free tier is busy or out for the day, of the local model
instead. Every figure in what comes back has to match a figure the script
handed over, or the summary is thrown away rather than shown.

**The home machine keeps itself current.** Every 15 minutes it fetches this
repository, checks that each script at least parses, and only then copies the
new versions into place, so a change pushed here reaches the scheduled jobs
without anyone logging in to it. A version that fails the check is refused and
the last good one keeps running.

**No build step.** The front end is plain HTML, CSS and JavaScript modules
loaded directly by the browser. There is no bundler, no framework and no
`package.json`. You can read a file and know that is exactly what runs. Three
libraries load from a CDN: the Supabase client, Chart.js and PapaParse.

The database schema lives in [`supabase/`](supabase/) as numbered migration
files, applied in order and never edited afterwards, so the history of why the
shape changed stays readable.

---

## Privacy

Each person sees only their own data. That is enforced by row-level security in
Postgres on every table, so it holds even if the application code has a bug,
and it is checked on every single request rather than trusted once at sign-in.
Because anyone can make an account, this covers more than balances and
transactions: no account can see which stocks or funds anyone else owns or
follows, or which subscriptions they pay for. Market data is shared only for
20 well-known companies and four index funds, which are fetched every time
whoever follows them. Any other company's prices, news and facts are fetched
and stored separately for each account that follows it, so nothing you see
depends on, or reveals, what anyone else follows. The daily market recap is
written only about those 20 companies, and each person's own "biggest moves"
are worked out from their own prices. A record can only point at its owner's
own accounts and purchases, so nobody can attach anything to someone else's.
Each account also has limits on how much it can store and how many companies
it can follow, so no single account can fill the shared free database or use
up the free price service for everyone.

Your transactions, balances and notes are never given to an AI company or
anyone else to use. Questions about your spending, and the daily note on what
you own, are written by a model on the home machine, not by a cloud AI service;
they reach it through a Cloudflare tunnel, and the database itself is hosted by
Supabase. What does leave is deliberately impersonal: share symbols (never
amounts) sent to a price service, and the names of a short, fixed list of
well-known subscription services looked up against public pricing pages for
everyone, whatever anyone subscribes to.

The one exception is a connected bank, for an account that has chosen it. Plaid
then handles the accounts ticked there (cards, bank accounts, investments and
loans, all on one connection) with their balances, transactions and holdings on
the way here. The key that lets this app read them is encrypted with a secret
only the Cloudflare Worker holds, and tied to that person and that connection, so a copy of the database,
or a backup of it, opens nothing. The browser never receives it. Disconnecting
tells Plaid to stop and erases the key.

There is no analytics, no tracking, and nothing sets a cookie. The app itself
has a plainer version of all this under **Profile → Your data and privacy**,
including the part people most need to know: whoever runs the app holds a key
that can read the whole database.

---

## Running your own copy

[**SETUP.md**](SETUP.md) walks through it end to end: creating a free Supabase
project, applying the schema and security policies, wiring in your own keys,
deploying to Cloudflare, and installing it on a phone. The optional home-machine
pieces are covered there too, along with a mock server so you can try the
natural-language entry without setting one up.

You will need your own Supabase project and your own API keys. Nothing in this
repository contains credentials, and `app/config.js` is deliberately not
committed.

---

## What it deliberately does not do

- **No bank connection by default, and nothing added without you.** Connecting
  one means a company in between that can read those accounts, so typing in or
  importing a file stays the normal way, and a connected bank only ever fills a
  waiting list: no purchase counts until it is saved from there. The holdings of
  a connected investment account, and what is owed on a connected loan, are the
  only things that update by themselves.
- **No investment advice.** The app shows you your own numbers and general,
  widely published information. It will not tell you what to buy or sell, and
  it will not invent a score to summarise how you are doing.
- **No native app.** It installs to a home screen as a web app, which is what
  keeps it free of an Apple developer account.
- **No multi-currency.** Everything is US dollars.

---

## License

Source-available, not open source. See [LICENSE.md](LICENSE.md) for the full
terms. In short:

- **You may** read the source, fork it, and run your own copy for personal,
  non-commercial use. Configuring it to run, with your own keys and the
  database migrations, is expressly permitted, since it cannot run otherwise.
- **You may not** publish modified versions, sell it, or use it commercially.

This is a personal finance tracker, not a licensed financial service. It gives
no advice, and nothing it displays should be relied upon as advice.
