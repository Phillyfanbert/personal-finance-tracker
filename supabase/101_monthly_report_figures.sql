-- 101: the monthly report keeps the figures it was written from.
--
-- figures: what the report was made of (total, the month before, categories,
-- bills a month). The job rewrites a month only when these have changed, since a
-- bank sends a month's last purchases days after it ends, and the app can say so
-- when the wording is behind the figures beside it. Null on older reports.
--
-- The job also reports how its last run went, like the others.

alter table public.spending_insights add column figures jsonb;

alter table public.agent_run_status drop constraint agent_run_status_agent_check;
alter table public.agent_run_status add constraint agent_run_status_agent_check
  check (agent in ('deal-agent', 'price-agent', 'price-agent-fast', 'daily-recap', 'server-sync', 'backup', 'reconcile', 'monthly-report'));
