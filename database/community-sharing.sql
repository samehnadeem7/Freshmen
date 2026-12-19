-- Community sharing: anyone can post gallery events (several photos, each with its own
-- description) and share advice, lectures or links. Everything waits for an admin.
-- Additive only: new tables, new columns with defaults, a private bucket, one function.
-- Existing rows and files are untouched. Safe to run more than once.

-- ── Gallery: event description, per-photo credit ─────────────────
alter table public.gallery_occasions add column if not exists description text not null default ''
    check (char_length(description) <= 500);
alter table public.gallery_photos add column if not exists credit text not null default ''
    check (char_length(credit) <= 80);
-- Descriptions use the existing gallery_photos.caption column (shown under each photo).

-- ── Pending gallery posts ────────────────────────────────────────
create table if not exists public.gallery_submissions (
    id uuid primary key,
    guest_hash text not null check (guest_hash ~ '^[a-f0-9]{64}$'),
    event_title text not null check (char_length(btrim(event_title)) between 2 and 100),
    event_date text not null check (event_date ~ '^\d{4}-\d{2}$'),
    event_description text not null default '' check (char_length(event_description) <= 500),
    submitter_name text not null default '' check (char_length(submitter_name) <= 60),
    photo_paths text[] not null default '{}' check (cardinality(photo_paths) <= 8),
    descriptions text[] not null default '{}' check (cardinality(descriptions) <= 8),
    status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
    occasion_id uuid references public.gallery_occasions(id) on delete set null,
    reviewed_by text,
    reviewed_at timestamptz,
    created_at timestamptz not null default now()
);
create index if not exists gallery_submissions_pending_idx
    on public.gallery_submissions (created_at) where status = 'pending';
create index if not exists gallery_submissions_guest_idx
    on public.gallery_submissions (guest_hash) where status = 'pending';
alter table public.gallery_submissions enable row level security;
revoke all on public.gallery_submissions from public, anon, authenticated;
grant all on public.gallery_submissions to service_role;
-- Read and reviewed only through the site-admin function, which signs private photo links.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('gallery-submissions', 'gallery-submissions', false, 640000, array['image/jpeg'])
on conflict (id) do update set
    public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;
-- No storage policies for this bucket: only server functions touch it.

-- ── Personal Advice: published entries are public; shared ones wait ─
create table if not exists public.personal_advice (
    id uuid primary key default gen_random_uuid(),
    title text not null check (char_length(btrim(title)) between 2 and 120),
    category text not null default 'Advice'
        check (category in ('Advice', 'Lecture', 'Article', 'Book', 'Quote', 'Other')),
    quote text not null default '' check (char_length(quote) <= 1000),
    details text not null default '' check (char_length(details) <= 2000),
    url text not null default '' check (url = '' or (url ~ '^https://' and char_length(url) <= 500)),
    shared_by text not null default '' check (char_length(shared_by) <= 60),
    status text not null default 'published' check (status in ('pending', 'published')),
    guest_hash text check (guest_hash is null or guest_hash ~ '^[a-f0-9]{64}$'),
    created_at timestamptz not null default now()
);
create index if not exists personal_advice_published_idx
    on public.personal_advice (created_at desc) where status = 'published';
create index if not exists personal_advice_pending_idx
    on public.personal_advice (guest_hash) where status = 'pending';

alter table public.personal_advice enable row level security;
revoke all on public.personal_advice from public, anon, authenticated;
-- Visitors never see who sent an entry (guest_hash).
grant select (id, title, category, quote, details, url, shared_by, status, created_at)
    on public.personal_advice to anon, authenticated;
grant insert (title, category, quote, details, url, shared_by, status),
      update (title, category, quote, details, url, shared_by, status),
      delete on public.personal_advice to authenticated;
grant all on public.personal_advice to service_role;

drop policy if exists "Anyone can read published advice" on public.personal_advice;
create policy "Anyone can read published advice"
    on public.personal_advice for select to anon, authenticated using (status = 'published');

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

-- ── Hourly limits for sharing (kept apart from review limits) ────
create or replace function public.reserve_community_submission(p_guest text, p_ip text)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
    guest_attempts integer;
    ip_attempts integer;
    hour_start timestamptz := date_trunc('hour', now());
begin
    insert into guide_private.feedback_limits as limits (key, window_start, attempts)
    values ('share-guest:' || p_guest, hour_start, 1)
    on conflict (key) do update set
        attempts = case when limits.window_start = hour_start then limits.attempts + 1 else 1 end,
        window_start = hour_start
    returning attempts into guest_attempts;
    insert into guide_private.feedback_limits as limits (key, window_start, attempts)
    values ('share-ip:' || p_ip, hour_start, 1)
    on conflict (key) do update set
        attempts = case when limits.window_start = hour_start then limits.attempts + 1 else 1 end,
        window_start = hour_start
    returning attempts into ip_attempts;
    return guest_attempts <= 8 and ip_attempts <= 50;
end;
$$;
revoke all on function public.reserve_community_submission(text, text) from public, anon, authenticated;
grant execute on function public.reserve_community_submission(text, text) to service_role;
