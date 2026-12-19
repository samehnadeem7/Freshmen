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
const OWNER_EMAIL = 'samehnadeem7@gmail.com'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
})

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response(null, { headers: cors })
  if (request.method !== 'POST') return reply(405, { error: 'Use POST.' })
  const url = Deno.env.get('SUPABASE_URL')
  const key = serverKey()
  if (!url || !key) return reply(503, { error: 'Admin service is unavailable.' })
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  if (!token) return reply(401, { error: 'Sign in to continue.' })
  const userResponse = await fetch(`${url}/auth/v1/user`, {
    headers: { apikey: key, Authorization: `Bearer ${token}` },
  }).catch(() => null)
  if (!userResponse?.ok) return reply(401, { error: 'Sign in again to continue.' })
  const user = await userResponse.json()
  if (user.app_metadata?.site_admin !== true) return reply(403, { error: 'Admin access is required.' })
  let input: Record<string, unknown>
  try {
    const parsed = await request.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid request')
    input = parsed
  } catch { return reply(400, { error: 'Invalid request.' }) }
  const headers = { ...authHeaders(key), 'Content-Type': 'application/json' }

  if (input.action === 'status') {
    return reply(200, { ok: true, can_manage: user.app_metadata?.must_change_password !== true })
  }

  if (input.action === 'change_password') {
    const password = String(input.password || '')
    if (password.length < 10 || password.length > 128) return reply(400, { error: 'Use a password of 10 to 128 characters.' })
    const result = await fetch(`${url}/auth/v1/admin/users/${user.id}`, {
      method: 'PUT', headers,
      body: JSON.stringify({ password, app_metadata: { ...user.app_metadata, must_change_password: false } }),
    }).catch(() => null)
    if (!result?.ok) return reply(502, { error: 'Could not update the password.' })
    return reply(200, { ok: true })
  }

  if (user.app_metadata?.must_change_password === true) {
    return reply(403, { error: 'Change your temporary password before continuing.' })
  }

  if (input.action === 'add_admin') {
    if (user.email?.toLowerCase() !== OWNER_EMAIL) return reply(403, { error: 'Only the owner can add admins.' })
    const email = String(input.email || '').trim().toLowerCase()
    const password = String(input.password || '')
    if (!EMAIL.test(email) || email.length > 254 || password.length < 10 || password.length > 128) {
      return reply(400, { error: 'Enter a valid email and a temporary password of 10 to 128 characters.' })
    }
    const result = await fetch(`${url}/auth/v1/admin/users`, {
      method: 'POST', headers,
      body: JSON.stringify({ email, password, email_confirm: true, app_metadata: { site_admin: true, must_change_password: true } }),
    }).catch(() => null)
    if (!result) return reply(502, { error: 'Could not reach the account service.' })
    if (!result.ok) {
      if (result.status === 422) return reply(409, { error: 'An account already exists with this email.' })
      return reply(502, { error: 'Could not create the admin account.' })
    }
    return reply(201, { ok: true, email })
  }

  if (input.action === 'remove_review') {
    const reviewId = String(input.review_id || '')
    if (!UUID.test(reviewId)) return reply(400, { error: 'Invalid review.' })
    const found = await fetch(`${url}/rest/v1/restaurant_reviews?id=eq.${reviewId}&select=id,photo_paths`, { headers }).catch(() => null)
    if (!found?.ok) return reply(502, { error: 'Could not find the review.' })
    const rows = await found.json()
    if (!rows.length) return reply(404, { error: 'Review not found.' })
    const deleted = await fetch(`${url}/rest/v1/restaurant_reviews?id=eq.${reviewId}`, {
      method: 'DELETE', headers: { ...headers, Prefer: 'return=representation' },
    }).catch(() => null)
    if (!deleted?.ok) return reply(502, { error: 'Could not remove the review.' })
    const removed = await deleted.json()
    if (!removed.length) return reply(404, { error: 'Review was already removed.' })
    const paths = rows[0].photo_paths || []
    if (paths.length) {
      const cleanup = await fetch(`${url}/storage/v1/object/restaurant-review-photos`, {
        method: 'DELETE', headers, body: JSON.stringify({ prefixes: paths }),
      }).catch(() => null)
      if (!cleanup?.ok) console.error('Review removed, but photo cleanup failed:', reviewId)
    }
    return reply(200, { ok: true })
  }

  if (input.action === 'list_restaurant_requests') {
    const result = await fetch(`${url}/rest/v1/restaurant_requests?select=id,restaurant_name,listing_url,location,restaurant_type,created_at,notification_status&order=created_at.desc&limit=100`, { headers }).catch(() => null)
    if (!result?.ok) return reply(502, { error: 'Could not load restaurant suggestions.' })
    return reply(200, { requests: await result.json() })
  }

  // ── Community gallery posts ──
  // Pending photos live in the private 'gallery-submissions' bucket. Approving copies the
  // chosen photos into the public 'campus-gallery' bucket under an event (occasion).
  const PENDING_BUCKET = 'gallery-submissions'
  const GALLERY_BUCKET = 'campus-gallery'
  const store = (path: string) => path.split('/').map(encodeURIComponent).join('/')
  const dbGet = async (path: string) => {
    const result = await fetch(`${url}${path}`, { headers }).catch(() => null)
    if (!result?.ok) throw new Error('lookup failed')
    return await result.json()
  }

  if (input.action === 'list_photo_submissions') {
    let rows
    try {
      rows = await dbGet('/rest/v1/gallery_submissions?status=eq.pending&select=id,event_title,event_date,event_description,submitter_name,photo_paths,descriptions,created_at&order=created_at.asc&limit=50')
    } catch { return reply(502, { error: 'Could not load gallery posts.' }) }
    const paths = rows.flatMap((row: { photo_paths: string[] }) => row.photo_paths)
    const signed = new Map<string, string>()
    if (paths.length) {
      const result = await fetch(`${url}/storage/v1/object/sign/${PENDING_BUCKET}`, {
        method: 'POST', headers, body: JSON.stringify({ paths, expiresIn: 3600 }),
      }).catch(() => null)
      if (result?.ok) {
        for (const item of await result.json()) {
          if (item.signedURL) signed.set(item.path, `${url}/storage/v1${item.signedURL}`)
        }
      }
    }
    return reply(200, {
      submissions: rows.map((row: { photo_paths: string[], descriptions: string[] }) => ({
        ...row,
        photos: row.photo_paths.map((path, i) => ({ path, url: signed.get(path) || null, description: row.descriptions[i] || '' })),
      })),
    })
  }

  if (input.action === 'approve_photo_submission' || input.action === 'reject_photo_submission') {
    const submissionId = String(input.submission_id || '')
    if (!UUID.test(submissionId)) return reply(400, { error: 'Invalid post.' })
    let rows
    try { rows = await dbGet(`/rest/v1/gallery_submissions?id=eq.${submissionId}&status=eq.pending&select=id,photo_paths,descriptions,submitter_name,event_description`) }
    catch { return reply(502, { error: 'Could not find the post.' }) }
    if (!rows.length) return reply(404, { error: 'This post was already reviewed.' })
    const submission = rows[0]
    const reviewer = String(user.email || 'admin')
    const removePending = async () => {
      if (!submission.photo_paths.length) return
      const cleanup = await fetch(`${url}/storage/v1/object/${PENDING_BUCKET}`, {
        method: 'DELETE', headers, body: JSON.stringify({ prefixes: submission.photo_paths }),
      }).catch(() => null)
      if (!cleanup?.ok) console.error('Pending photo cleanup failed:', submissionId)
    }
    const markReviewed = async (status: string, occasionId: string | null) => {
      const marked = await fetch(`${url}/rest/v1/gallery_submissions?id=eq.${submissionId}&status=eq.pending`, {
        method: 'PATCH', headers: { ...headers, Prefer: 'return=representation' },
        body: JSON.stringify({ status, occasion_id: occasionId, photo_paths: [], reviewed_by: reviewer, reviewed_at: new Date().toISOString() }),
      }).catch(() => null)
      return Boolean(marked?.ok && (await marked.json()).length)
    }

    if (input.action === 'reject_photo_submission') {
      if (!await markReviewed('rejected', null)) return reply(404, { error: 'This post was already reviewed.' })
      await removePending()
      return reply(200, { ok: true })
    }

    const occasionId = String(input.occasion_id || '')
    if (!UUID.test(occasionId)) return reply(400, { error: 'Choose the gallery event for these photos.' })
    const keep: string[] = Array.isArray(input.keep) ? input.keep.map(String) : submission.photo_paths
    const edits = (input.descriptions && typeof input.descriptions === 'object') ? input.descriptions as Record<string, unknown> : {}
    const chosen = submission.photo_paths
      .map((path: string, i: number) => ({ path, description: String(edits[path] ?? submission.descriptions[i] ?? '').trim().slice(0, 300) }))
      .filter((photo: { path: string }) => keep.includes(photo.path))
    if (!chosen.length) return reply(400, { error: 'Select at least one photo to approve, or reject the post.' })
    const credit = submission.submitter_name ? `Shared by ${submission.submitter_name}` : ''
    let occasion, existing
    try {
      occasion = await dbGet(`/rest/v1/gallery_occasions?id=eq.${occasionId}&select=id,title,description`)
      existing = await dbGet(`/rest/v1/gallery_photos?occasion_id=eq.${occasionId}&select=sort_order&order=sort_order.desc&limit=1`)
    } catch { return reply(502, { error: 'Could not reach the gallery.' }) }
    if (!occasion.length) return reply(404, { error: 'That gallery event no longer exists.' })
    let order = (existing[0]?.sort_order ?? -1) + 1

    const copied: string[] = []
    const photoRows: Record<string, unknown>[] = []
    const rollback = async () => {
      if (copied.length) await fetch(`${url}/storage/v1/object/${GALLERY_BUCKET}`, {
        method: 'DELETE', headers, body: JSON.stringify({ prefixes: copied }),
      }).catch(() => null)
    }
    for (const photo of chosen) {
      const download = await fetch(`${url}/storage/v1/object/${PENDING_BUCKET}/${store(photo.path)}`, {
        headers: { ...authHeaders(key) },
      }).catch(() => null)
      if (!download?.ok) { await rollback(); return reply(502, { error: 'Could not read a submitted photo.' }) }
      const target = `${occasionId}/${crypto.randomUUID()}.jpg`
      const upload = await fetch(`${url}/storage/v1/object/${GALLERY_BUCKET}/${store(target)}`, {
        method: 'POST',
        headers: { ...authHeaders(key), 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=31536000' },
        body: await download.arrayBuffer(),
      }).catch(() => null)
      if (!upload?.ok) { await rollback(); return reply(502, { error: 'Could not publish a photo.' }) }
      copied.push(target)
      photoRows.push({
        occasion_id: occasionId, storage_path: target, sort_order: order++,
        alt_text: photo.description || occasion[0].title, label: '', caption: photo.description, credit,
      })
    }
    const inserted = await fetch(`${url}/rest/v1/gallery_photos`, {
      method: 'POST', headers: { ...headers, Prefer: 'return=representation' }, body: JSON.stringify(photoRows),
    }).catch(() => null)
    if (!inserted?.ok) { await rollback(); return reply(502, { error: 'Could not add the photos to the gallery.' }) }
    const insertedRows = await inserted.json()
    // Only one reviewer can approve a post; a second, simultaneous approval is undone.
    if (!await markReviewed('approved', occasionId)) {
      const ids = insertedRows.map((row: { id: string }) => row.id).join(',')
      await fetch(`${url}/rest/v1/gallery_photos?id=in.(${ids})`, { method: 'DELETE', headers }).catch(() => null)
      await rollback()
      return reply(409, { error: 'This post was already reviewed.' })
    }
    if (!occasion[0].description && submission.event_description) {
      await fetch(`${url}/rest/v1/gallery_occasions?id=eq.${occasionId}`, {
        method: 'PATCH', headers, body: JSON.stringify({ description: submission.event_description }),
      }).catch(() => null)
    }
    await removePending()
    return reply(200, { ok: true, added: insertedRows.length })
  }

  return reply(400, { error: 'Unknown admin action.' })
})
