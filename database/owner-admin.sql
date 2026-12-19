-- Make the guide owner a site admin as soon as that account exists (and now, if it already does).
-- Applied to project oaunntiahjrmgafejdgb after new-project-setup.sql.
create or replace function guide_private.grant_owner_admin()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if lower(new.email) = 'samehnadeem7@gmail.com' then
    new.raw_app_meta_data := coalesce(new.raw_app_meta_data, '{}'::jsonb) || '{"site_admin": true}'::jsonb;
  end if;
  return new;
end;
$$;
revoke all on function guide_private.grant_owner_admin() from public, anon, authenticated;
drop trigger if exists grant_owner_admin on auth.users;
create trigger grant_owner_admin before insert or update of email on auth.users
  for each row execute function guide_private.grant_owner_admin();
update auth.users set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"site_admin": true}'::jsonb
  where lower(email) = 'samehnadeem7@gmail.com';
