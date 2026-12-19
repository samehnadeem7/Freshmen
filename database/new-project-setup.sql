-- VNIT Freshmen Guide: complete setup for a NEW Supabase project. Run once in the SQL editor.
-- Built from the files in database/ in this order. The gallery starts empty.

-- ════════ database/restaurant-feedback.sql ════════
-- Remote setup source. Applied through Supabase MCP as restaurant_feedback.
create table public.guide_restaurants (
    id text primary key,
    name text not null
);
alter table public.guide_restaurants enable row level security;
create policy "Restaurant directory is public" on public.guide_restaurants
    for select to anon, authenticated using (true);
grant select on public.guide_restaurants to anon, authenticated;
grant all on public.guide_restaurants to service_role;

create table public.restaurant_reviews (
    id uuid primary key,
    restaurant_id text not null references public.guide_restaurants(id),
    guest_hash text not null check (guest_hash ~ '^[a-f0-9]{64}$'),
    author_name text not null default 'Guest' check (char_length(author_name) between 1 and 60),
    rating smallint not null check (rating between 1 and 5),
    body text not null default '' check (char_length(body) <= 2000),
    photo_paths text[] not null default '{}' check (cardinality(photo_paths) <= 3),
    created_at timestamptz not null default now(),
    unique (restaurant_id, guest_hash)
);
create index restaurant_reviews_recent_idx on public.restaurant_reviews (restaurant_id, created_at desc, id desc);
alter table public.restaurant_reviews enable row level security;
create policy "Published restaurant reviews are public" on public.restaurant_reviews
    for select to anon, authenticated using (true);
revoke all on public.restaurant_reviews from anon, authenticated;
grant select (id, restaurant_id, author_name, rating, body, photo_paths, created_at)
    on public.restaurant_reviews to anon, authenticated;
grant all on public.restaurant_reviews to service_role;

create view public.restaurant_rating_summary with (security_invoker = true) as
select r.id as restaurant_id, count(v.id)::integer as review_count,
       round(avg(v.rating), 1) as average_rating
from public.guide_restaurants r
left join public.restaurant_reviews v on v.restaurant_id = r.id
group by r.id;
grant select on public.restaurant_rating_summary to anon, authenticated, service_role;

create schema if not exists guide_private;
revoke all on schema guide_private from public, anon, authenticated;
grant usage on schema guide_private to service_role;
create table guide_private.feedback_limits (
    key text primary key,
    window_start timestamptz not null,
    attempts integer not null
);
alter table guide_private.feedback_limits enable row level security;
grant all on guide_private.feedback_limits to service_role;
create index feedback_limits_window_idx on guide_private.feedback_limits (window_start);

-- Only the server function can reserve upload/submission attempts. Atomic under concurrency.
create function public.reserve_feedback_attempt(p_guest text, p_ip text)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
    guest_attempts integer;
    ip_attempts integer;
    hour_start timestamptz := date_trunc('hour', now());
begin
    delete from guide_private.feedback_limits where window_start < hour_start - interval '1 day';
    insert into guide_private.feedback_limits as limits (key, window_start, attempts)
    values ('guest:' || p_guest, hour_start, 1)
    on conflict (key) do update set
        attempts = case when limits.window_start = hour_start then limits.attempts + 1 else 1 end,
        window_start = hour_start
    returning attempts into guest_attempts;
    insert into guide_private.feedback_limits as limits (key, window_start, attempts)
    values ('ip:' || p_ip, hour_start, 1)
    on conflict (key) do update set
        attempts = case when limits.window_start = hour_start then limits.attempts + 1 else 1 end,
        window_start = hour_start
    returning attempts into ip_attempts;
    return guest_attempts <= 10 and ip_attempts <= 60;
end;
$$;
revoke all on function public.reserve_feedback_attempt(text, text) from public, anon, authenticated;
grant execute on function public.reserve_feedback_attempt(text, text) to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('restaurant-review-photos', 'restaurant-review-photos', true, 768000, array['image/jpeg']);
-- No client upload/update/delete policy: all writes go through the validated server function.

insert into public.guide_restaurants (id, name) values
('behrouz-biryani', 'Behrouz Biryani'),
('red-bucket-biryani', 'Red Bucket Biryani'),
('al-bashir-hotel', 'Al Bashir Hotel'),
('hkgn-gulab-baba-biryani', 'HKGN Gulab Baba Biryani'),
('hotel-wakil-biryani-center', 'Hotel Wakil Biryani Center'),
('mullaji-zillah-biryani-centre', 'Mullaji Zillah Biryani Centre'),
('sartaj-hotel', 'Sartaj Hotel'),
('hotel-al-zam-zam', 'Hotel Al Zam Zam'),
('mughal-darbar', 'Mughal Darbar'),
('al-lazeez-shawarma', 'Al Lazeez Shawarma'),
('shawarma-g', 'Shawarma G'),
('two-brothers-shawarma', 'Two Brothers Shawarma'),
('kings-shawarma-cuisine', 'Kings Shawarma & Cuisine'),
('dastarkhwan', 'Dastarkhwan'),
('al-rahman', 'Al Rahman'),
('zauq-restaurant', 'Zauq Restaurant'),
('arabian-taj', 'Arabian Taj'),
('babbu-hotel', 'Babbu Hotel'),
('kareem-s', 'Kareem''s'),
('tkg-the-kebab-guy', 'TKG - The Kebab Guy'),
('cluckers-fried-chicken', 'Cluckers Fried Chicken'),
('subway', 'Subway'),
('uttar-dakshin-by-naivedhyam', 'Uttar Dakshin by Naivedhyam'),
('clap-all-day-diner', 'Clap - All Day Diner'),
('the-b-b-food-truck', 'The B&B Food Truck'),
('checkers', 'Checkers'),
('kathmandu-jhol-momo-asian-street', 'Kathmandu Jhol Momo & Asian Street');

-- ════════ database/restaurant-requests.sql ════════
-- Additive schema for private restaurant suggestions and a reliable email outbox.
create table public.restaurant_requests (
    id uuid primary key,
    guest_hash text not null check (guest_hash ~ '^[a-f0-9]{64}$'),
    restaurant_name text not null check (char_length(btrim(restaurant_name)) between 2 and 120),
    listing_url text not null default '' check (char_length(listing_url) <= 1000),
    location text not null check (char_length(btrim(location)) between 2 and 500),
    restaurant_type text not null check (char_length(btrim(restaurant_type)) between 2 and 80),
    created_at timestamptz not null default now(),
    notification_status text not null default 'pending' check (notification_status in ('pending', 'sending', 'sent')),
    mail_lease uuid,
    mail_lease_until timestamptz,
    notification_sent_at timestamptz
);
alter table public.restaurant_requests enable row level security;
revoke all on public.restaurant_requests from public, anon, authenticated;
grant all on public.restaurant_requests to service_role;

-- Site admins can read suggestions from the admin portal; guests remain unable to read them.
grant select on public.restaurant_requests to authenticated;
drop policy if exists "Site admins view restaurant suggestions" on public.restaurant_requests;
create policy "Site admins view restaurant suggestions"
    on public.restaurant_requests for select to authenticated
    using (
        (select auth.jwt() -> 'app_metadata' ->> 'site_admin') = 'true'
        and coalesce((select auth.jwt() -> 'app_metadata' ->> 'must_change_password'), 'false') = 'false'
    );

create index restaurant_requests_outbox_idx on public.restaurant_requests (created_at)
    where notification_status <> 'sent';

create function public.claim_restaurant_request_mail()
returns setof public.restaurant_requests
language sql security invoker set search_path = '' as $$
    update public.restaurant_requests r
    set notification_status = 'sending', mail_lease = gen_random_uuid(),
        mail_lease_until = now() + interval '10 minutes'
    where r.id in (
        select id from public.restaurant_requests
        where notification_status = 'pending'
           or (notification_status = 'sending' and mail_lease_until < now())
        order by created_at limit 10 for update skip locked
    )
    returning r.*;
$$;
revoke all on function public.claim_restaurant_request_mail() from public, anon, authenticated;
grant execute on function public.claim_restaurant_request_mail() to service_role;

-- ════════ database/gallery-admin.sql ════════
-- VNIT gallery storage and admin policies. Apply once to the connected Supabase project.
-- The password itself is handled by Supabase Auth; this schema stores no password.

create table public.gallery_occasions (
    id uuid primary key default gen_random_uuid(),
    title text not null check (char_length(btrim(title)) between 1 and 100),
    event_date text not null check (event_date ~ '^\d{4}-\d{2}(-\d{2})?$'),
    tag text not null default 'Campus Life' check (char_length(btrim(tag)) between 1 and 40),
    created_at timestamptz not null default now(),
    unique (title, event_date)
);

create table public.gallery_photos (
    id uuid primary key default gen_random_uuid(),
    occasion_id uuid not null references public.gallery_occasions(id) on delete cascade,
    storage_path text,
    source_url text,
    alt_text text not null default '',
    label text not null default '',
    caption text not null default '',
    sort_order integer not null default 0,
    created_at timestamptz not null default now(),
    check ((storage_path is not null)::integer + (source_url is not null)::integer = 1),
    check (storage_path is null or storage_path !~ '(^/|\.\.)')
);

create unique index gallery_photos_occasion_source_unique
    on public.gallery_photos (occasion_id, source_url) where source_url is not null;
create index gallery_photos_occasion_order_idx
    on public.gallery_photos (occasion_id, sort_order, created_at);

alter table public.gallery_occasions enable row level security;
alter table public.gallery_photos enable row level security;

grant select on public.gallery_occasions, public.gallery_photos to anon, authenticated;
grant insert, update, delete on public.gallery_occasions, public.gallery_photos to authenticated;

create policy "Anyone can view gallery occasions"
    on public.gallery_occasions for select to anon, authenticated using (true);
create policy "Gallery admin manages occasions"
    on public.gallery_occasions for all to authenticated
    using ((select auth.jwt() -> 'app_metadata' ->> 'gallery_admin') = 'true')
    with check ((select auth.jwt() -> 'app_metadata' ->> 'gallery_admin') = 'true');

create policy "Anyone can view gallery photos"
    on public.gallery_photos for select to anon, authenticated using (true);
create policy "Gallery admin manages photos"
    on public.gallery_photos for all to authenticated
    using ((select auth.jwt() -> 'app_metadata' ->> 'gallery_admin') = 'true')
    with check ((select auth.jwt() -> 'app_metadata' ->> 'gallery_admin') = 'true');

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('campus-gallery', 'campus-gallery', true, 10485760, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set
    public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

create policy "Gallery admin can upload photos"
    on storage.objects for insert to authenticated
    with check (
        bucket_id = 'campus-gallery'
        and (select auth.jwt() -> 'app_metadata' ->> 'gallery_admin') = 'true'
    );
create policy "Gallery admin can delete photos"
    on storage.objects for delete to authenticated
    using (
        bucket_id = 'campus-gallery'
        and (select auth.jwt() -> 'app_metadata' ->> 'gallery_admin') = 'true'
    );

-- ════════ database/site-admin.sql ════════
-- Expand gallery administration to the whole guide. Passwords stay in Supabase Auth.
drop policy if exists "Gallery admin manages occasions" on public.gallery_occasions;
drop policy if exists "Gallery admin manages photos" on public.gallery_photos;
drop policy if exists "Gallery admin can upload photos" on storage.objects;
drop policy if exists "Gallery admin can delete photos" on storage.objects;

create policy "Site admins manage gallery occasions"
    on public.gallery_occasions for all to authenticated
    using (
        (select auth.jwt() -> 'app_metadata' ->> 'site_admin') = 'true'
        and coalesce((select auth.jwt() -> 'app_metadata' ->> 'must_change_password'), 'false') = 'false'
    )
    with check (
        (select auth.jwt() -> 'app_metadata' ->> 'site_admin') = 'true'
        and coalesce((select auth.jwt() -> 'app_metadata' ->> 'must_change_password'), 'false') = 'false'
    );

create policy "Site admins manage gallery photos"
    on public.gallery_photos for all to authenticated
    using (
        (select auth.jwt() -> 'app_metadata' ->> 'site_admin') = 'true'
        and coalesce((select auth.jwt() -> 'app_metadata' ->> 'must_change_password'), 'false') = 'false'
    )
    with check (
        (select auth.jwt() -> 'app_metadata' ->> 'site_admin') = 'true'
        and coalesce((select auth.jwt() -> 'app_metadata' ->> 'must_change_password'), 'false') = 'false'
    );

create policy "Site admins upload gallery photos"
    on storage.objects for insert to authenticated
    with check (
        bucket_id = 'campus-gallery'
        and (select auth.jwt() -> 'app_metadata' ->> 'site_admin') = 'true'
        and coalesce((select auth.jwt() -> 'app_metadata' ->> 'must_change_password'), 'false') = 'false'
    );

create policy "Site admins delete gallery photos"
    on storage.objects for delete to authenticated
    using (
        bucket_id = 'campus-gallery'
        and (select auth.jwt() -> 'app_metadata' ->> 'site_admin') = 'true'
        and coalesce((select auth.jwt() -> 'app_metadata' ->> 'must_change_password'), 'false') = 'false'
    );

-- ════════ database/community-sharing.sql ════════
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

-- Storage only deletes files the caller can also look up: let site admins look up gallery files.
drop policy if exists "Site admins read gallery photos" on storage.objects;
create policy "Site admins read gallery photos"
    on storage.objects for select to authenticated
    using (
        bucket_id = 'campus-gallery'
        and (select auth.jwt() -> 'app_metadata' ->> 'site_admin') = 'true'
        and coalesce((select auth.jwt() -> 'app_metadata' ->> 'must_change_password'), 'false') = 'false'
    );
