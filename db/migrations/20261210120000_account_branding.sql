-- An account's own name, logo and color, shown on its own envelopes: the
-- signing pages, the emails about them and the seal on the signed PDF.
-- Anything left null falls back to the install's own branding. The logo
-- itself is in file storage, under account-branding/<user_id>/<version>.

create table if not exists public.account_branding (
  user_id text primary key references public."user"(id) on delete cascade,
  display_name text,
  logo_key text,
  logo_content_type text,
  logo_version text,
  brand_color text,
  updated_at bigint not null
);
