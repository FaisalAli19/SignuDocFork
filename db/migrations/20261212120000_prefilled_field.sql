-- A prefilled field: its value is given by the sender (on the prepare page,
-- or when sending a template through the API) and printed on the document.
-- It is placed on a signer's page like any field, but it is never that
-- signer's task: they see the value and cannot change it.
--   prefill_key: names the value, so an API caller can fill it in
--                ("book_title"); lowercase letters, digits and _.

alter table public.fields
  drop constraint if exists fields_type_check;

alter table public.fields
  add constraint fields_type_check check (
    type in (
      'signature',
      'initials',
      'date',
      'name',
      'text',
      'checkbox',
      'number',
      'dropdown',
      'radio',
      'prefilled'
    )
  );

alter table public.fields
  add column if not exists prefill_key text;

alter table public.fields
  drop constraint if exists fields_prefill_key_check;

alter table public.fields
  add constraint fields_prefill_key_check check (
    (type = 'prefilled') = (prefill_key is not null)
    and (prefill_key is null or prefill_key ~ '^[a-z0-9_]{1,40}$')
  );
