// Server key: the new secret key when the project provides one, else the legacy service-role key.
function serverKey(): string {
  try {
    const keys = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}');
    if (typeof keys.default === 'string' && keys.default) return keys.default;
  } catch { /* fall back below */ }
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
}
// New secret keys (sb_...) go only in the apikey header; legacy JWT keys also go in Authorization.
const authHeaders = (key: string): Record<string, string> =>
  key.startsWith('sb_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
// Guest endpoint for community sharing. Two kinds of post, both held for admin approval:
//   kind 'photos': a gallery event (name, month) with up to 8 photos, each with a description.
//                  Photos go to the PRIVATE 'gallery-submissions' bucket until approved.
//   kind 'advice': a lecture, article, book, quote or advice, saved as status 'pending'.
// The gateway verifies the public anon JWT; writes use the server-only service role key.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BUCKET = 'gallery-submissions';
const MAX_PHOTOS = 8;
const MAX_PHOTO_BYTES = 640_000;
const MAX_PENDING_PER_GUEST = 10;
const CATEGORIES = ['Advice', 'Lecture', 'Article', 'Book', 'Quote', 'Other'];

async function hash(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
// Trims, removes control characters (keeps line breaks), and returns null if too long or not text.
function text(value: unknown, max: number, multiline = false): string | null {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]+/g : /[\u0000-\u001f\u007f]+/g, ' ').trim();
  return cleaned.length > max ? null : cleaned;
}
function httpsUrl(value: string) {
  if (!value) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && value.length <= 500 ? url.href : null;
  } catch { return null; }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'POST') return reply(405, { error: 'Use POST to share.' });
  const base = Deno.env.get('SUPABASE_URL')!;
  const key = serverKey();
  const headers = { ...authHeaders(key), 'Content-Type': 'application/json' };
  const api = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(base + path, { ...init, headers: { ...headers, ...init.headers } });
    const body = await response.text();
    const data = body ? JSON.parse(body) : null;
    if (!response.ok) throw Object.assign(new Error('Database request failed'), { code: data?.code });
    return data;
  };
  const uploaded: string[] = [];
  let saved = false;
  try {
    // Cap the bytes actually read (8 photos of ~850 KB base64, plus text) before parsing.
    if (!req.body) return reply(400, { error: 'Nothing was sent.' });
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 7_200_000) {
        await reader.cancel();
        return reply(413, { error: 'Those photos are too large together. Send fewer at a time.' });
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    let input;
    try { input = JSON.parse(new TextDecoder().decode(bytes)); }
    catch { return reply(400, { error: 'Invalid format.' }); }
    if (!input || typeof input !== 'object' || !['photos', 'advice'].includes(input.kind)) {
      return reply(400, { error: 'Invalid request.' });
    }
    // Honeypot: real visitors never see or fill this field.
    if (typeof input.website === 'string' && input.website.trim()) return reply(201, { id: input.request_id || null });
    if (!uuid.test(input.guest_token ?? '') || !uuid.test(input.request_id ?? '')) {
      return reply(400, { error: 'Please reload the page and try again.' });
    }
    const name = text(input.name, 60);
    if (name === null) return reply(400, { error: 'Keep your name under 60 characters.' });
    if (input.consent !== true) return reply(400, { error: 'Please tick the confirmation box.' });

    const guestHash = await hash(`guest:${input.guest_token}`);
    const ip = req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown';
    const ipHash = await hash(`${key}:${ip}`);
    const table = input.kind === 'photos' ? 'gallery_submissions' : 'personal_advice';

    // A retry after a lost response returns the earlier success instead of making a duplicate.
    const earlier = await api(`/rest/v1/${table}?id=eq.${input.request_id}&select=id,guest_hash`);
    if (earlier.length) {
      return earlier[0].guest_hash === guestHash ? reply(200, { id: earlier[0].id }) : reply(409, { error: 'Please try again.' });
    }

    if (input.kind === 'advice') {
      const title = text(input.title, 120);
      const quote = text(input.quote, 1000, true);
      const details = text(input.details, 2000, true);
      const url = httpsUrl(String(input.url ?? '').trim());
      const category = CATEGORIES.includes(input.category) ? input.category : null;
      if (title === null || title.length < 2) return reply(400, { error: 'Give it a title (up to 120 characters).' });
      if (!category) return reply(400, { error: 'Choose what kind of post this is.' });
      if (quote === null || details === null) return reply(400, { error: 'That text is too long.' });
      if (url === null) return reply(400, { error: 'Links must start with https:// and be under 500 characters.' });
      if (!quote && !details && !url) return reply(400, { error: 'Add a link, a quote or a few words about it.' });
      if (!await api('/rest/v1/rpc/reserve_community_submission', { method: 'POST', body: JSON.stringify({ p_guest: guestHash, p_ip: ipHash }) })) {
        return reply(429, { error: 'Too many posts for now. Please try again in an hour.' });
      }
      const waiting = await api(`/rest/v1/personal_advice?guest_hash=eq.${guestHash}&status=eq.pending&select=id`);
      if (waiting.length >= MAX_PENDING_PER_GUEST) return reply(429, { error: 'You have several posts waiting for review. Please wait until they are checked.' });
      await api('/rest/v1/personal_advice', {
        method: 'POST', body: JSON.stringify({
          id: input.request_id, title, category, quote, details, url, shared_by: name, status: 'pending', guest_hash: guestHash,
        }),
      });
      return reply(201, { id: input.request_id });
    }

    // kind === 'photos'
    const title = text(input.event_title, 100);
    const eventDescription = text(input.event_description, 500, true);
    const eventDate = typeof input.event_date === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(input.event_date) ? input.event_date : null;
    if (title === null || title.length < 2) return reply(400, { error: 'Type the name of the event.' });
    if (!eventDate) return reply(400, { error: 'Choose the month of the event.' });
    if (eventDescription === null) return reply(400, { error: 'Keep the event description under 500 characters.' });
    if (!Array.isArray(input.photos) || input.photos.length < 1 || input.photos.length > MAX_PHOTOS ||
        !Array.isArray(input.descriptions) || input.descriptions.length !== input.photos.length) {
      return reply(400, { error: `Add 1 to ${MAX_PHOTOS} photos.` });
    }
    const descriptions: string[] = [];
    for (const value of input.descriptions) {
      const description = text(value, 300, true);
      if (description === null) return reply(400, { error: 'Keep each photo description under 300 characters.' });
      descriptions.push(description);
    }
    if (!await api('/rest/v1/rpc/reserve_community_submission', { method: 'POST', body: JSON.stringify({ p_guest: guestHash, p_ip: ipHash }) })) {
      return reply(429, { error: 'Too many uploads for now. Please try again in an hour.' });
    }
    const waiting = await api(`/rest/v1/gallery_submissions?guest_hash=eq.${guestHash}&status=eq.pending&select=id`);
    if (waiting.length >= MAX_PENDING_PER_GUEST) return reply(429, { error: 'You have several posts waiting for review. Please wait until they are checked.' });

    const pictures: Uint8Array[] = [];
    for (const photo of input.photos) {
      if (typeof photo !== 'string' || photo.length > 860_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(photo)) {
        return reply(400, { error: 'A photo could not be read. Please choose it again.' });
      }
      let picture;
      try { picture = Uint8Array.from(atob(photo), c => c.charCodeAt(0)); }
      catch { return reply(400, { error: 'A photo could not be read. Please choose it again.' }); }
      if (picture.length < 4 || picture.length > MAX_PHOTO_BYTES ||
          picture[0] !== 0xff || picture[1] !== 0xd8 || picture[2] !== 0xff) {
        return reply(400, { error: 'A photo is not a valid JPEG.' });
      }
      pictures.push(picture);
    }
    for (let i = 0; i < pictures.length; i++) {
      const path = `${input.request_id}/${i}.jpg`;
      await api(`/storage/v1/object/${BUCKET}/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'x-upsert': 'true' }, body: pictures[i],
      });
      uploaded.push(path);
    }
    await api('/rest/v1/gallery_submissions', {
      method: 'POST', body: JSON.stringify({
        id: input.request_id, guest_hash: guestHash, event_title: title, event_date: eventDate,
        event_description: eventDescription, submitter_name: name, photo_paths: uploaded, descriptions,
      }),
    });
    saved = true;
    return reply(201, { id: input.request_id });
  } catch (error) {
    if (!saved && uploaded.length) {
      try { await api(`/storage/v1/object/${BUCKET}`, { method: 'DELETE', body: JSON.stringify({ prefixes: uploaded }) }); }
      catch { console.error('Upload cleanup failed', uploaded); }
    }
    console.error('Community submission failed', (error as Error).message);
    return reply(500, { error: 'That could not be sent. Please try again.' });
  }
});
