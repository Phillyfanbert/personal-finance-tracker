-- INVESTMENTS READ FROM A CONNECTED ACCOUNT.
--
-- 98 reads purchases from a bank. This reads what an investment account holds
-- (Fidelity, Schwab, a 401(k) at work) and keeps the account here the same,
-- with nothing to type and nothing to approve: a position is a fact the
-- institution states, not an event to be sorted into a category.
--
--   bank_connections.kind    what the sign-in was asked for. 'investments'
--                            reads holdings, and purchases too if the same
--                            sign-in has a card or a cash account.
--   bank_accounts.side       'invest' is new. Such a row feeds an ASSET
--                            (asset_id), because an investment account here is
--                            an asset with its holdings under it and usually
--                            has no row in accounts at all.
--   bank_accounts.holdings   the institution's whole list, as of holdings_at.
--                            One jsonb value because it is only ever written
--                            and read as one set.
--   assets.bank_ref          which entry in that list a holding is. Set only
--                            by bank_apply_holdings().
--
-- No activity row is written for any of it: an account with holdings is worth
-- what they are worth, which reconcile_balances() already leaves out.

alter table public.bank_connections
  add column kind text not null default 'bank',
  add constraint bank_connections_kind_check check (kind in ('bank', 'investments'));

alter table public.bank_accounts
  drop constraint bank_accounts_side_check,
  add constraint bank_accounts_side_check check (side in ('asset', 'debt', 'invest')),
  add column asset_id uuid references public.assets(id) on delete set null,
  add column holdings jsonb,
  add column holdings_at timestamptz,
  add constraint bank_accounts_feeds_one_kind check (
    case when side = 'invest' then account_id is null else asset_id is null and holdings is null end),
  add constraint bank_accounts_holdings_size check (
    case when holdings is null then true
         when jsonb_typeof(holdings) <> 'array' then false
         else jsonb_array_length(holdings) <= 400 and length(holdings::text) <= 400000 end);
create unique index bank_accounts_one_asset_each on public.bank_accounts (asset_id) where asset_id is not null;
drop trigger same_owner on public.bank_accounts;
create trigger same_owner before insert or update of connection_id, account_id, asset_id on public.bank_accounts
  for each row execute function public.check_same_owner('connection_id:bank_connections', 'account_id:accounts', 'asset_id:assets');

alter table public.assets
  add column bank_ref text,
  add constraint assets_bank_ref_length check (length(bank_ref) <= 200);
create unique index assets_one_per_bank_ref on public.assets (parent_asset_id, bank_ref) where bank_ref is not null;

-- 95's, plus one exception: the value of a holding a connected account keeps
-- up to date is not worth an earlier version each time it moves, the same as
-- one priced from the market. A bond or a cash balance has no price symbol, so
-- without this a big account would use up the person's whole history allowance
-- in a year, and then every edit they made would be refused.
create or replace function public.record_history_write()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  old_doc jsonb := to_jsonb(old);
  new_doc jsonb;
  changed text[];
  owner uuid := (to_jsonb(old) ->> 'user_id')::uuid;
  used_today int;
  used_total bigint;
begin
  if owner is not null and not exists (select 1 from auth.users u where u.id = owner) then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if tg_op = 'UPDATE' then
    new_doc := to_jsonb(new);
    if new_doc = old_doc then
      return new;
    end if;
    if tg_table_name = 'assets' then
      select array_agg(n.key) into changed
      from jsonb_each(new_doc) n
      where n.value is distinct from old_doc -> n.key;
      if changed <@ array['value', 'updated_at']
         and ((new_doc ->> 'price_symbol') is not null
              or (new_doc ->> 'bank_ref') is not null
              or exists (select 1 from public.assets c where c.parent_asset_id = (new_doc ->> 'id')::uuid)) then
        return new;
      end if;
    end if;
  end if;

  if owner is not null then
    insert into public.history_usage as u (user_id, day, today, total)
    values (owner, current_date, 1, 1)
    on conflict (user_id) do update
      set today = case when u.day = current_date then u.today + 1 else 1 end,
          day = current_date,
          total = u.total + 1
    returning u.today, u.total into used_today, used_total;
    if used_today > 15000 or used_total > 50000 then
      raise exception 'history_limit' using detail = format('%s today, %s in all', used_today, used_total);
    end if;
  end if;

  if tg_op = 'UPDATE' then
    insert into public.record_history (user_id, table_name, row_id, action, old_row, new_row)
    values (coalesce((new_doc ->> 'user_id')::uuid, (old_doc ->> 'user_id')::uuid),
            tg_table_name, (old_doc ->> 'id')::uuid, 'update', old_doc, new_doc);
    return new;
  end if;

  insert into public.record_history (user_id, table_name, row_id, action, old_row, new_row)
  values ((old_doc ->> 'user_id')::uuid, tg_table_name, (old_doc ->> 'id')::uuid, 'delete', old_doc, null);
  return old;
end;
$$;
revoke all on function public.record_history_write() from public, anon, authenticated;

-- Makes the holdings of one matched account the same as the institution's
-- list. In one transaction, so the account is never half updated.
--
-- p_bank_account's holdings:
--   [{ref, symbol, name, kind, quantity, cost, value, currency}]
-- cost and value are for the whole position. symbol is null for anything the
-- market price feed does not cover (cash, bonds, options, coins), which then
-- counts at the institution's own figure.
--
-- A row already here is kept, with its place in the list and its group: found
-- by bank_ref, or the first time by its ticker. What the institution does not
-- list is removed, because the account is what the institution says it is.
--
-- Left alone, never guessed at: anything owed (a margin loan, a short
-- position), which an asset can't hold, and anything not in US dollars. The
-- app compares the total with the institution's and says so.
--
-- SECURITY INVOKER: row-level security applies to every row it touches.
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
  if not found or src.holdings is null then return 0; end if;
  select id, user_id, type into parent from assets where id = src.asset_id and parent_asset_id is null for update;
  if not found then return 0; end if;

  items := src.holdings;
  if jsonb_array_length(items) = 0 then
    -- No list at all: a workplace plan that only gives a total, which is then
    -- one line, in place of anything typed in by hand. But an account that HAD
    -- a list and still has money in it is an institution that did not answer
    -- properly this time, so nothing changes.
    if src.bank_balance is null or src.bank_balance < 0 or (src.bank_balance > 0 and exists (
        select 1 from assets where parent_asset_id = parent.id and bank_ref <> 'whole')) then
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
       and (bank_ref = item.ref or (bank_ref is null and item.symbol is not null and upper(btrim(price_symbol)) = item.symbol))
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

-- An account nothing keeps up to date any more (disconnected, or matched to a
-- different one) is the person's own again, and so are its holdings. While
-- bank_ref is set the app holds the live price against the institution's
-- figure, which would be out of date from then on.
create or replace function public.bank_let_go()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.asset_id is not null and (tg_op = 'DELETE' or new.asset_id is distinct from old.asset_id) then
    update assets set bank_ref = null where parent_asset_id = old.asset_id and bank_ref is not null;
  end if;
  return null;
end;
$$;
revoke all on function public.bank_let_go() from public, anon, authenticated;
create trigger bank_let_go after delete or update of asset_id on public.bank_accounts
  for each row execute function public.bank_let_go();

-- 98's, plus the holdings: stored with the account they belong to, and
-- applied to the asset it feeds.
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
begin
  select sync_cursor into at_cursor from bank_connections
   where id = p_connection and status in ('active', 'needs_sign_in') for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'bank_not_found';
  end if;
  if at_cursor is distinct from p_from then
    raise exception using errcode = 'P0001', message = 'bank_stale';
  end if;

  insert into bank_accounts as b (connection_id, bank_ref, name, mask, side, subtype, currency, bank_balance, balance_at, holdings, holdings_at)
  select distinct on (a.bank_ref) p_connection, a.bank_ref, left(a.name, 200), left(a.mask, 20), a.side,
         left(a.subtype, 60), left(a.currency, 10), round(a.balance, 2), now(),
         a.holdings, case when a.holdings is not null then now() end
    from jsonb_to_recordset(p_accounts)
      as a(bank_ref text, name text, mask text, side text, subtype text, currency text, balance numeric, holdings jsonb)
   order by a.bank_ref
  on conflict (connection_id, bank_ref) do update
    set name = excluded.name, mask = excluded.mask, subtype = excluded.subtype, currency = excluded.currency,
        bank_balance = excluded.bank_balance, balance_at = excluded.balance_at,
        holdings = coalesce(excluded.holdings, b.holdings), holdings_at = coalesce(excluded.holdings_at, b.holdings_at);

  -- Only what this check brought. A list that could not be read this time is
  -- left as it was, here and in the account it feeds.
  perform bank_apply_holdings(b.id) from bank_accounts b
   where b.connection_id = p_connection and b.asset_id is not null and not b.left_out and b.holdings_at = now();

  -- A row still waiting takes whatever the bank says now. One already dealt
  -- with keeps the figure that was used, and a different one is noted beside it.
  insert into bank_transactions as t (bank_account_id, bank_ref, posted_on, bought_on, name, merchant, amount, bank_category, history)
  select distinct on (b.id, c.bank_ref) b.id, c.bank_ref, c.posted_on, coalesce(c.bought_on, c.posted_on),
         left(c.name, 500), left(c.merchant, 200), round(c.amount, 2), left(c.category, 100),
         b.started_on is null or c.posted_on < b.started_on - 7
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
