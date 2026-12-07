-- API keys for every account, not only administrators. A key made by an
-- administrator still stops working when that account stops being one; a
-- key any other account made acts as that account whatever its role.
--
-- Every key that exists before this migration was made by an administrator,
-- so they are all marked as such. The column defaults to false; an older app
-- version that inserts without it still only lets administrators make keys,
-- and still checks the role on every request itself.

alter table public.api_keys
  add column if not exists created_as_admin boolean not null default false;

update public.api_keys set created_as_admin = true where not created_as_admin;
