-- The money rules, tested in the real database against the real functions.
--
-- Run it in the Supabase SQL editor, through psql, or through the MCP
-- execute_sql tool. IT ALWAYS ENDS IN AN ERROR, ON PURPOSE: the error is what
-- rolls back everything the test wrote, so it cannot leave a row behind
-- however it is run, autocommit included. Read the error's text:
--
--   money tests: N passed, 0 failed
--
-- and anything after "failed:" names what broke. Every row it writes is a
-- test row (named "ZZ test ..."), written as the first signed-in user under
-- row-level security exactly as the app writes them, and none survives.
--
-- What it covers, and why each is here:
--   A  apply_money (86, 90): the two critical audit findings (a stale device
--      overwriting a balance, a half-finished save) plus the refusals that
--      replaced bugs found after shipping: a $484 overpayment, a bill logged
--      three times on one load, an undo reversing money twice, an edit that
--      left the wrong balance, a charge taken back off a paid-off card.
--   B  the row rules (89): no negative debt, no $0 expense, no balance below
--      its overdraft, and the rest.
--   C  refunds (89): never more than what is left of the purchase, and a
--      purchase with money back cannot be deleted on its own.
--   D  record_history (87): an edit keeps the old version; nobody can forge one.
--   E  reconcile_balances (89): normal actions add up, a change with no record
--      behind it is caught.
--   F  opening an account (91): the $0 asset or debt, the account and its
--      history row land together, or none of them does.
--   G  anyone may sign up, and sees nobody else's information (92, 93, 94): a
--      new account reads only the shared rows for the public list, none of
--      anyone's own copies even after listing every symbol that has rows,
--      no one else's deals, cannot point a row at another person's, and can
--      follow at most 50 companies outside the public list.
--   H  one account cannot fill the database (95): rows per account, text
--      length, the shape of a ticker, and saved earlier versions per day.
--   J  connected banks (98): only someone on the list can connect one, each
--      person sees only their own, a check left behind by another device saves
--      nothing, and a purchase from the bank is added once or not at all.
--   K  investments and loans from a connected account (99, 100): the account
--      becomes what the institution lists, all of it or none, an answer that
--      says nothing changes nothing, one with no list goes by its total, and
--      the day a loan's figure went down is noted.
--   I  trips (96, 97): a tag on an expense and the amount as paid abroad, a
--      trip only its owner can see or tag, no mistyped year, and deleting a
--      trip with its expenses and undoing it, each as one transaction.

do $$
declare
  uid uuid := (select id from auth.users order by created_at limit 1);
  passed int := 0;
  failed text[] := '{}';
  err text;
  chk uuid; sav uuid; house uuid; card uuid; loan uuid;
  a_chk uuid; a_sav uuid; a_card uuid;
  e1 uuid; e2 uuid; p1 uuid; r1 uuid; act uuid; sub uuid; mc uuid;
  na uuid; nacc uuid; ncash uuid;
  other uuid; o_acct uuid; o_exp uuid; newcomer uuid := gen_random_uuid();
  dict text[]; n_exp uuid;
  b_conn uuid; b_acc uuid; b_tx uuid; b_exp uuid := gen_random_uuid(); b_asset uuid; b_mine uuid; slots int;
  k_top uuid; k_old uuid; k_plan uuid; k_list jsonb; o_asset uuid;
  o_trip uuid; t1 uuid; t_exp uuid; t_row jsonb; t_exp_row jsonb;
  r jsonb;
  v numeric;
  n int;
  rec record;
begin
  if uid is null then
    raise exception 'money tests: no signed-in user exists to run as';
  end if;
  -- G1. Run before switching to the signed-in role, because it acts as the
  -- sign-in service does. Anyone may make an account, and gets a profile.
  insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
    values (newcomer, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'zz-newcomer@example.invalid', now(), now());
  select count(*) into n from public.profiles where id = newcomer;
  if n = 1 then passed := passed + 1; else failed := failed || 'G1 a new sign-in account did not get a profile'::text; end if;
  -- Another person's account and purchase, for G3 and G4 below.
  other := newcomer;
  insert into public.assets (user_id, name, type, value) values (other, 'Theirs', 'brokerage', 1) returning id into o_asset;
  insert into public.accounts (user_id, name, type, bank_name) values (other, 'Theirs', 'debit', 'ZZ test') returning id into o_acct;
  insert into public.expenses (user_id, amount, category, payment_type, description) values (other, 50, 'Food', 'cash', 'ZZ test theirs') returning id into o_exp;
  insert into public.trips (user_id, name, start_date) values (other, 'ZZ test their trip', current_date) returning id into o_trip;
  -- For G5: a private copy belonging to the first user, and every symbol that
  -- has a stored row of any owner, which is the most an outsider could guess.
  insert into public.daily_prices (symbol, trade_date, close, owner) values ('ZZPRIV', current_date - 30, 12, uid);
  select array_agg(distinct s) into dict from (
    select symbol s from public.daily_prices union select symbol from public.symbol_fundamentals
    union select symbol from public.market_index_findings union select symbol from public.asset_price_findings) x;
  -- For H4: the newcomer has already saved as many earlier versions today as
  -- an account may.
  insert into public.history_usage (user_id, day, today, total) values (newcomer, current_date, 15000, 15000);
  -- For J: only the server can put someone on the list. The newcomer is not.
  insert into public.bank_access (user_id) values (uid) on conflict do nothing;

  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);

  insert into assets (name, type, value) values ('ZZ test checking', 'bank', 2500) returning id into chk;
  insert into assets (name, type, value) values ('ZZ test savings', 'savings', 1000) returning id into sav;
  insert into assets (name, type, value) values ('ZZ test house', 'property', 300000) returning id into house;
  insert into liabilities (name, type, balance, credit_limit) values ('ZZ test card', 'credit_card', 0, 1000) returning id into card;
  insert into liabilities (name, type, balance) values ('ZZ test loan', 'personal_loan', 5000) returning id into loan;
  insert into accounts (name, type, bank_name, linked_asset_id) values ('Checking', 'debit', 'ZZ test', chk) returning id into a_chk;
  insert into accounts (name, type, bank_name, linked_asset_id) values ('Savings', 'savings', 'ZZ test', sav) returning id into a_sav;
  insert into accounts (name, type, bank_name, linked_liability_id) values ('Credit', 'credit', 'ZZ test', card) returning id into a_card;

  -- ---- A. apply_money ---------------------------------------------------

  -- A1. Two devices, both showing $2,500, log $100 and $20. Each sends an
  -- amount, not a finished figure, so neither overwrites the other.
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('amount', 100, 'category', 'Food', 'payment_type', 'debit', 'account_id', a_chk, 'description', 'ZZ test A1 phone')),
    jsonb_build_object('op', 'asset', 'id', chk, 'delta', -100, 'floor', 0)));
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('amount', 20, 'category', 'Food', 'payment_type', 'debit', 'account_id', a_chk, 'description', 'ZZ test A1 laptop')),
    jsonb_build_object('op', 'asset', 'id', chk, 'delta', -20, 'floor', 0)));
  select value into v from assets where id = chk;
  if v = 2380 then passed := passed + 1; else failed := failed || format('A1 two devices left %s, want 2380', v); end if;

  -- A2. A save whose last step fails keeps NOTHING: not the expense, not the
  -- balance move before it.
  begin
    perform apply_money(jsonb_build_array(
      jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('amount', 14, 'category', 'Food', 'payment_type', 'debit', 'account_id', a_chk, 'description', 'ZZ test A2 half')),
      jsonb_build_object('op', 'asset', 'id', chk, 'delta', -14, 'floor', 0),
      jsonb_build_object('op', 'liability', 'id', gen_random_uuid(), 'delta', 1)));
    failed := failed || 'A2 a failing step was not refused'::text;
  exception when others then
    if sqlerrm = 'money_not_found' then passed := passed + 1; else failed := failed || format('A2 wrong error %s', sqlerrm); end if;
  end;
  select count(*) into n from expenses where description = 'ZZ test A2 half';
  select value into v from assets where id = chk;
  if n = 0 and v = 2380 then passed := passed + 1; else failed := failed || format('A2 half save left %s rows and %s', n, v); end if;

  -- A3. Spending past the floor is refused against the real balance.
  begin
    perform apply_money(jsonb_build_array(jsonb_build_object('op', 'asset', 'id', chk, 'delta', -5000, 'floor', 0)));
    failed := failed || 'A3 overspend was not refused'::text;
  exception when others then
    if sqlerrm = 'money_floor' then passed := passed + 1; else failed := failed || format('A3 wrong error %s', sqlerrm); end if;
  end;

  -- A4. A card charge past its limit is refused.
  begin
    perform apply_money(jsonb_build_array(jsonb_build_object('op', 'liability', 'id', card, 'delta', 1500, 'ceiling', 1000)));
    failed := failed || 'A4 over-limit charge was not refused'::text;
  exception when others then
    if sqlerrm = 'money_ceiling' then passed := passed + 1; else failed := failed || format('A4 wrong error %s', sqlerrm); end if;
  end;

  -- A5. Paying more than is owed is refused, never floored. Flooring it is
  -- how $484 once vanished: the debt stopped at $0 while the full payment
  -- still left the account.
  begin
    perform apply_money(jsonb_build_array(
      jsonb_build_object('op', 'asset', 'id', chk, 'delta', -500, 'floor', 0),
      jsonb_build_object('op', 'liability', 'id', card, 'delta', -500, 'strict', true)));
    failed := failed || 'A5 overpayment was not refused'::text;
  exception when others then
    if sqlerrm = 'money_below_zero' then passed := passed + 1; else failed := failed || format('A5 wrong error %s', sqlerrm); end if;
  end;
  select value into v from assets where id = chk;
  if v = 2380 then passed := passed + 1; else failed := failed || format('A5 refused payment still moved checking to %s', v); end if;

  -- A6. Two loads claiming the same bill cycle: the second finds the date
  -- already moved and logs nothing.
  insert into subscriptions (name, amount, billing_cycle, next_renewal, account_id)
    values ('ZZ test bill', 30, 'monthly', current_date, a_chk) returning id into sub;
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'update', 'table', 'subscriptions', 'id', sub,
      'set', jsonb_build_object('next_renewal', current_date + 30), 'expect', jsonb_build_object('next_renewal', current_date)),
    jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('amount', 30, 'category', 'Subscriptions', 'payment_type', 'debit', 'account_id', a_chk, 'description', 'ZZ test bill')),
    jsonb_build_object('op', 'asset', 'id', chk, 'delta', -30, 'floor', 0)));
  begin
    perform apply_money(jsonb_build_array(
      jsonb_build_object('op', 'update', 'table', 'subscriptions', 'id', sub,
        'set', jsonb_build_object('next_renewal', current_date + 30), 'expect', jsonb_build_object('next_renewal', current_date)),
      jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('amount', 30, 'category', 'Subscriptions', 'payment_type', 'debit', 'account_id', a_chk, 'description', 'ZZ test bill')),
      jsonb_build_object('op', 'asset', 'id', chk, 'delta', -30, 'floor', 0)));
    failed := failed || 'A6 a second claim on the same cycle was not refused'::text;
  exception when others then
    if sqlerrm = 'money_stale' then passed := passed + 1; else failed := failed || format('A6 wrong error %s', sqlerrm); end if;
  end;
  select count(*) into n from expenses where description = 'ZZ test bill';
  select value into v from assets where id = chk;
  if n = 1 and v = 2350 then passed := passed + 1; else failed := failed || format('A6 bill logged %s times, checking %s', n, v); end if;

  -- A7. Editing $14 to $20 reverses the old amount and applies the new one in
  -- one transaction, leaving exactly $6 less. (It once left $2,480 on $2,500.)
  r := apply_money(jsonb_build_array(
    jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('amount', 14, 'category', 'Food', 'payment_type', 'debit', 'account_id', a_chk, 'description', 'ZZ test A7')),
    jsonb_build_object('op', 'asset', 'id', chk, 'delta', -14, 'floor', 0)));
  e1 := (r -> 0 ->> 'id')::uuid;
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'update', 'table', 'expenses', 'id', e1, 'set', jsonb_build_object('amount', 20), 'expect', jsonb_build_object('amount', 14)),
    jsonb_build_object('op', 'asset', 'id', chk, 'delta', 14),
    jsonb_build_object('op', 'asset', 'id', chk, 'delta', -20, 'floor', 0)));
  select value into v from assets where id = chk;
  if v = 2330 then passed := passed + 1; else failed := failed || format('A7 edit left %s, want 2330', v); end if;
  -- An edit from a device that still thinks it is $14 is refused.
  begin
    perform apply_money(jsonb_build_array(
      jsonb_build_object('op', 'update', 'table', 'expenses', 'id', e1, 'set', jsonb_build_object('amount', 25), 'expect', jsonb_build_object('amount', 14)),
      jsonb_build_object('op', 'asset', 'id', chk, 'delta', 14)));
    failed := failed || 'A7 a stale edit was not refused'::text;
  exception when others then
    if sqlerrm = 'money_stale' then passed := passed + 1; else failed := failed || format('A7 wrong error %s', sqlerrm); end if;
  end;

  -- A8. Undoing the same history row twice reverses the money once.
  r := apply_money(jsonb_build_array(
    jsonb_build_object('op', 'asset', 'id', sav, 'delta', 200),
    jsonb_build_object('op', 'insert', 'table', 'account_activity', 'row', jsonb_build_object('kind', 'income', 'description', 'ZZ test pay', 'amount', 200, 'account_id', a_sav))));
  act := (r -> 1 ->> 'id')::uuid;
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'asset', 'id', sav, 'delta', -200, 'floor', 0),
    jsonb_build_object('op', 'delete', 'table', 'account_activity', 'id', act, 'expect', jsonb_build_object('amount', 200))));
  begin
    perform apply_money(jsonb_build_array(
      jsonb_build_object('op', 'asset', 'id', sav, 'delta', -200, 'floor', 0),
      jsonb_build_object('op', 'delete', 'table', 'account_activity', 'id', act, 'expect', jsonb_build_object('amount', 200))));
    failed := failed || 'A8 a second undo was not refused'::text;
  exception when others then
    if sqlerrm = 'money_stale' then passed := passed + 1; else failed := failed || format('A8 wrong error %s', sqlerrm); end if;
  end;
  select value into v from assets where id = sav;
  if v = 1000 then passed := passed + 1; else failed := failed || format('A8 savings %s after undo, want 1000', v); end if;

  -- A9. A correction's history row records the change the database made, not
  -- the one this device expected.
  r := apply_money(jsonb_build_array(
    jsonb_build_object('op', 'asset_set', 'id', house, 'value', 310000, 'ref', 'set'),
    jsonb_build_object('op', 'insert', 'table', 'account_activity', 'amount_from', 'set', 'skip_if_zero', true,
      'row', jsonb_build_object('kind', 'asset_adjust', 'description', 'ZZ test house value', 'asset_id', house))));
  select amount into v from account_activity where id = (r -> 1 ->> 'id')::uuid;
  if v = 10000 then passed := passed + 1; else failed := failed || format('A9 correction recorded %s, want 10000', v); end if;

  -- A10. A row can only ever belong to whoever wrote it.
  r := apply_money(jsonb_build_array(jsonb_build_object('op', 'insert', 'table', 'expenses',
    'row', jsonb_build_object('amount', 1, 'category', 'Food', 'payment_type', 'cash', 'user_id', gen_random_uuid(), 'description', 'ZZ test forged'))));
  select count(*) into n from expenses where id = (r -> 0 ->> 'id')::uuid and user_id = uid;
  if n = 1 then passed := passed + 1; else failed := failed || 'A10 a forged user_id was kept'::text; end if;

  -- A11. Charge $100, pay the card off, then take the charge back as a
  -- mistake. 86 floored what was owed at $0 and the $100 simply went; 90
  -- refuses it even from a step not marked strict, which is what an older copy
  -- of the app still sends.
  r := apply_money(jsonb_build_array(
    jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('amount', 100, 'category', 'Shopping', 'payment_type', 'credit', 'account_id', a_card, 'description', 'ZZ test mistaken charge')),
    jsonb_build_object('op', 'liability', 'id', card, 'delta', 100, 'ceiling', 1000)));
  mc := (r -> 0 ->> 'id')::uuid;
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'asset', 'id', sav, 'delta', -100, 'floor', 0),
    jsonb_build_object('op', 'liability', 'id', card, 'delta', -100, 'strict', true),
    jsonb_build_object('op', 'insert', 'table', 'account_activity', 'row', jsonb_build_object('kind', 'liability_payment', 'amount', 100,
      'account_id', a_sav, 'related_account_id', a_card, 'liability_id', card, 'description', 'ZZ test pay the card off'))));
  begin
    perform apply_money(jsonb_build_array(
      jsonb_build_object('op', 'delete', 'table', 'expenses', 'id', mc),
      jsonb_build_object('op', 'liability', 'id', card, 'delta', -100)));
    failed := failed || 'A11 taking back a charge on a paid-off card was floored, not refused'::text;
  exception when others then
    if sqlerrm = 'money_below_zero' then passed := passed + 1; else failed := failed || format('A11 wrong error %s', sqlerrm); end if;
  end;
  select balance into v from liabilities where id = card;
  select count(*) into n from expenses where id = mc;
  if v = 0 and n = 1 then passed := passed + 1; else failed := failed || format('A11 the refused take-back still left the card at %s with %s charge', v, n); end if;

  -- ---- B. Row rules -----------------------------------------------------

  -- B1. What is owed cannot go below zero, however it is written.
  begin
    update liabilities set balance = -5 where id = loan;
    failed := failed || 'B1 a negative debt was stored'::text;
  exception when check_violation then passed := passed + 1; end;

  -- B2. An expense is never $0.
  begin
    insert into expenses (amount, category, payment_type, description) values (0, 'Food', 'cash', 'ZZ test zero');
    failed := failed || 'B2 a $0 expense was stored'::text;
  exception when check_violation then passed := passed + 1; end;

  -- B3. Below zero only with an overdraft, only that far, only on a deposit account.
  begin
    update assets set value = -1 where id = chk;
    failed := failed || 'B3 checking went below zero with no overdraft'::text;
  exception when check_violation then passed := passed + 1; end;
  update assets set overdraft_limit = 100 where id = chk;
  update assets set value = -50 where id = chk;
  passed := passed + 1;
  begin
    update assets set value = -150 where id = chk;
    failed := failed || 'B3 checking went past its overdraft'::text;
  exception when check_violation then passed := passed + 1; end;
  begin
    update assets set overdraft_limit = 100, value = -1 where id = house;
    failed := failed || 'B3 a house was overdrawn'::text;
  exception when check_violation then passed := passed + 1; end;
  begin
    update assets set overdraft_limit = 40 where id = chk;
    failed := failed || 'B3 an overdraft was lowered below what is already overdrawn'::text;
  exception when check_violation then passed := passed + 1; end;
  update assets set value = 2330, overdraft_limit = null where id = chk;

  -- B4. A zero overdraft or a zero credit limit would store a number that does nothing.
  begin
    update assets set overdraft_limit = 0 where id = sav;
    failed := failed || 'B4 a zero overdraft was stored'::text;
  exception when check_violation then passed := passed + 1; end;
  begin
    update liabilities set credit_limit = 0 where id = card;
    failed := failed || 'B4 a zero credit limit was stored'::text;
  exception when check_violation then passed := passed + 1; end;

  -- B5. History rows carry the sign their kind implies.
  begin
    insert into account_activity (kind, description, amount, account_id) values ('liability_payment', 'ZZ test', -5, a_chk);
    failed := failed || 'B5 a negative payment was stored'::text;
  exception when check_violation then passed := passed + 1; end;
  begin
    insert into account_activity (kind, description, amount, account_id) values ('asset_adjust', 'ZZ test', 0, a_chk);
    failed := failed || 'B5 a $0 correction was stored'::text;
  exception when check_violation then passed := passed + 1; end;
  insert into account_activity (kind, description, amount, account_id) values ('account_created', 'ZZ test opened', 0, a_chk);
  passed := passed + 1;
  begin
    insert into account_activity (kind, description, amount, account_id, related_account_id) values ('transfer', 'ZZ test', 5, a_chk, a_chk);
    failed := failed || 'B5 a transfer to the same account was stored'::text;
  exception when check_violation then passed := passed + 1; end;

  -- B6. A bill, a pay source and a budget each need a real amount.
  begin
    insert into subscriptions (name, amount) values ('ZZ test free', 0);
    failed := failed || 'B6 a $0 bill was stored'::text;
  exception when check_violation then passed := passed + 1; end;
  begin
    insert into income (source, amount) values ('ZZ test nothing', 0);
    failed := failed || 'B6 $0 income was stored'::text;
  exception when check_violation then passed := passed + 1; end;
  begin
    insert into budgets (category, monthly_limit) values ('ZZ test', 0);
    failed := failed || 'B6 a $0 budget was stored'::text;
  exception when check_violation then passed := passed + 1; end;

  -- ---- C. Refunds -------------------------------------------------------

  r := apply_money(jsonb_build_array(
    jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('amount', 42, 'category', 'Shopping', 'payment_type', 'credit', 'account_id', a_card, 'description', 'ZZ test coat')),
    jsonb_build_object('op', 'liability', 'id', card, 'delta', 42, 'ceiling', 1000)));
  p1 := (r -> 0 ->> 'id')::uuid;
  r := apply_money(jsonb_build_array(
    jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('amount', -30, 'category', 'Shopping', 'payment_type', 'credit', 'account_id', a_card, 'description', 'ZZ test coat back', 'refund_of', p1)),
    jsonb_build_object('op', 'liability', 'id', card, 'delta', -30, 'strict', true)));
  r1 := (r -> 0 ->> 'id')::uuid;
  passed := passed + 1;

  -- C1. $30 has come back on $42, so $13 more is too much.
  begin
    insert into expenses (amount, category, payment_type, account_id, refund_of, description) values (-13, 'Shopping', 'credit', a_card, p1, 'ZZ test too much');
    failed := failed || 'C1 a refund larger than what was left was stored'::text;
  exception when others then
    if sqlerrm = 'money_refund_too_large' then passed := passed + 1; else failed := failed || format('C1 wrong error %s', sqlerrm); end if;
  end;
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('amount', -12, 'category', 'Shopping', 'payment_type', 'credit', 'account_id', a_card, 'description', 'ZZ test the rest', 'refund_of', p1)),
    jsonb_build_object('op', 'liability', 'id', card, 'delta', -12, 'strict', true)));
  passed := passed + 1;

  -- C2. Money back on money back is not a thing that happens.
  begin
    insert into expenses (amount, category, payment_type, account_id, refund_of, description) values (-1, 'Shopping', 'credit', a_card, r1, 'ZZ test refund of refund');
    failed := failed || 'C2 a refund of a refund was stored'::text;
  exception when others then
    if sqlerrm = 'money_refund_of_refund' then passed := passed + 1; else failed := failed || format('C2 wrong error %s', sqlerrm); end if;
  end;

  -- C3. A refund row is always negative, and a purchase cannot be edited
  -- below what has already come back on it.
  begin
    update expenses set amount = 30 where id = r1;
    failed := failed || 'C3 a refund was made positive'::text;
  exception when check_violation then passed := passed + 1; end;
  begin
    update expenses set amount = 20 where id = p1;
    failed := failed || 'C3 a purchase was edited below its refunds'::text;
  exception when others then
    if sqlerrm = 'money_refund_too_large' then passed := passed + 1; else failed := failed || format('C3 wrong error %s', sqlerrm); end if;
  end;

  -- C4. Deleting the purchase alone would put its whole amount back while its
  -- refund stays counted. Refused when the transaction ends; deleting the
  -- purchase and its refunds together is fine.
  begin
    delete from expenses where id = p1;
    set constraints expenses_refund_of_fkey immediate;
    failed := failed || 'C4 a refunded purchase was deleted on its own'::text;
  exception when foreign_key_violation then passed := passed + 1; end;
  set constraints expenses_refund_of_fkey deferred;
  begin
    delete from expenses where refund_of = p1 or id = p1;
    set constraints expenses_refund_of_fkey immediate;
    passed := passed + 1;
    raise exception 'C4 rollback';
  exception
    when foreign_key_violation then failed := failed || 'C4 deleting a purchase with its refunds was refused'::text;
    when others then if sqlerrm <> 'C4 rollback' then failed := failed || format('C4 wrong error %s', sqlerrm); end if;
  end;
  set constraints expenses_refund_of_fkey deferred;

  -- ---- D. record_history ------------------------------------------------

  select count(*) into n from record_history where row_id = e1 and action = 'update' and (old_row ->> 'amount')::numeric = 14;
  if n = 1 then passed := passed + 1; else failed := failed || format('D1 the edit kept %s earlier versions, want 1', n); end if;
  begin
    insert into record_history (user_id, table_name, action, old_row) values (uid, 'expenses', 'delete', '{}');
    failed := failed || 'D2 a history row was forged'::text;
  exception when insufficient_privilege then passed := passed + 1; end;

  -- ---- E. reconcile_balances --------------------------------------------

  -- E1. Everything above went through records, so every test balance adds up.
  -- That includes a transfer, a payment, an owed correction, an imported
  -- expense (which moves nothing) and a deleted expense.
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'asset', 'id', chk, 'delta', -300, 'floor', 0),
    jsonb_build_object('op', 'asset', 'id', sav, 'delta', 300),
    jsonb_build_object('op', 'insert', 'table', 'account_activity', 'row', jsonb_build_object('kind', 'transfer', 'description', 'ZZ test move', 'amount', 300, 'account_id', a_chk, 'related_account_id', a_sav))));
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'asset', 'id', chk, 'delta', -12, 'floor', 0),
    jsonb_build_object('op', 'liability', 'id', loan, 'delta', -12, 'strict', true),
    jsonb_build_object('op', 'insert', 'table', 'account_activity', 'row', jsonb_build_object('kind', 'liability_payment', 'description', 'ZZ test pay loan', 'amount', 12, 'account_id', a_chk, 'liability_id', loan))));
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'liability', 'id', loan, 'delta', 25),
    jsonb_build_object('op', 'insert', 'table', 'account_activity', 'row', jsonb_build_object('kind', 'owed_adjust', 'description', 'ZZ test interest', 'amount', 25, 'liability_id', loan))));
  insert into expenses (amount, category, payment_type, account_id, source, description) values (99, 'Food', 'debit', a_chk, 'import', 'ZZ test imported');
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'delete', 'table', 'expenses', 'id', e1, 'expect', jsonb_build_object('amount', 20)),
    jsonb_build_object('op', 'asset', 'id', chk, 'delta', 20)));
  select count(*) into n from reconcile_balances() where balance_id in (chk, sav, house, card, loan) and abs(difference) >= 0.005;
  if n = 0 then passed := passed + 1;
  else
    for rec in select * from reconcile_balances() where balance_id in (chk, sav, house, card, loan) and abs(difference) >= 0.005 loop
      failed := failed || format('E1 %s off by %s (opening %s, recorded %s, actual %s)', rec.balance_table, rec.difference, rec.opening, rec.recorded, rec.actual);
    end loop;
  end if;
  select count(*) into n from reconcile_balances() where balance_id in (chk, sav, house, card, loan);
  if n = 5 then passed := passed + 1; else failed := failed || format('E1 checked %s of the 5 test balances', n); end if;

  -- E2. A balance changed with no record behind it is caught, by exactly the
  -- amount, and only on that balance.
  update assets set value = value + 50 where id = sav;
  update liabilities set balance = balance + 7 where id = loan;
  select difference into v from reconcile_balances() where balance_id = sav;
  if v = 50 then passed := passed + 1; else failed := failed || format('E2 savings off by %s, want 50', v); end if;
  select difference into v from reconcile_balances() where balance_id = loan;
  if v = 7 then passed := passed + 1; else failed := failed || format('E2 loan off by %s, want 7', v); end if;
  select difference into v from reconcile_balances() where balance_id = chk;
  if v = 0 then passed := passed + 1; else failed := failed || format('E2 checking off by %s, want 0', v); end if;

  -- E3. A record changed without its balance following is caught too.
  update account_activity set amount = 400 where kind = 'transfer' and description = 'ZZ test move';
  select difference into v from reconcile_balances() where balance_id = chk;
  if v = 100 then passed := passed + 1; else failed := failed || format('E3 checking off by %s, want 100', v); end if;

  -- E4. Every kind that moves money has an effect; opening an account has none.
  select count(*) into n from money_effects('account_activity',
    jsonb_build_object('kind', 'account_created', 'amount', 0, 'account_id', a_chk));
  if n = 0 then passed := passed + 1; else failed := failed || 'E4 opening an account moved money'::text; end if;
  select count(*) into n from money_effects('account_activity',
    jsonb_build_object('kind', 'contribution', 'amount', 50, 'asset_id', house, 'source', 'holding_purchase'));
  if n = 0 then passed := passed + 1; else failed := failed || 'E4 a purchase-recorded contribution moved its account'::text; end if;
  select count(*) into n from money_effects('account_activity',
    jsonb_build_object('kind', 'income', 'amount', 50, 'account_id', a_chk, 'source', 'import'));
  if n = 0 then passed := passed + 1; else failed := failed || 'E4 imported income moved its account'::text; end if;
  select sum(delta) into v from money_effects('account_activity',
    jsonb_build_object('kind', 'holding_sale', 'amount', 75, 'account_id', a_chk));
  if v = 75 then passed := passed + 1; else failed := failed || format('E4 a sale moved %s, want 75', v); end if;

  -- ---- F. Opening an account -------------------------------------------

  -- F1. The $0 debt, the account pointing at it and its history row, in one
  -- call, all belonging to whoever wrote them.
  na := gen_random_uuid(); nacc := gen_random_uuid();
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'insert', 'table', 'liabilities', 'row', jsonb_build_object('id', na, 'name', 'ZZ test new card', 'type', 'credit_card', 'balance', 0)),
    jsonb_build_object('op', 'insert', 'table', 'accounts', 'row', jsonb_build_object('id', nacc, 'name', 'Credit', 'bank_name', 'ZZ test', 'type', 'credit', 'linked_liability_id', na)),
    jsonb_build_object('op', 'insert', 'table', 'account_activity', 'row', jsonb_build_object('kind', 'account_created', 'description', 'ZZ test opened a card', 'amount', 0, 'account_id', nacc))));
  select count(*) into n from accounts a join liabilities l on l.id = a.linked_liability_id
    where a.id = nacc and a.user_id = uid and l.user_id = uid;
  if n = 1 then passed := passed + 1; else failed := failed || 'F1 the new card and its account did not land together as the writer'::text; end if;
  select count(*) into n from account_activity where account_id = nacc and kind = 'account_created';
  if n = 1 then passed := passed + 1; else failed := failed || format('F1 opening the account wrote %s history rows, want 1', n); end if;

  -- F2. A second Cash account is refused by the one-per-person index, and the
  -- Cash asset made for it goes too, rather than staying behind as a stray $0.
  if not exists (select 1 from accounts where type = 'cash' and user_id = uid) then
    ncash := gen_random_uuid();
    perform apply_money(jsonb_build_array(
      jsonb_build_object('op', 'insert', 'table', 'assets', 'row', jsonb_build_object('id', ncash, 'name', 'ZZ test first cash', 'type', 'cash', 'value', 0)),
      jsonb_build_object('op', 'insert', 'table', 'accounts', 'row', jsonb_build_object('name', 'Cash', 'type', 'cash', 'linked_asset_id', ncash))));
  end if;
  ncash := gen_random_uuid();
  begin
    perform apply_money(jsonb_build_array(
      jsonb_build_object('op', 'insert', 'table', 'assets', 'row', jsonb_build_object('id', ncash, 'name', 'ZZ test second cash', 'type', 'cash', 'value', 0)),
      jsonb_build_object('op', 'insert', 'table', 'accounts', 'row', jsonb_build_object('name', 'Cash', 'type', 'cash', 'linked_asset_id', ncash))));
    failed := failed || 'F2 a second Cash account was opened'::text;
  exception when unique_violation then passed := passed + 1; end;
  select count(*) into n from assets where id = ncash;
  if n = 0 then passed := passed + 1; else failed := failed || 'F2 the refused Cash account left its asset behind'::text; end if;

  -- ---- I. Trips --------------------------------------------------------

  -- I1. A trip, and an expense on it with the amount as paid abroad. Tagging
  -- moves no money: only the expense step and the balance step do.
  insert into trips (name, start_date, end_date, budget) values ('ZZ test Lisbon', current_date - 3, current_date + 3, 900) returning id into t1;
  select value into v from assets where id = chk;
  r := apply_money(jsonb_build_array(
    jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('amount', 49.10, 'category', 'Food', 'payment_type', 'debit',
      'account_id', a_chk, 'description', 'ZZ test I1', 'trip_id', t1, 'original_amount', 45, 'original_currency', 'EUR')),
    jsonb_build_object('op', 'asset', 'id', chk, 'delta', -49.10, 'floor', 0)));
  t_exp := (r->0->>'id')::uuid;
  select count(*) into n from expenses where id = t_exp and trip_id = t1 and original_amount = 45 and original_currency = 'EUR';
  if n = 1 and (select value from assets where id = chk) = v - 49.10 then passed := passed + 1;
  else failed := failed || 'I1 an expense on a trip was not saved with its trip and local amount'::text; end if;

  -- I2. Two trips with one name, whatever the capitals, are refused.
  begin
    insert into trips (name, start_date) values ('  zz TEST lisbon ', current_date);
    failed := failed || 'I2 a second trip with the same name was saved'::text;
  exception when unique_violation then passed := passed + 1; end;

  -- I3. A $0 budget, and a last day before the first, are refused.
  begin
    insert into trips (name, start_date, budget) values ('ZZ test zero', current_date, 0);
    failed := failed || 'I3 a $0 trip budget was saved'::text;
  exception when check_violation then passed := passed + 1; end;
  begin
    insert into trips (name, start_date, end_date) values ('ZZ test backwards', current_date, current_date - 1);
    failed := failed || 'I3 a trip ending before it started was saved'::text;
  exception when check_violation then passed := passed + 1; end;
  -- A mistyped year (97).
  begin
    insert into trips (name, start_date, end_date) values ('ZZ test year', date '0202-06-03', date '2026-06-09');
    failed := failed || 'I3 a trip starting in the year 202 was saved'::text;
  exception when check_violation then passed := passed + 1; end;

  -- I4. The local amount comes with a three-letter code, both or neither, on
  -- the same side as the dollar amount.
  begin
    insert into expenses (amount, category, payment_type, description, original_amount) values (5, 'Food', 'cash', 'ZZ test I4', 4);
    failed := failed || 'I4 a local amount with no currency was saved'::text;
  exception when check_violation then passed := passed + 1; end;
  begin
    insert into expenses (amount, category, payment_type, description, original_amount, original_currency) values (5, 'Food', 'cash', 'ZZ test I4', 4, 'eur');
    failed := failed || 'I4 a lowercase currency code was saved'::text;
  exception when check_violation then passed := passed + 1; end;
  begin
    insert into expenses (amount, category, payment_type, description, original_amount, original_currency) values (5, 'Food', 'cash', 'ZZ test I4', -4, 'EUR');
    failed := failed || 'I4 a local amount on the opposite side was saved'::text;
  exception when check_violation then passed := passed + 1; end;

  -- I5. Another person's trip cannot be seen, tagged or deleted.
  select count(*) into n from trips where id = o_trip;
  if n = 0 then passed := passed + 1; else failed := failed || 'I5 another person''s trip was visible'::text; end if;
  begin
    update expenses set trip_id = o_trip where id = t_exp;
    failed := failed || 'I5 an expense was put on another person''s trip'::text;
  exception when others then
    if sqlerrm = 'money_not_yours' then passed := passed + 1; else failed := failed || format('I5 wrong error %s', sqlerrm); end if;
  end;
  begin
    perform apply_money(jsonb_build_array(jsonb_build_object('op', 'delete', 'table', 'trips', 'id', o_trip)));
    failed := failed || 'I5 another person''s trip was deleted'::text;
  exception when others then
    if sqlerrm = 'money_stale' then passed := passed + 1; else failed := failed || format('I5 wrong delete error %s', sqlerrm); end if;
  end;

  -- I6. Deleting a trip with its expenses is one transaction: the expense
  -- goes, its money comes back, the trip goes, and the old trip is kept in
  -- history. Undoing it puts all three back in one transaction too.
  select to_jsonb(t) into t_row from trips t where id = t1;
  select to_jsonb(e) into t_exp_row from expenses e where id = t_exp;
  select value into v from assets where id = chk;
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'delete', 'table', 'expenses', 'id', t_exp, 'expect', jsonb_build_object('amount', 49.10, 'account_id', a_chk)),
    jsonb_build_object('op', 'asset', 'id', chk, 'delta', 49.10),
    jsonb_build_object('op', 'delete', 'table', 'trips', 'id', t1)));
  if not exists (select 1 from trips where id = t1) and not exists (select 1 from expenses where id = t_exp)
     and (select value from assets where id = chk) = v + 49.10
     and exists (select 1 from record_history where table_name = 'trips' and row_id = t1 and action = 'delete') then passed := passed + 1;
  else failed := failed || 'I6 deleting a trip with its expenses did not land as one whole'::text; end if;
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'insert', 'table', 'trips', 'row', t_row),
    jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', t_exp_row),
    jsonb_build_object('op', 'asset', 'id', chk, 'delta', -49.10, 'floor', 0)));
  if exists (select 1 from expenses where id = t_exp and trip_id = t1) and (select value from assets where id = chk) = v then passed := passed + 1;
  else failed := failed || 'I6 undoing the trip delete did not put the trip, its expense and the money back'::text; end if;

  -- I7. Deleting the trip alone keeps the expense and only drops its tag.
  delete from trips where id = t1;
  if exists (select 1 from expenses where id = t_exp and trip_id is null) then passed := passed + 1;
  else failed := failed || 'I7 deleting a trip alone did not keep its expense untagged'::text; end if;

  -- ---- G. Ownership -----------------------------------------------------

  -- G3. An expense on another person's account is refused.
  begin
    perform apply_money(jsonb_build_array(jsonb_build_object('op', 'insert', 'table', 'expenses', 'row',
      jsonb_build_object('amount', 5, 'category', 'Food', 'payment_type', 'debit', 'account_id', o_acct, 'description', 'ZZ test cross'))));
    failed := failed || 'G3 an expense on another person''s account was saved'::text;
  exception when others then
    if sqlerrm = 'money_not_yours' then passed := passed + 1; else failed := failed || format('G3 wrong error %s', sqlerrm); end if;
  end;
  -- G4. Money back on another person's purchase is refused, which is what
  -- stopped them deleting it.
  begin
    insert into expenses (amount, category, payment_type, refund_of, description) values (-5, 'Food', 'cash', o_exp, 'ZZ test cross refund');
    failed := failed || 'G4 a refund of another person''s purchase was saved'::text;
  exception when others then
    if sqlerrm = 'money_not_yours' then passed := passed + 1; else failed := failed || format('G4 wrong error %s', sqlerrm); end if;
  end;

  -- ---- J. Connected banks -------------------------------------------------

  -- J1. A connection not finished takes none of the ten; a finished one does,
  -- and still does after it is removed.
  slots := bank_slots_used();
  insert into bank_connections (environment, sealed) values ('production', 'v1.zz') returning id into b_conn;
  if bank_slots_used() = slots then passed := passed + 1; else failed := failed || 'J1 a sign-in not finished used up a connection'::text; end if;
  update bank_connections set status = 'active' where id = b_conn;
  if bank_slots_used() = slots + 1 then passed := passed + 1; else failed := failed || 'J1 a real connection was not counted'::text; end if;

  -- J2. The first check: the last word on a row wins, long names are cut, and
  -- everything is from before the account was matched.
  insert into assets (name, type, value) values ('ZZ test bank', 'bank', 1000) returning id into b_asset;
  insert into accounts (name, type, bank_name, linked_asset_id) values ('Checking', 'debit', 'ZZ test bank', b_asset) returning id into b_mine;
  n := bank_sync_store(b_conn, null, 'c1', 2, '[{"bank_ref":"zz","name":"ZZ","side":"asset","balance":1000}]', jsonb_build_array(
    jsonb_build_object('bank_ref', 'one', 'account', 'zz', 'posted_on', current_date - 3, 'name', repeat('z', 900), 'amount', 9),
    jsonb_build_object('bank_ref', 'one', 'account', 'zz', 'posted_on', current_date - 3, 'name', repeat('z', 900), 'amount', 10),
    jsonb_build_object('bank_ref', 'none', 'account', 'zz', 'posted_on', current_date, 'name', 'ZZ', 'amount', 0)), '[]');
  select id into b_acc from bank_accounts where connection_id = b_conn;
  if n = 1 and exists (select 1 from bank_transactions where bank_account_id = b_acc and bank_ref = 'one' and amount = 10 and history and length(name) = 500)
    then passed := passed + 1; else failed := failed || 'J2 the first check was not stored as sent'::text; end if;

  -- J3. A check that started from the same place as one already saved.
  begin
    perform bank_sync_store(b_conn, null, 'c9', 0, '[]', '[]', '["one"]');
    failed := failed || 'J3 a check left behind was saved'::text;
  exception when others then
    if sqlerrm = 'bank_stale' then passed := passed + 1; else failed := failed || format('J3 wrong error %s', sqlerrm); end if;
  end;

  -- J4. Matched to another person's account is refused; to your own, fine.
  begin
    update bank_accounts set account_id = o_acct where id = b_acc;
    failed := failed || 'J4 a bank account was matched to another person''s'::text;
  exception when others then
    if sqlerrm = 'money_not_yours' then passed := passed + 1; else failed := failed || format('J4 wrong error %s', sqlerrm); end if;
  end;
  update bank_accounts set account_id = b_mine, started_on = current_date where id = b_acc;

  -- J5. A purchase from the bank is added once, however many devices try.
  perform bank_sync_store(b_conn, 'c1', 'c2', 0, '[]', jsonb_build_array(jsonb_build_object('bank_ref', 'two', 'account', 'zz', 'posted_on', current_date, 'name', 'ZZ two', 'amount', 40)), '[]');
  select id into b_tx from bank_transactions where bank_account_id = b_acc and bank_ref = 'two' and not history;
  perform apply_money(jsonb_build_array(
    jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('id', b_exp, 'amount', 40, 'category', 'Food', 'payment_type', 'debit', 'account_id', b_mine, 'description', 'ZZ test bank', 'source', 'bank')),
    jsonb_build_object('op', 'asset', 'id', b_asset, 'delta', -40),
    jsonb_build_object('op', 'update', 'table', 'bank_transactions', 'id', b_tx, 'set', jsonb_build_object('status', 'added', 'expense_id', b_exp), 'expect', jsonb_build_object('status', 'new'))));
  begin
    perform apply_money(jsonb_build_array(
      jsonb_build_object('op', 'insert', 'table', 'expenses', 'row', jsonb_build_object('amount', 40, 'category', 'Food', 'payment_type', 'debit', 'account_id', b_mine, 'description', 'ZZ test bank', 'source', 'bank')),
      jsonb_build_object('op', 'asset', 'id', b_asset, 'delta', -40),
      jsonb_build_object('op', 'update', 'table', 'bank_transactions', 'id', b_tx, 'set', jsonb_build_object('status', 'added'), 'expect', jsonb_build_object('status', 'new'))));
    failed := failed || 'J5 one purchase was added twice'::text;
  exception when others then
    if sqlerrm = 'money_stale' then passed := passed + 1; else failed := failed || format('J5 wrong error %s', sqlerrm); end if;
  end;
  select value into v from assets where id = b_asset;
  select count(*) into n from expenses where account_id = b_mine;
  if v = 960 and n = 1 then passed := passed + 1; else failed := failed || format('J5 left %s and %s purchases', v, n); end if;
  select difference into v from reconcile_balances() where balance_id = b_asset;
  if v = 0 then passed := passed + 1; else failed := failed || format('J5 the balance is off its records by %s', v); end if;

  -- J6. The bank changing its mind is noted beside what was saved, and a
  -- deleted purchase lets go of its row.
  perform bank_sync_store(b_conn, 'c2', 'c3', 0, '[]', jsonb_build_array(jsonb_build_object('bank_ref', 'two', 'account', 'zz', 'posted_on', current_date, 'name', 'ZZ two', 'amount', 44)), '["one"]');
  perform apply_money(jsonb_build_array(jsonb_build_object('op', 'delete', 'table', 'expenses', 'id', b_exp), jsonb_build_object('op', 'asset', 'id', b_asset, 'delta', 40)));
  if (select count(*) from bank_transactions where bank_account_id = b_acc) = 1
    and exists (select 1 from bank_transactions where id = b_tx and amount = 40 and changed_to = 44 and status = 'added' and expense_id is null)
    then passed := passed + 1; else failed := failed || 'J6 a change by the bank was not kept as it should be'::text; end if;

  -- ---- K. Investments from a connected account (99, 100) ------------------------

  insert into bank_connections (environment, sealed, status) values ('sandbox', 'v1.zz', 'active') returning id into b_conn;
  insert into assets (name, type, value) values ('ZZ test brokerage', 'brokerage', 900) returning id into k_top;
  insert into assets (name, type, value, price_symbol, quantity, purchase_price, parent_asset_id, investment_bucket) values
    ('ZZKA', 'brokerage', 500, 'ZZKA', 10, 450, k_top, 'Other') returning id into k_old;
  insert into assets (name, type, value, price_symbol, quantity, purchase_price, parent_asset_id) values ('ZZKGONE', 'brokerage', 400, 'ZZKGONE', 1, 400, k_top);
  k_list := '[{"ref":"s1","symbol":"zzka","name":"ZZ A Inc","kind":"stock","quantity":10,"cost":null,"value":620,"currency":"USD"},
              {"ref":"s2","symbol":"ZZKB","name":"ZZ B Fund","kind":"fund","quantity":2.5,"cost":100,"value":110.456,"currency":"USD"},
              {"ref":"s3","symbol":null,"name":"ZZ Cash","kind":"cash","quantity":null,"cost":null,"value":75,"currency":"USD"},
              {"ref":"s4","symbol":null,"name":"ZZ Margin","kind":"cash","quantity":null,"cost":null,"value":-300,"currency":"USD"},
              {"ref":"s5","symbol":"ZZKE","name":"ZZ Euro","kind":"stock","quantity":1,"cost":1,"value":50,"currency":"EUR"}]';
  -- K1. Nothing is touched until the account is matched to one here.
  perform bank_sync_store(b_conn, null, null, 0, jsonb_build_array(jsonb_build_object('bank_ref', 'inv', 'name', 'ZZ', 'side', 'invest', 'subtype', 'brokerage', 'balance', 505.46, 'holdings', k_list)), '[]', '[]');
  select id into b_acc from bank_accounts where connection_id = b_conn;
  if (select count(*) from assets where parent_asset_id = k_top and bank_ref is null) = 2 then passed := passed + 1; else failed := failed || 'K1 holdings changed before the account was matched'::text; end if;
  -- K2. Matched, it becomes the institution's list: a row already here keeps
  -- its place, its group and a cost the institution does not give.
  update bank_accounts set asset_id = k_top where id = b_acc;
  n := bank_apply_holdings(b_acc);
  if n = 4 and (select count(*) from assets where parent_asset_id = k_top) = 3
    and exists (select 1 from assets where id = k_old and bank_ref = 's1' and value = 620 and purchase_price = 450 and investment_bucket = 'Other' and price_symbol = 'ZZKA')
    and exists (select 1 from assets where parent_asset_id = k_top and bank_ref = 's2' and value = 110.46 and quantity = 2.5 and purchase_price = 100 and type = 'brokerage')
    and exists (select 1 from assets where parent_asset_id = k_top and bank_ref = 's3' and name = 'ZZ Cash' and price_symbol is null and investment_bucket = 'Cash')
    then passed := passed + 1; else failed := failed || format('K2 the account does not match the institution''s list (%s changes)', n); end if;
  if bank_apply_holdings(b_acc) = 0 then passed := passed + 1; else failed := failed || 'K2 the same list again changed something'::text; end if;
  -- K3. A list that could not be read, or came back empty while there is still
  -- money in the account, changes nothing.
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"inv","side":"invest","balance":600}]', '[]', '[]');
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"inv","side":"invest","balance":600,"holdings":[]}]', '[]', '[]');
  if (select count(*) from assets where parent_asset_id = k_top) = 3 then passed := passed + 1; else failed := failed || 'K3 an empty answer emptied the account'::text; end if;
  -- K4. A new value for something with no price symbol is not history; a new
  -- number of shares is, and a cost for the old number is not kept for it.
  select count(*) into n from record_history where user_id = uid;
  perform bank_sync_store(b_conn, null, null, 0, jsonb_build_array(jsonb_build_object('bank_ref', 'inv', 'side', 'invest', 'balance', 600, 'holdings', jsonb_set(k_list, '{2,value}', '80'))), '[]', '[]');
  if (select value from assets where parent_asset_id = k_top and bank_ref = 's3') = 80 and (select count(*) from record_history where user_id = uid) = n
    then passed := passed + 1; else failed := failed || 'K4 a value the institution keeps up to date was saved as history'::text; end if;
  perform bank_sync_store(b_conn, null, null, 0, jsonb_build_array(jsonb_build_object('bank_ref', 'inv', 'side', 'invest', 'balance', 600, 'holdings', jsonb_set(k_list, '{0,quantity}', '11'))), '[]', '[]');
  if exists (select 1 from assets where id = k_old and quantity = 11 and purchase_price is null) and (select count(*) from record_history where user_id = uid) > n
    then passed := passed + 1; else failed := failed || 'K4 a changed number of shares was not kept as it should be'::text; end if;
  -- K5. More tickers than an account may follow: every position is still
  -- there, and the ones past the limit simply have no live price.
  begin
    perform bank_sync_store(b_conn, null, null, 0, jsonb_build_array(jsonb_build_object('bank_ref', 'inv', 'side', 'invest', 'balance', 600, 'holdings',
      (select jsonb_agg(jsonb_build_object('ref', 'm' || g, 'symbol', 'ZZM' || g, 'name', 'ZZ many', 'kind', 'stock', 'quantity', 1, 'cost', 1, 'value', g)) from generate_series(1, 70) g))), '[]', '[]');
    if (select count(*) from assets where parent_asset_id = k_top) = 70 and (select count(price_symbol) from assets where parent_asset_id = k_top) between 1 and 50
      and (select price_symbol from assets where parent_asset_id = k_top and bank_ref = 'm70') = 'ZZM70'
      then passed := passed + 1; else failed := failed || 'K5 a large account was not stored as it should be'::text; end if;
  exception when others then failed := failed || format('K5 a large account was refused: %s', sqlerrm); end;
  -- K6. An investment account feeds an asset, one only, and never another
  -- person's.
  begin
    update bank_accounts set account_id = b_mine where id = b_acc;
    failed := failed || 'K6 an investment account was matched to a spending account'::text;
  exception when check_violation then passed := passed + 1; end;
  begin
    update bank_accounts set asset_id = o_asset where id = b_acc;
    failed := failed || 'K6 a connected account was matched to another person''s asset'::text;
  exception when others then
    if sqlerrm = 'money_not_yours' then passed := passed + 1; else failed := failed || format('K6 wrong error %s', sqlerrm); end if;
  end;
  -- K7. A plan that gives only a total is one line worth that total, and the
  -- balance check has nothing to say about it.
  insert into assets (name, type, value) values ('ZZ test plan', 'traditional_401k', 100) returning id into k_plan;
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"plan","name":"ZZ plan","side":"invest","subtype":"401k","balance":5000,"holdings":[]}]', '[]', '[]');
  update bank_accounts set asset_id = k_plan where bank_ref = 'plan' and connection_id = b_conn;
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"plan","name":"ZZ plan","side":"invest","subtype":"401k","balance":5200,"holdings":[]}]', '[]', '[]');
  if (select count(*) from assets where parent_asset_id = k_plan and bank_ref = 'whole' and value = 5200) = 1
    and not exists (select 1 from reconcile_balances() where balance_id in (k_plan, k_top))
    then passed := passed + 1; else failed := failed || 'K7 a plan with only a total was not kept as one line'::text; end if;
  -- A total alone leaves what was typed in (100), and a list that comes later
  -- takes the place of it.
  delete from assets where parent_asset_id = k_plan;
  insert into assets (name, type, value, quantity, purchase_price, parent_asset_id) values ('ZZTYPED', 'traditional_401k', 90, 1, 90, k_plan);
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"plan","name":"ZZ plan","side":"invest","subtype":"401k","balance":5300,"holdings":[]}]', '[]', '[]');
  if (select array_agg(name) from assets where parent_asset_id = k_plan) = array['ZZTYPED'] then passed := passed + 1; else failed := failed || 'K7 a total alone replaced what was typed in'::text; end if;
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"plan","name":"ZZ plan","side":"invest","subtype":"401k","balance":5300,"holdings":[{"ref":"p1","symbol":null,"name":"ZZ Trust","kind":"fund","quantity":10,"cost":null,"value":5300,"currency":"USD"}]}]', '[]', '[]');
  if (select array_agg(name) from assets where parent_asset_id = k_plan) = array['ZZ Trust'] then passed := passed + 1; else failed := failed || 'K7 a list that came later did not take over'::text; end if;
  -- K8. Letting go of the connection leaves everything it brought, and leaves
  -- it the person's own.
  delete from bank_connections where id = b_conn;
  if (select count(*) from assets where parent_asset_id = k_top and bank_ref is null) = 70 then passed := passed + 1; else failed := failed || 'K8 disconnecting removed holdings'::text; end if;

  -- K9. An account that has never been given a list goes by its total (100),
  -- that one line is taken up again by the next connection, and what someone
  -- typed in is never replaced by a total that says nothing.
  delete from assets where parent_asset_id = k_plan;
  insert into bank_connections (environment, sealed, status) values ('sandbox', 'v1.zz', 'active') returning id into b_conn;
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"plan","side":"invest","subtype":"401k","balance":5000}]', '[]', '[]');
  update bank_accounts set asset_id = k_plan where connection_id = b_conn;
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"plan","side":"invest","subtype":"401k","balance":5100,"unread":"none"}]', '[]', '[]');
  if (select array_agg(value) from assets where parent_asset_id = k_plan) = array[5100::numeric] and exists (select 1 from assets where parent_asset_id = k_plan and bank_ref = 'whole')
    then passed := passed + 1; else failed := failed || 'K9 an account with no list did not follow its total'::text; end if;
  update assets set purchase_price = 4000, investment_bucket = 'Other' where parent_asset_id = k_plan;
  delete from bank_connections where id = b_conn;
  insert into bank_connections (environment, sealed, status) values ('sandbox', 'v1.zz', 'active') returning id into b_conn;
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"plan","side":"invest","subtype":"401k","balance":6000,"holdings":[]}]', '[]', '[]');
  update bank_accounts set asset_id = k_plan where connection_id = b_conn;
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"plan","side":"invest","subtype":"401k","balance":6100,"holdings":[]}]', '[]', '[]');
  if (select count(*) from assets where parent_asset_id = k_plan) = 1
    and exists (select 1 from assets where parent_asset_id = k_plan and bank_ref = 'whole' and value = 6100 and purchase_price = 4000 and investment_bucket = 'Other')
    then passed := passed + 1; else failed := failed || 'K9 the line left by an earlier connection was not taken up again'::text; end if;
  delete from bank_connections where id = b_conn;
  delete from assets where parent_asset_id = k_plan;
  insert into assets (name, type, value, quantity, purchase_price, parent_asset_id) values ('ZZTYPED', 'traditional_401k', 90, 1, 90, k_plan);
  insert into bank_connections (environment, sealed, status) values ('sandbox', 'v1.zz', 'active') returning id into b_conn;
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"plan","side":"invest","subtype":"401k","balance":0}]', '[]', '[]');
  update bank_accounts set asset_id = k_plan where connection_id = b_conn;
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"plan","side":"invest","subtype":"401k","balance":0}]', '[]', '[]');
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"plan","side":"invest","subtype":"401k","balance":70}]', '[]', '[]');
  if (select array_agg(name) from assets where parent_asset_id = k_plan) = array['ZZTYPED'] then passed := passed + 1; else failed := failed || 'K9 a total with no list replaced what was typed in'::text; end if;
  -- K10. The day a loan's figure goes down is noted, and only then.
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"car","side":"debt","subtype":"auto","balance":8000}]', '[]', '[]');
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"car","side":"debt","subtype":"auto","balance":8010}]', '[]', '[]');
  select count(*) into n from bank_accounts where connection_id = b_conn and bank_ref = 'car' and balance_dropped_at is null;
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"car","side":"debt","subtype":"auto","balance":7600}]', '[]', '[]');
  if n = 1 and exists (select 1 from bank_accounts where connection_id = b_conn and bank_ref = 'car' and balance_dropped_at is not null)
    then passed := passed + 1; else failed := failed || 'K10 a payment reaching a loan was not noted'::text; end if;
  -- K11. Purchases from a card that did not share them until now are history,
  -- however recent, and the ones after that are not.
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"card","side":"debt","subtype":"credit card","balance":40,"unread":"ask"}]', '[]', '[]');
  update bank_accounts set started_on = current_date where connection_id = b_conn and bank_ref = 'card';
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"card","side":"debt","subtype":"credit card","balance":40}]',
    jsonb_build_array(jsonb_build_object('bank_ref', 'k11a', 'account', 'card', 'posted_on', current_date, 'name', 'ZZ', 'amount', 9)), '[]');
  perform bank_sync_store(b_conn, null, null, 0, '[{"bank_ref":"card","side":"debt","subtype":"credit card","balance":49}]',
    jsonb_build_array(jsonb_build_object('bank_ref', 'k11b', 'account', 'card', 'posted_on', current_date, 'name', 'ZZ', 'amount', 9)), '[]');
  if (select array_agg(history order by bank_ref) from bank_transactions where bank_ref in ('k11a', 'k11b')) = array[true, false]
    then passed := passed + 1; else failed := failed || 'K11 purchases shared for the first time were not kept as history'::text; end if;
  delete from bank_connections where id = b_conn;

  -- G2. The newcomer, signed in, sees none of anyone else's choices: of the
  -- per-symbol market data only the shared rows for the public list, and no
  -- deals at all. Checked last, because it changes who the test is signed in as.
  perform set_config('request.jwt.claims', json_build_object('sub', newcomer, 'role', 'authenticated')::text, true);
  select count(*) into n from (
    select symbol, owner from daily_prices union all select symbol, owner from asset_price_findings
    union all select symbol, owner from market_index_findings union all select symbol, owner from symbol_fundamentals) x
   where owner <> '00000000-0000-0000-0000-000000000000' or upper(btrim(symbol)) not in (select public_symbols());
  select count(*) into v from deal_findings;
  if n = 0 and v = 0 then passed := passed + 1;
  else failed := failed || format('G2 a new account saw %s rows of other people''s symbols and %s of their deals', n, v); end if;

  -- J7. Not on the list: no connection, no way onto the list, no count of what
  -- is left, and nothing of anyone else's.
  begin
    insert into bank_connections (environment) values ('sandbox');
    failed := failed || 'J7 an account not on the list connected a bank'::text;
  exception when insufficient_privilege then passed := passed + 1; end;
  begin
    insert into bank_access (user_id) values (newcomer);
    failed := failed || 'J7 an account put itself on the list'::text;
  exception when insufficient_privilege then passed := passed + 1; end;
  begin
    perform bank_sync_store(b_conn, 'c3', 'c4', 0, '[]', '[]', '[]');
    failed := failed || 'J7 a check of another person''s bank was saved'::text;
  exception when others then
    if sqlerrm = 'bank_not_found' then passed := passed + 1; else failed := failed || format('J7 wrong error %s', sqlerrm); end if;
  end;
  if bank_slots_used() is null and (select count(*) from bank_access) + (select count(*) from bank_connections) + (select count(*) from bank_accounts) + (select count(*) from bank_transactions) = 0
    then passed := passed + 1; else failed := failed || 'J7 an account not on the list saw something of a bank'::text; end if;

  -- G5. Listing every symbol that has rows, the attack 93 did not stop, still
  -- shows nothing: a copy belongs to its owner whatever the reader follows.
  insert into watchlist_symbols (symbol) select s from unnest(dict) s where s ~ '^[A-Za-z0-9][A-Za-z0-9.\-]{0,14}$' on conflict do nothing;
  insert into watchlist_symbols (symbol) values ('ZZPRIV') on conflict do nothing;
  select count(*) into n from (
    select symbol, owner from daily_prices union all select symbol, owner from asset_price_findings
    union all select symbol, owner from market_index_findings union all select symbol, owner from symbol_fundamentals) x
   where owner <> '00000000-0000-0000-0000-000000000000' or upper(btrim(symbol)) not in (select public_symbols());
  if n = 0 then passed := passed + 1;
  else failed := failed || format('G5 after listing every symbol a new account saw %s rows that are not shared', n); end if;

  -- G6. At most 50 companies outside the public list, owned and tracked
  -- together, so one account cannot take the price job's whole budget.
  begin
    insert into watchlist_symbols (symbol) select 'ZZCAP' || g from generate_series(1, 51) g;
    failed := failed || 'G6 an account followed more than 50 private companies'::text;
  exception when others then
    if sqlerrm = 'symbol_limit' then passed := passed + 1; else failed := failed || format('G6 wrong error %s', sqlerrm); end if;
  end;

  -- ---- H. Storage limits ---------------------------------------------------

  -- H1. Rows per account, checked once per statement.
  begin
    insert into investment_targets (bucket, target_percent) select 'ZZ test ' || g, 0 from generate_series(1, 101) g;
    failed := failed || 'H1 an account saved more target buckets than the limit'::text;
  exception when others then
    if sqlerrm = 'row_limit' then passed := passed + 1; else failed := failed || format('H1 wrong error %s', sqlerrm); end if;
  end;
  -- H2. Text longer than the app keeps.
  begin
    insert into expenses (amount, category, payment_type, description) values (5, 'Food', 'cash', repeat('x', 501));
    failed := failed || 'H2 a 501-character description was saved'::text;
  exception when check_violation then
    if sqlerrm like '%expenses_description_length%' then passed := passed + 1; else failed := failed || format('H2 wrong check %s', sqlerrm); end if;
  end;
  -- H3. A ticker has to look like one.
  begin
    insert into watchlist_symbols (symbol) values ('ZZ BAD');
    failed := failed || 'H3 a ticker with a space was saved'::text;
  exception when check_violation then passed := passed + 1; end;
  -- H4. Past the day's allowance of earlier versions, an edit is refused
  -- rather than history being thrown away.
  insert into expenses (amount, category, payment_type, description) values (5, 'Food', 'cash', 'ZZ test newcomer') returning id into n_exp;
  begin
    update expenses set description = 'ZZ test newcomer edited' where id = n_exp;
    failed := failed || 'H4 an edit past the history allowance was saved'::text;
  exception when others then
    if sqlerrm = 'history_limit' then passed := passed + 1; else failed := failed || format('H4 wrong error %s', sqlerrm); end if;
  end;

  raise exception 'money tests: % passed, % failed%', passed, coalesce(array_length(failed, 1), 0),
    case when array_length(failed, 1) > 0 then ': ' || array_to_string(failed, ' | ') else '' end;
end $$;
