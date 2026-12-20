-- TRIPS: AN OPTIONAL SECOND LABEL ON AN EXPENSE.
--
-- A trip ("New York 2026") has a name, a start date, an optional end date
-- (blank while still away) and an optional budget. An expense may belong to
-- at most one trip; the default is none. Tagging changes nothing about the
-- money: category, monthly totals, budgets and balances read the expense
-- exactly as before. The trip report on the Reports page is built from the
-- tagged rows.
--
-- Also on the expense, optional and only offered once a trip is picked: the
-- amount in the money it was paid in (45.00 EUR). The dollar amount is still
-- the one every total uses; this is a record, never converted. Both or
-- neither, a three-letter code, and the same sign as the dollar amount.
--
-- Held to the rules every user table here follows:
--   - row-level security, own rows only (anyone may sign up, so nothing about
--     a trip is visible to another account);
--   - grants for the app and the server key, and nothing else;
--   - a length limit on the name (95) and a cap of 200 trips per account;
--   - edits and deletes keep the old version (87);
--   - an expense can only point at the same person's trip (92's check). The
--     same_owner trigger on expenses is replaced to add trip_id, and the
--     restore tool's KNOWN_FKS gains the same link.
--
-- Deleting a trip leaves its expenses alone (on delete set null) unless the
-- person chose to delete them too, which the app does as one transaction
-- through apply_money(), with the trip's own delete as a step. So apply_money
-- may now insert into and delete from trips; otherwise it is exactly 91's.
-- Undoing either kind of delete is one transaction for the same reason.

create table public.trips (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  name text not null,
  start_date date not null,
  end_date date,
  budget numeric(12,2),
  created_at timestamptz not null default now(),
  constraint trips_name_length check (length(name) <= 100),
  constraint trips_name_present check (length(btrim(name)) > 0),
  constraint trips_dates_in_order check (end_date is null or end_date >= start_date),
  -- Blank means no budget. Zero would store a number that does nothing, the
  -- same reason a $0 credit limit is refused.
  constraint trips_budget_positive check (budget is null or budget > 0)
);
-- Two trips called "New York 2026" would be two identical lines in the picker.
create unique index trips_user_name_unique on public.trips (user_id, lower(btrim(name)));

alter table public.trips enable row level security;
create policy "own trips" on public.trips
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
revoke all on public.trips from anon;
grant select, insert, update, delete on public.trips to authenticated;
grant select, insert, update, delete on public.trips to service_role;

create trigger record_history after update or delete on public.trips
  for each row execute function public.record_history_write();
create trigger row_cap after insert on public.trips
  referencing new table as added for each statement execute function public.enforce_row_cap('200');

alter table public.expenses
  add column trip_id uuid references public.trips(id) on delete set null,
  add column original_amount numeric(12,2),
  add column original_currency text,
  add constraint expenses_original_currency_length check (length(original_currency) <= 3),
  add constraint expenses_original_currency_code check (original_currency is null or original_currency ~ '^[A-Z]{3}$'),
  add constraint expenses_original_both_or_neither check ((original_amount is null) = (original_currency is null)),
  add constraint expenses_original_same_sign check (original_amount is null or sign(original_amount) = sign(amount));
create index expenses_trip_id_idx on public.expenses (trip_id) where trip_id is not null;

drop trigger same_owner on public.expenses;
create trigger same_owner before insert or update of account_id, refund_of, trip_id on public.expenses
  for each row execute function public.check_same_owner('account_id:accounts', 'refund_of:expenses', 'trip_id:trips');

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
      if tbl is null or tbl not in ('expenses', 'subscriptions', 'income', 'assets', 'liabilities') then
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
