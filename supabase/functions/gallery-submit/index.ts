// Guest endpoint for community photo submissions. Photos go to a PRIVATE bucket and
// stay hidden until a site admin approves them (see site-admin: approve_photo_submission).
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
const anyUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bucket = 'gallery-submissions';
const MAX_PHOTOS = 5;
const MAX_PHOTO_BYTES = 768_000;
const MAX_PENDING_PER_GUEST = 10;

async function hash(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
const clean = (value: unknown, max: number) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max + 1) : null;

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'POST') return reply(405, { error: 'Use POST to share photos.' });
  const url = Deno.env.get('SUPABASE_URL')!;
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  const api = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(url + path, { ...init, headers: { ...headers, ...init.headers } });
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    if (!response.ok) throw Object.assign(new Error('Database request failed'), { code: data?.code });
    return data;
  };
  const uploaded: string[] = [];
  let saved = false;
  try {
    // Cap real bytes read (5 photos × ~1 MB of base64, plus text) before parsing anything.
    if (!req.body) return reply(400, { error: 'No photos were sent.' });
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 5_400_000) {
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
    catch { return reply(400, { error: 'Invalid submission format.' }); }

    if (!input || typeof input !== 'object') return reply(400, { error: 'Invalid submission.' });
    // Honeypot: real visitors never see or fill this field.
    if (typeof input.website === 'string' && input.website.trim()) return reply(201, { id: input.request_id || null });

    const name = clean(input.submitter_name ?? '', 60);
    const caption = clean(input.caption ?? '', 200);
    const suggested = clean(input.suggested_event ?? '', 100);
    const occasionId = input.occasion_id ? String(input.occasion_id) : null;
    if (!uuid.test(input.guest_token ?? '') || !uuid.test(input.request_id ?? '') ||
        name === null || name.length > 60 || caption === null || caption.length > 200 ||
        suggested === null || suggested.length > 100 ||
        (occasionId !== null && !anyUuid.test(occasionId)) ||
        !Array.isArray(input.photos) || input.photos.length < 1 || input.photos.length > MAX_PHOTOS) {
      return reply(400, { error: `Add 1 to ${MAX_PHOTOS} photos, a name under 60 characters and a caption under 200.` });
    }
    if (!occasionId && suggested.length < 2) {
      return reply(400, { error: 'Choose the event, or type its name.' });
    }
    if (input.consent !== true) {
      return reply(400, { error: 'Please confirm you are allowed to share these photos.' });
    }

    const guestHash = await hash(`guest:${input.guest_token}`);
    const ip = req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown';
    const ipHash = await hash(`${key}:${ip}`);

    // A retry after a lost response returns the earlier success instead of a duplicate.
    const earlier = await api(`/rest/v1/gallery_submissions?id=eq.${input.request_id}&select=id,guest_hash`);
    if (earlier.length) {
      return earlier[0].guest_hash === guestHash ? reply(200, { id: earlier[0].id }) : reply(409, { error: 'Please try again.' });
    }

    const allowed = await api('/rest/v1/rpc/reserve_photo_submission', {
      method: 'POST', body: JSON.stringify({ p_guest: guestHash, p_ip: ipHash }),
    });
    if (!allowed) return reply(429, { error: 'Too many uploads for now. Please try again in an hour.' });

    const pending = await api(`/rest/v1/gallery_submissions?guest_hash=eq.${guestHash}&status=eq.pending&select=id`);
    if (pending.length >= MAX_PENDING_PER_GUEST) {
      return reply(429, { error: 'You already have several photo sets waiting for review. Please wait until they are checked.' });
    }
    if (occasionId) {
      const occasion = await api(`/rest/v1/gallery_occasions?id=eq.${occasionId}&select=id`);
      if (!occasion.length) return reply(400, { error: 'That event is no longer in the gallery. Please choose again.' });
    }

    const pictures: Uint8Array[] = [];
    for (const photo of input.photos) {
      if (typeof photo !== 'string' || photo.length > 1_024_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(photo)) {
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
      await api(`/storage/v1/object/${bucket}/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'x-upsert': 'true' }, body: pictures[i],
      });
      uploaded.push(path);
    }
    await api('/rest/v1/gallery_submissions', {
      method: 'POST', body: JSON.stringify({
        id: input.request_id, guest_hash: guestHash, occasion_id: occasionId,
        suggested_event: occasionId ? '' : suggested, submitter_name: name, caption, photo_paths: uploaded,
      }),
    });
    saved = true;
    return reply(201, { id: input.request_id });
  } catch (error) {
    if (!saved && uploaded.length) {
      try { await api(`/storage/v1/object/${bucket}`, { method: 'DELETE', body: JSON.stringify({ prefixes: uploaded }) }); }
      catch { console.error('Submission photo cleanup failed', uploaded); }
    }
    console.error('Photo submission failed', (error as Error).message);
    return reply(500, { error: 'Your photos could not be sent. Please try again.' });
  }
});
