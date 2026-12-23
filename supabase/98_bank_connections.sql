-- READING PURCHASES FROM A BANK, FOR THE PEOPLE ALLOWED TO.
--
-- The person signs in to their bank on the provider's own page (Plaid), the
-- Worker keeps the key that lets it READ transactions, and new purchases wait
-- in a list until the person adds them. Nothing here can move real money.
--
-- Who may connect a bank: only accounts listed in bank_access. The free plan
-- allows 10 connections for the WHOLE app, ever (removing one does not give
-- it back), so this cannot be open to everyone who signs up. The list is
-- written with the server key only, and never from this file, because this
-- file is public:
--
--     insert into public.bank_access (user_id) values ('...');
--
-- The key. bank_connections.sealed holds the provider's key encrypted with a
-- secret only the Worker has (server/bank.js), tied to this row and this
-- person. Reading the row, a backup or the whole database gives nobody a
-- usable key.
--
-- What is stored. Three tables, each the person's own rows only:
--   bank_connections   one sign-in at one bank
--   bank_accounts      each card or account behind it, the bank's own balance,
--                      and which of the app's accounts it is
--   bank_transactions  what the bank reported, and what was done with it:
--                      still waiting, added, matched to a record already
--                      here, or left out
--
-- history: true for anything the bank's balance already included when the
-- account was matched up. Adding one of those records the spending and moves
-- no balance (source 'import', the same rule as a CSV file). Everything after
-- is an ordinary purchase, source 'bank', and moves the balance like one typed
-- in, so reconcile_balances() needs nothing new.
--
-- Not in record_history: these rows are a copy of what the bank said, change
-- on every check, and can be fetched again. The expenses made from them are
-- kept like any other.
--
-- apply_money() may now update bank_transactions, so a purchase and the row it
-- came from change together or not at all: two devices adding the same one at
-- the same moment cannot both succeed. Otherwise it is exactly 96's.

create table public.bank_access (
  user_id uuid primary key references auth.users on delete cascade,
  added_at timestamptz not null default now()
);
alter table public.bank_access enable row level security;
create policy "own bank access" on public.bank_access
  for select using ((select auth.uid()) = user_id);
revoke all on public.bank_access from anon, authenticated;
grant select on public.bank_access to authenticated;
grant select, insert, update, delete on public.bank_access to service_role;

create table public.bank_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  environment text not null,
  status text not null default 'linking',
  institution text,
  sealed text not null default '',
  bank_ref text,
  sync_cursor text,
  pending_count integer not null default 0,
  last_synced_at timestamptz,
  created_at timestamptz not null default now(),
  constraint bank_connections_environment_check check (environment in ('sandbox', 'production')),
  constraint bank_connections_status_check check (status in ('linking', 'active', 'needs_sign_in', 'removed')),
  constraint bank_connections_institution_length check (length(institution) <= 200),
  constraint bank_connections_sealed_length check (length(sealed) <= 2000),
  constraint bank_connections_bank_ref_length check (length(bank_ref) <= 200),
  constraint bank_connections_sync_cursor_length check (length(sync_cursor) <= 1000)
);
alter table public.bank_connections enable row level security;
create policy "own bank connections" on public.bank_connections
  for select using ((select auth.uid()) = user_id);
create policy "add own bank connections when allowed" on public.bank_connections
  for insert with check ((select auth.uid()) = user_id
    and exists (select 1 from public.bank_access a where a.user_id = (select auth.uid())));
create policy "change own bank connections" on public.bank_connections
  for update using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "remove own bank connections" on public.bank_connections
  for delete using ((select auth.uid()) = user_id);
revoke all on public.bank_connections from anon;
grant select, insert, update, delete on public.bank_connections to authenticated;
grant select, insert, update, delete on public.bank_connections to service_role;

create table public.bank_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  connection_id uuid not null references public.bank_connections(id) on delete cascade,
  bank_ref text not null,
  name text,
  mask text,
  side text not null,
  subtype text,
  currency text,
  bank_balance numeric(14,2),
  balance_at timestamptz,
  account_id uuid references public.accounts(id) on delete set null,
  started_on date,
  left_out boolean not null default false,
  created_at timestamptz not null default now(),
  constraint bank_accounts_side_check check (side in ('asset', 'debt')),
  constraint bank_accounts_bank_ref_length check (length(bank_ref) <= 200),
  constraint bank_accounts_name_length check (length(name) <= 200),
  constraint bank_accounts_mask_length check (length(mask) <= 20),
  constraint bank_accounts_subtype_length check (length(subtype) <= 60),
  constraint bank_accounts_currency_length check (length(currency) <= 10),
  unique (connection_id, bank_ref)
);
-- One of the app's accounts is one account at the bank. Two feeding the same
-- one would each move its balance.
create unique index bank_accounts_one_each on public.bank_accounts (account_id) where account_id is not null;
alter table public.bank_accounts enable row level security;
create policy "own bank accounts" on public.bank_accounts
  for all using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
revoke all on public.bank_accounts from anon;
grant select, insert, update, delete on public.bank_accounts to authenticated;
grant select, insert, update, delete on public.bank_accounts to service_role;

create table public.bank_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  bank_account_id uuid not null references public.bank_accounts(id) on delete cascade,
  bank_ref text not null,
  posted_on date not null,
  bought_on date not null,
  name text,
  merchant text,
  -- Positive is money that left the account or was charged to the card,
  -- negative is money that came in or paid the card down.
  amount numeric(12,2) not null,
  bank_category text,
  history boolean not null default false,
  status text not null default 'new',
  expense_id uuid references public.expenses(id) on delete set null,
  activity_id uuid references public.account_activity(id) on delete set null,
  -- Set when the bank changes or takes back something already dealt with, so
  -- the app can say so instead of quietly disagreeing.
  changed_to numeric(12,2),
  taken_back boolean not null default false,
  created_at timestamptz not null default now(),
  constraint bank_transactions_status_check check (status in ('new', 'added', 'matched', 'skipped')),
  constraint bank_transactions_amount_check check (amount <> 0),
  constraint bank_transactions_bank_ref_length check (length(bank_ref) <= 200),
  constraint bank_transactions_name_length check (length(name) <= 500),
  constraint bank_transactions_merchant_length check (length(merchant) <= 200),
  constraint bank_transactions_bank_category_length check (length(bank_category) <= 100),
  unique (bank_account_id, bank_ref)
);
create index bank_transactions_waiting_idx on public.bank_transactions (user_id, status);
create index bank_transactions_expense_idx on public.bank_transactions (expense_id) where expense_id is not null;
create index bank_transactions_activity_idx on public.bank_transactions (activity_id) where activity_id is not null;
alter table public.bank_transactions enable row level security;
create policy "own bank transactions" on public.bank_transactions
  for all using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
revoke all on public.bank_transactions from anon;
grant select, insert, update, delete on public.bank_transactions to authenticated;
grant select, insert, update, delete on public.bank_transactions to service_role;

create trigger same_owner before insert or update of connection_id, account_id on public.bank_accounts
  for each row execute function public.check_same_owner('connection_id:bank_connections', 'account_id:accounts');
create trigger same_owner before insert or update of bank_account_id, expense_id, activity_id on public.bank_transactions
  for each row execute function public.check_same_owner('bank_account_id:bank_accounts', 'expense_id:expenses', 'activity_id:account_activity');

create trigger row_cap after insert on public.bank_connections
  referencing new table as added for each statement execute function public.enforce_row_cap('50');
create trigger row_cap after insert on public.bank_accounts
  referencing new table as added for each statement execute function public.enforce_row_cap('200');
create trigger row_cap after insert on public.bank_transactions
  referencing new table as added for each statement execute function public.enforce_row_cap('20000');

-- How many of the plan's connections are gone, over every account, because the
-- 10 are shared. Only someone who may connect a bank gets a number; removed
-- ones still count, because the provider still counts them.
create or replace function public.bank_slots_used()
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select case when exists (select 1 from public.bank_access a where a.user_id = auth.uid())
    then (select count(*)::int from public.bank_connections c
           where c.environment = 'production' and c.status <> 'linking')
    end
$$;
revoke all on function public.bank_slots_used() from public, anon;
grant execute on function public.bank_slots_used() to authenticated, service_role;

-- One check of one bank, saved in one go with the place it got to. p_from is
-- the place the check started from: if another device finished a check in
-- between, nothing is saved here and the next check carries on from there.
--
-- p_accounts: [{bank_ref, name, mask, side, subtype, currency, balance}]
-- p_changed:  [{bank_ref, account, posted_on, bought_on, name, merchant, amount, category}]
-- p_removed:  [bank_ref, ...]
--
-- SECURITY INVOKER: it runs as the person, so row-level security applies to
-- every row it touches.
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

  insert into bank_accounts as b (connection_id, bank_ref, name, mask, side, subtype, currency, bank_balance, balance_at)
  select distinct on (a.bank_ref) p_connection, a.bank_ref, left(a.name, 200), left(a.mask, 20), a.side,
         left(a.subtype, 60), left(a.currency, 10), round(a.balance, 2), now()
    from jsonb_to_recordset(p_accounts)
      as a(bank_ref text, name text, mask text, side text, subtype text, currency text, balance numeric)
   order by a.bank_ref
  on conflict (connection_id, bank_ref) do update
    set name = excluded.name, mask = excluded.mask, subtype = excluded.subtype, currency = excluded.currency,
        bank_balance = excluded.bank_balance, balance_at = excluded.balance_at;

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

create or replace function public.apply_money(steps jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  step jsonb;
  op text;
  tbl text;
  out jsonb := '[]'::jsonb;
  refs jsonb := '{}'::jsonb;
  cur numeric;
  nxt numeric;
  change numeric;
  rec jsonb;
  recs jsonb;
  expect jsonb;
  cols text;
  sets text;
  conds text;
  rid uuid;
  ids jsonb;
  target text;
  n int;
  total int;
begin
  if steps is null or jsonb_typeof(steps) <> 'array' or jsonb_array_length(steps) = 0 then
    raise exception using errcode = '22023', message = 'money_bad_step', detail = 'steps must be a non-empty array';
  end if;

  for step in select value from jsonb_array_elements(steps) loop
    op := step->>'op';
    change := null;

    if op in ('asset', 'asset_set') then
      select value into cur from assets where id = (step->>'id')::uuid for update;
      if not found then
        raise exception using errcode = 'P0002', message = 'money_not_found', detail = jsonb_build_object('table', 'assets', 'id', step->>'id')::text;
      end if;
      if op = 'asset' then
        change := round((step->>'delta')::numeric, 2);
        nxt := cur + change;
        if change < 0 and jsonb_typeof(step->'floor') = 'number' and nxt < (step->>'floor')::numeric then
          raise exception using errcode = 'P0001', message = 'money_floor',
            detail = jsonb_build_object('id', step->>'id', 'value', cur, 'floor', (step->>'floor')::numeric)::text;
        end if;
      else
        nxt := round((step->>'value')::numeric, 2);
        change := nxt - cur;
      end if;
      if nxt is null then
        raise exception using errcode = '22023', message = 'money_bad_step', detail = 'asset step needs a number';
      end if;
      if change <> 0 then
        update assets set value = nxt where id = (step->>'id')::uuid;
      end if;
      out := out || jsonb_build_array(jsonb_build_object('before', cur, 'after', nxt));

    elsif op in ('liability', 'liability_set') then
      select balance into cur from liabilities where id = (step->>'id')::uuid for update;
      if not found then
        raise exception using errcode = 'P0002', message = 'money_not_found', detail = jsonb_build_object('table', 'liabilities', 'id', step->>'id')::text;
      end if;
      if op = 'liability' then
        change := round((step->>'delta')::numeric, 2);
        nxt := cur + change;
        if change > 0 and jsonb_typeof(step->'ceiling') = 'number' and nxt > (step->>'ceiling')::numeric then
          raise exception using errcode = 'P0001', message = 'money_ceiling',
            detail = jsonb_build_object('id', step->>'id', 'balance', cur, 'ceiling', (step->>'ceiling')::numeric)::text;
        end if;
        -- Refused, never floored. "strict" is still accepted so an older
        -- copy of the app sends nothing this does not understand, but it no
        -- longer changes anything: every result below zero is refused.
        if nxt < 0 then
          raise exception using errcode = 'P0001', message = 'money_below_zero',
            detail = jsonb_build_object('id', step->>'id', 'balance', cur)::text;
        end if;
      else
        nxt := round((step->>'value')::numeric, 2);
        if nxt < 0 then
          raise exception using errcode = 'P0001', message = 'money_below_zero',
            detail = jsonb_build_object('id', step->>'id', 'balance', cur)::text;
        end if;
      end if;
      if nxt is null then
        raise exception using errcode = '22023', message = 'money_bad_step', detail = 'liability step needs a number';
      end if;
      change := nxt - cur;
      if change <> 0 then
        update liabilities set balance = nxt where id = (step->>'id')::uuid;
      end if;
      out := out || jsonb_build_array(jsonb_build_object('before', cur, 'after', nxt));

    elsif op = 'insert' then
      tbl := step->>'table';
      if tbl is null or tbl not in ('expenses', 'account_activity', 'holding_sales', 'assets', 'liabilities', 'accounts', 'trips') then
        raise exception using errcode = '22023', message = 'money_bad_step', detail = 'insert into ' || coalesce(tbl, 'nothing');
      end if;
      recs := case when step ? 'rows' then step->'rows' else jsonb_build_array(step->'row') end;
      if step ? 'amount_from' then
        if not refs ? (step->>'amount_from') then
          raise exception using errcode = '22023', message = 'money_bad_step', detail = 'amount_from names no earlier step';
        end if;
        change := (refs->>(step->>'amount_from'))::numeric;
        if change = 0 and coalesce((step->>'skip_if_zero')::boolean, false) then
          out := out || jsonb_build_array('null'::jsonb);
          continue;
        end if;
      end if;
      ids := '[]'::jsonb;
      for rec in select value from jsonb_array_elements(recs) loop
        if step ? 'amount_from' then
          rec := rec || jsonb_build_object('amount', change);
        end if;
        -- user_id is never taken from the request: the column's own default,
        -- auth.uid(), fills it, so a row can only ever belong to its writer.
        select string_agg(quote_ident(a.attname), ', ' order by a.attnum) into cols
        from pg_attribute a
        where a.attrelid = format('public.%I', tbl)::regclass and a.attnum > 0
          and not a.attisdropped and a.attgenerated = ''
          and rec ? a.attname and a.attname <> 'user_id';
        if cols is null then
          raise exception using errcode = '22023', message = 'money_bad_step', detail = 'nothing to insert';
        end if;
        execute format('insert into public.%I (%s) select %s from jsonb_populate_record(null::public.%I, $1) returning id',
                       tbl, cols, cols, tbl)
          into rid using rec;
        ids := ids || to_jsonb(rid);
      end loop;
      out := out || jsonb_build_array(case when step ? 'rows'
        then jsonb_build_object('ids', ids) else jsonb_build_object('id', ids->0) end);

    elsif op = 'update' then
      tbl := step->>'table';
      if tbl is null or tbl not in ('expenses', 'subscriptions', 'income', 'assets', 'liabilities', 'bank_transactions') then
        raise exception using errcode = '22023', message = 'money_bad_step', detail = 'update of ' || coalesce(tbl, 'nothing');
      end if;
      rec := coalesce(step->'set', '{}'::jsonb);
      expect := coalesce(step->'expect', '{}'::jsonb);
      select string_agg(format('%I = r.%I', a.attname, a.attname), ', ') into sets
      from pg_attribute a
      where a.attrelid = format('public.%I', tbl)::regclass and a.attnum > 0
        and not a.attisdropped and a.attgenerated = ''
        and rec ? a.attname and a.attname not in ('id', 'user_id', 'created_at');
      if sets is null then
        raise exception using errcode = '22023', message = 'money_bad_step', detail = 'nothing to update';
      end if;
      select coalesce(string_agg(format(' and t.%I is not distinct from e.%I', a.attname, a.attname), ''), '') into conds
      from pg_attribute a
      where a.attrelid = format('public.%I', tbl)::regclass and a.attnum > 0
        and not a.attisdropped and expect ? a.attname;
      execute format('update public.%I t set %s from jsonb_populate_record(null::public.%I, $1) r, '
                     'jsonb_populate_record(null::public.%I, $2) e where t.id = $3%s',
                     tbl, sets, tbl, tbl, conds)
        using rec, expect, (step->>'id')::uuid;
      get diagnostics n = row_count;
      if n <> 1 then
        raise exception using errcode = 'P0001', message = 'money_stale', detail = jsonb_build_object('table', tbl, 'id', step->>'id')::text;
      end if;
      out := out || jsonb_build_array(jsonb_build_object('count', n));

    elsif op = 'delete' then
      tbl := step->>'table';
      if tbl is null or tbl not in ('expenses', 'account_activity', 'holding_sales', 'trips') then
        raise exception using errcode = '22023', message = 'money_bad_step', detail = 'delete from ' || coalesce(tbl, 'nothing');
      end if;
      expect := coalesce(step->'expect', '{}'::jsonb);
      select coalesce(string_agg(format(' and t.%I is not distinct from e.%I', a.attname, a.attname), ''), '') into conds
      from pg_attribute a
      where a.attrelid = format('public.%I', tbl)::regclass and a.attnum > 0
        and not a.attisdropped and expect ? a.attname;
      ids := case when step ? 'ids' then step->'ids' else jsonb_build_array(step->'id') end;
      total := 0;
      for target in select value from jsonb_array_elements_text(ids) loop
        execute format('delete from public.%I t using jsonb_populate_record(null::public.%I, $1) e where t.id = $2%s',
                       tbl, tbl, conds)
          using expect, target::uuid;
        get diagnostics n = row_count;
        if n <> 1 then
          raise exception using errcode = 'P0001', message = 'money_stale', detail = jsonb_build_object('table', tbl, 'id', target)::text;
        end if;
        total := total + n;
      end loop;
      out := out || jsonb_build_array(jsonb_build_object('count', total));

    else
      raise exception using errcode = '22023', message = 'money_bad_step', detail = 'unknown step ' || coalesce(op, 'none');
    end if;

    if step ? 'ref' then
      refs := refs || jsonb_build_object(step->>'ref', change);
    end if;
  end loop;

  return out;
end;
$$;

revoke all on function public.apply_money(jsonb) from public;
grant execute on function public.apply_money(jsonb) to authenticated, service_role;
