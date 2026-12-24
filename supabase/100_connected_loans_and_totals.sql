-- 100: what a connected loan owes, and an investment account with no list.
--
-- balance_dropped_at: when the bank's figure for an account was last seen to go
-- down. For a loan only a payment does that, so it is how the app tells whether
-- a payment written down here is already in the bank's figure. Without it the
-- same payment came off twice, or was undone for a week.
--
-- unread: why part of an account can't be read. 'ask' when the person was never
-- asked to share its purchases (or what is in it), 'none' when the company does
-- not offer them, null when nothing is missing. Said on the card, because a card
-- that brings in nothing looks the same as one not used.
--
-- bank_apply_holdings(), as in 99 except:
--   a company can answer with what an account is worth and an empty list of what
--   is in it, for hours after connecting or for good. 99 took that as the whole
--   answer and put one "Everything in this account" line in place of whatever
--   had been typed in. That now happens only when there is nothing else to keep;
--   a real list, when it comes, still takes the place of both;
--   an account that has never been given a list at all goes by its total too,
--   instead of staying at what it was worth on the day it was matched;
--   that one line, left behind by an earlier connection, is taken up again. Read
--   as typed in by hand, it kept the account at an old value for good.
--
-- bank_sync_store(), as in 99 except that it stores the two columns, and that
-- purchases arriving from an account that did not share them before are history.

alter table public.bank_accounts
  add column balance_dropped_at timestamptz,
  add column unread text,
  add constraint bank_accounts_unread_check check (unread in ('ask', 'none'));

create or replace function public.bank_apply_holdings(p_bank_account uuid)
returns integer
language plpgsql
set search_path = public
as $$
declare
  src record;
  parent record;
  item record;
  have record;
  items jsonb;
  kept uuid[] := '{}';
  followed text[];
  room int;
  sym text;
  cost_now numeric;
  next_place int;
  n int;
  changes int := 0;
begin
  select id, asset_id, holdings, bank_balance into src from bank_accounts
   where id = p_bank_account and side = 'invest' and asset_id is not null and not left_out for update;
  if not found then return 0; end if;
  select id, user_id, type into parent from assets where id = src.asset_id and parent_asset_id is null for update;
  if not found then return 0; end if;

  items := coalesce(src.holdings, '[]');
  if jsonb_array_length(items) = 0 then
    -- No list at all: a workplace plan that only gives a total, which is then
    -- one line. But an account with anything else in it here, from an earlier
    -- list or typed in by hand, keeps that, unless it is said to be empty. The
    -- one line itself, left over from an earlier connection, is not that.
    if src.bank_balance is null or src.bank_balance < 0 or ((src.holdings is null or src.bank_balance > 0) and exists (
        select 1 from assets where parent_asset_id = parent.id and bank_ref is distinct from 'whole'
           and not (bank_ref is null and price_symbol is null and name = 'Everything in this account'))) then
      return 0;
    end if;
    items := jsonb_build_array(jsonb_build_object('ref', 'whole', 'name', 'Everything in this account', 'kind', 'other', 'value', src.bank_balance));
  end if;

  select coalesce(array_agg(s), '{}') into followed from (
    select upper(btrim(symbol)) as s from watchlist_symbols where user_id = parent.user_id
    union
    select upper(btrim(price_symbol)) from assets where user_id = parent.user_id and price_symbol is not null) x;
  -- limit_followed_symbols() allows 50 outside the public list and refuses
  -- the whole save past it. The largest positions get the live prices.
  select 50 - count(*) into room from unnest(followed) f where f not in (select public_symbols());
  select coalesce(max(sort_order), 0) into next_place from assets where parent_asset_id = parent.id;

  for item in
    select i.ref, upper(btrim(i.symbol)) as symbol, coalesce(nullif(btrim(left(i.name, 200)), ''), 'Unnamed holding') as name,
           i.kind, round(i.quantity, 8) as quantity, round(i.cost, 2) as cost, round(i.value, 2) as value
      from jsonb_to_recordset(items) as i(ref text, symbol text, name text, kind text, quantity numeric, cost numeric, value numeric, currency text)
     where i.ref is not null and i.value >= 0 and coalesce(i.quantity, 0) >= 0 and coalesce(i.currency, 'USD') = 'USD'
     order by i.value desc, i.ref
  loop
    select * into have from assets
     where parent_asset_id = parent.id and not (id = any(kept))
       and (bank_ref = item.ref or (bank_ref is null and item.symbol is not null and upper(btrim(price_symbol)) = item.symbol)
         or (bank_ref is null and item.ref = 'whole' and price_symbol is null and name = 'Everything in this account'))
     order by (bank_ref is not null) desc, created_at limit 1;

    sym := item.symbol;
    if sym is not null and not (sym = any(followed)) then
      if sym in (select public_symbols()) then followed := followed || sym;
      elsif room > 0 then followed := followed || sym; room := room - 1;
      else sym := null;
      end if;
    end if;
    -- What was paid is often not reported. A figure typed in is kept while the
    -- number of shares it was for is unchanged.
    cost_now := case when item.cost >= 0 then item.cost
                     when have.id is not null and have.quantity is not distinct from item.quantity then have.purchase_price end;

    if have.id is null then
      next_place := next_place + 1;
      insert into assets (name, type, value, price_symbol, quantity, purchase_price, parent_asset_id, bank_ref, sort_order, investment_bucket)
      values (coalesce(item.symbol, item.name), parent.type, item.value, sym, item.quantity, cost_now, parent.id, item.ref, next_place,
              case item.kind when 'stock' then 'Stocks' when 'bond' then 'Bonds' when 'cash' then 'Cash' when 'crypto' then 'Crypto' end)
      returning id into have.id;
      changes := changes + 1;
    else
      update assets a set name = coalesce(item.symbol, item.name), value = item.value, price_symbol = sym, quantity = item.quantity,
             purchase_price = cost_now, bank_ref = item.ref, type = parent.type
       where a.id = have.id
         and (a.name, a.value, a.price_symbol, a.quantity, a.purchase_price, a.bank_ref, a.type)
             is distinct from (coalesce(item.symbol, item.name), item.value, sym, item.quantity, cost_now, item.ref, parent.type);
      get diagnostics n = row_count;
      changes := changes + n;
    end if;
    kept := kept || have.id;
  end loop;

  -- Everything it lists is something that can't be held here, so there is
  -- nothing to compare with and nothing is removed.
  if cardinality(kept) = 0 then return 0; end if;
  delete from assets where parent_asset_id = parent.id and not (id = any(kept));
  get diagnostics n = row_count;
  return changes + n;
end;
$$;
revoke all on function public.bank_apply_holdings(uuid) from public, anon;
grant execute on function public.bank_apply_holdings(uuid) to authenticated, service_role;

create or replace function public.bank_sync_store(
  p_connection uuid, p_from text, p_to text, p_pending integer,
  p_accounts jsonb, p_changed jsonb, p_removed jsonb)
returns integer
language plpgsql
set search_path = public
as $$
declare
  at_cursor text;
  waiting integer;
  opened uuid[];
begin
  select sync_cursor into at_cursor from bank_connections
   where id = p_connection and status in ('active', 'needs_sign_in') for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'bank_not_found';
  end if;
  if at_cursor is distinct from p_from then
    raise exception using errcode = 'P0001', message = 'bank_stale';
  end if;

  -- Accounts whose purchases were not shared until now. Whatever comes with
  -- them the first time is from before, and already in the bank's figure.
  select coalesce(array_agg(b.id), '{}') into opened
    from bank_accounts b join jsonb_to_recordset(p_accounts) as a(bank_ref text, unread text) on a.bank_ref = b.bank_ref
   where b.connection_id = p_connection and b.side <> 'invest' and b.unread is not null and a.unread is null;

  insert into bank_accounts as b (connection_id, bank_ref, name, mask, side, subtype, currency, bank_balance, balance_at, holdings, holdings_at, unread)
  select distinct on (a.bank_ref) p_connection, a.bank_ref, left(a.name, 200), left(a.mask, 20), a.side,
         left(a.subtype, 60), left(a.currency, 10), round(a.balance, 2), now(),
         a.holdings, case when a.holdings is not null then now() end, a.unread
    from jsonb_to_recordset(p_accounts)
      as a(bank_ref text, name text, mask text, side text, subtype text, currency text, balance numeric, holdings jsonb, unread text)
   order by a.bank_ref
  on conflict (connection_id, bank_ref) do update
    set name = excluded.name, mask = excluded.mask, subtype = excluded.subtype, currency = excluded.currency,
        bank_balance = excluded.bank_balance, balance_at = excluded.balance_at,
        holdings = coalesce(excluded.holdings, b.holdings), holdings_at = coalesce(excluded.holdings_at, b.holdings_at), unread = excluded.unread,
        balance_dropped_at = case when excluded.bank_balance < b.bank_balance then now() else b.balance_dropped_at end;

  -- Only what this check brought. A list that could not be read this time is
  -- left as it was, here and in the account it feeds. One that has never had a
  -- list goes by its total.
  perform bank_apply_holdings(b.id) from bank_accounts b
   where b.connection_id = p_connection and b.asset_id is not null and not b.left_out and (b.holdings_at = now() or b.holdings is null);

  -- A row still waiting takes whatever the bank says now. One already dealt
  -- with keeps the figure that was used, and a different one is noted beside it.
  insert into bank_transactions as t (bank_account_id, bank_ref, posted_on, bought_on, name, merchant, amount, bank_category, history)
  select distinct on (b.id, c.bank_ref) b.id, c.bank_ref, c.posted_on, coalesce(c.bought_on, c.posted_on),
         left(c.name, 500), left(c.merchant, 200), round(c.amount, 2), left(c.category, 100),
         b.started_on is null or c.posted_on < b.started_on - 7 or b.id = any(opened)
    from rows from (jsonb_to_recordset(p_changed)
      as (bank_ref text, account text, posted_on date, bought_on date, name text, merchant text, amount numeric, category text))
      with ordinality as c(bank_ref, account, posted_on, bought_on, name, merchant, amount, category, n)
    join bank_accounts b on b.connection_id = p_connection and b.bank_ref = c.account
   where not b.left_out and round(c.amount, 2) <> 0
   order by b.id, c.bank_ref, c.n desc
  on conflict (bank_account_id, bank_ref) do update
    set posted_on = case when t.status = 'new' then excluded.posted_on else t.posted_on end,
        bought_on = case when t.status = 'new' then excluded.bought_on else t.bought_on end,
        name = case when t.status = 'new' then excluded.name else t.name end,
        merchant = case when t.status = 'new' then excluded.merchant else t.merchant end,
        bank_category = case when t.status = 'new' then excluded.bank_category else t.bank_category end,
        amount = case when t.status = 'new' then excluded.amount else t.amount end,
        changed_to = case when t.status in ('added', 'matched') and excluded.amount <> t.amount then excluded.amount end;

  delete from bank_transactions t using bank_accounts b
   where b.id = t.bank_account_id and b.connection_id = p_connection
     and t.status in ('new', 'skipped')
     and t.bank_ref in (select jsonb_array_elements_text(p_removed));
  update bank_transactions t set taken_back = true from bank_accounts b
   where b.id = t.bank_account_id and b.connection_id = p_connection
     and t.status in ('added', 'matched')
     and t.bank_ref in (select jsonb_array_elements_text(p_removed));

  update bank_connections
     set sync_cursor = nullif(p_to, ''), pending_count = greatest(coalesce(p_pending, 0), 0),
         last_synced_at = now(), status = 'active'
   where id = p_connection;

  select count(*) into waiting from bank_transactions t join bank_accounts b on b.id = t.bank_account_id
   where b.connection_id = p_connection and t.status = 'new';
  return waiting;
end;
$$;
revoke all on function public.bank_sync_store(uuid, text, text, integer, jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.bank_sync_store(uuid, text, text, integer, jsonb, jsonb, jsonb) to authenticated, service_role;
