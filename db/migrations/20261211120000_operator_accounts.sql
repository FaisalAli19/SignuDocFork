-- The accounts the operator made (/api/operator/accounts). The operator may
-- give new credentials only to these: never to an account someone made by
-- signing up, or an administrator made, under the same email address.

create table if not exists public.operator_accounts (
  user_id text primary key references public."user"(id) on delete cascade,
  created_at bigint not null
);
