-- Webhook endpoints an account owns. An owned endpoint gets events only for
-- that account's envelopes, and only that account manages it. A null owner
-- is an install-wide endpoint, made by an administrator, as before: it gets
-- every envelope's events.
--
-- An older app version ignores the column: it lists, changes and sends to
-- owned endpoints as if they were install-wide. Run the matching app
-- version with this migration.

alter table public.webhook_endpoints
  add column if not exists owner_user_id text
    references public."user"(id) on delete cascade;

create index if not exists webhook_endpoints_owner_user_id_idx
  on public.webhook_endpoints (owner_user_id);
