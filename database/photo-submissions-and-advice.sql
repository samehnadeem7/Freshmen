-- Community photo submissions (reviewed by admins) and database-backed Personal Advice.
-- Additive: creates new tables, a private bucket and one function. Existing data is untouched.
-- Safe to run more than once.

-- ── Photo submissions ─────────────────────────────────────────────
-- Anyone can submit through the gallery-submit Edge Function. Nothing here is public:
-- photos wait in a private bucket until an admin approves them into campus-gallery.
create table if not exists public.gallery_submissions (
    id uuid primary key,
    guest_hash text not null check (guest_hash ~ '^[a-f0-9]{64}$'),
    occasion_id uuid references public.gallery_occasions(id) on delete set null,
    suggested_event text not null default '' check (char_length(suggested_event) <= 100),
    submitter_name text not null default '' check (char_length(submitter_name) <= 60),
    caption text not null default '' check (char_length(caption) <= 200),
    photo_paths text[] not null default '{}' check (cardinality(photo_paths) <= 5),
    status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
    reviewed_by text,
    reviewed_at timestamptz,
    created_at timestamptz not null default now()
);
create index if not exists gallery_submissions_pending_idx
    on public.gallery_submissions (created_at desc) where status = 'pending';
create index if not exists gallery_submissions_guest_idx
    on public.gallery_submissions (guest_hash) where status = 'pending';

alter table public.gallery_submissions enable row level security;
revoke all on public.gallery_submissions from public, anon, authenticated;
grant all on public.gallery_submissions to service_role;
-- Admins read the queue through the site-admin function (which also signs the private
-- photo links), so no browser policy is needed here.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('gallery-submissions', 'gallery-submissions', false, 768000, array['image/jpeg'])
on conflict (id) do update set
    public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;
-- No storage policies for this bucket: only the server functions read or write it.

-- Hourly limits for photo submissions, kept apart from review limits.
-- Reuses the private counter table created for restaurant feedback.
create or replace function public.reserve_photo_submission(p_guest text, p_ip text)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
    guest_attempts integer;
    ip_attempts integer;
    hour_start timestamptz := date_trunc('hour', now());
begin
    insert into guide_private.feedback_limits as limits (key, window_start, attempts)
    values ('photo-guest:' || p_guest, hour_start, 1)
    on conflict (key) do update set
        attempts = case when limits.window_start = hour_start then limits.attempts + 1 else 1 end,
        window_start = hour_start
    returning attempts into guest_attempts;
    insert into guide_private.feedback_limits as limits (key, window_start, attempts)
    values ('photo-ip:' || p_ip, hour_start, 1)
    on conflict (key) do update set
        attempts = case when limits.window_start = hour_start then limits.attempts + 1 else 1 end,
        window_start = hour_start
    returning attempts into ip_attempts;
    return guest_attempts <= 6 and ip_attempts <= 40;
end;
$$;
revoke all on function public.reserve_photo_submission(text, text) from public, anon, authenticated;
grant execute on function public.reserve_photo_submission(text, text) to service_role;

-- ── Personal Advice ───────────────────────────────────────────────
-- Public can read; only site admins (with a changed password) can add or remove entries.
create table if not exists public.personal_advice (
    id uuid primary key default gen_random_uuid(),
    title text not null check (char_length(btrim(title)) between 1 and 120),
    category text not null default 'Advice' check (char_length(btrim(category)) between 1 and 40),
    quote text not null default '' check (char_length(quote) <= 1000),
    details text not null default '' check (char_length(details) <= 4000),
    url text not null default '' check (url = '' or url ~ '^https://'),
    created_at timestamptz not null default now()
);
create index if not exists personal_advice_recent_idx on public.personal_advice (created_at desc);

alter table public.personal_advice enable row level security;
grant select on public.personal_advice to anon, authenticated;
grant insert, update, delete on public.personal_advice to authenticated;
grant all on public.personal_advice to service_role;

drop policy if exists "Anyone can read personal advice" on public.personal_advice;
create policy "Anyone can read personal advice"
    on public.personal_advice for select to anon, authenticated using (true);

drop policy if exists "Site admins manage personal advice" on public.personal_advice;
create policy "Site admins manage personal advice"
    on public.personal_advice for all to authenticated
    using (
        (select auth.jwt() -> 'app_metadata' ->> 'site_admin') = 'true'
        and coalesce((select auth.jwt() -> 'app_metadata' ->> 'must_change_password'), 'false') = 'false'
    )
    with check (
        (select auth.jwt() -> 'app_metadata' ->> 'site_admin') = 'true'
        and coalesce((select auth.jwt() -> 'app_metadata' ->> 'must_change_password'), 'false') = 'false'
    );
