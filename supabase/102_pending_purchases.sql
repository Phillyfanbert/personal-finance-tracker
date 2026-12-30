-- Purchases the bank has not finished with, to show by name (2026-12-29).
--
-- Until now only their number was kept. They are held beside the account and
-- never in bank_transactions, because nothing about one is settled: the amount
-- can change (a tip, a petrol hold), it comes back under a new id once it is
-- final, and some never go through at all. So they are only ever shown. Nothing
-- adds them up, and apply_money() has no way to write one down.

alter table public.bank_accounts
  add column pending jsonb not null default '[]',
  add constraint bank_accounts_pending_size check (
    case when jsonb_typeof(pending) <> 'array' then false
         else jsonb_array_length(pending) <= 100 and length(pending::text) <= 100000 end);

-- As in 100, with the pending list added.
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

  insert into bank_accounts as b (connection_id, bank_ref, name, mask, side, subtype, currency, bank_balance, balance_at, holdings, holdings_at, unread, pending)
  select distinct on (a.bank_ref) p_connection, a.bank_ref, left(a.name, 200), left(a.mask, 20), a.side,
         left(a.subtype, 60), left(a.currency, 10), round(a.balance, 2), now(),
         a.holdings, case when a.holdings is not null then now() end, a.unread, coalesce(a.pending, '[]')
    from jsonb_to_recordset(p_accounts)
      as a(bank_ref text, name text, mask text, side text, subtype text, currency text, balance numeric, holdings jsonb, unread text, pending jsonb)
   order by a.bank_ref
  on conflict (connection_id, bank_ref) do update
    set name = excluded.name, mask = excluded.mask, subtype = excluded.subtype, currency = excluded.currency,
        bank_balance = excluded.bank_balance, balance_at = excluded.balance_at,
        holdings = coalesce(excluded.holdings, b.holdings), holdings_at = coalesce(excluded.holdings_at, b.holdings_at), unread = excluded.unread,
        balance_dropped_at = case when excluded.bank_balance < b.bank_balance then now() else b.balance_dropped_at end;

  -- The list is replaced whole, because it says what is pending now. One that
  -- could not be read this time is kept, less whatever has since gone through or
  -- been dropped, so a purchase never shows as pending and finished at once.
  update bank_accounts b
     set pending = case when b.left_out then '[]' else coalesce(
       (select a.pending from jsonb_to_recordset(p_accounts) as a(bank_ref text, pending jsonb) where a.bank_ref = b.bank_ref limit 1),
       (select jsonb_agg(p) from jsonb_array_elements(b.pending) p where not p_removed ? (p ->> 'ref')), '[]') end
   where b.connection_id = p_connection and (b.pending <> '[]' or not b.left_out);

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
     set sync_cursor = nullif(p_to, ''), pending_count = greatest(coalesce(p_pending, pending_count), 0),
         last_synced_at = now(), status = 'active'
   where id = p_connection;

  select count(*) into waiting from bank_transactions t join bank_accounts b on b.id = t.bank_account_id
   where b.connection_id = p_connection and t.status = 'new';
  return waiting;
end;
$$;
revoke all on function public.bank_sync_store(uuid, text, text, integer, jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.bank_sync_store(uuid, text, text, integer, jsonb, jsonb, jsonb) to authenticated, service_role;
