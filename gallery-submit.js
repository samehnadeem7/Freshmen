// "Share your photos": anyone can send photos for the gallery.
// Photos go to a private holding area and appear only after an admin approves them.
(() => {
    'use strict';
    const API = 'https://bsaxkggwofrzjroqxezp.supabase.co';
    const PUBLIC_KEY = 'sb_publishable_y_PLu8Q7L-J10H4-wdrJ9g_xi6XnVQF';
    // Public anon JWT required by the Edge Function gateway. Not a secret or admin key.
    const ANON_JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImJzYXhrZ2d3b2Zyempyb3F4ZXpwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTA1ODI2NTksImV4cCI6MjEwNjE1ODY1OX0.Gr87K0spbLkWhYH0Fxl0mlUY2D2GhfOsFq2GHQtH9Qc';
    const MAX_PHOTOS = 5;
    const OTHER = '__other__';

    const body = document.querySelector('.gallery-accordion-item .gallery-body');
    if (!body) return;

    // Invitation shown at the top of the Gallery section
    const invite = document.createElement('div');
    invite.className = 'gallery-share';
    invite.innerHTML = `
        <div>
            <strong>Have photos from an event?</strong>
            <p>Share them with everyone. An admin checks each photo before it appears.</p>
        </div>
        <button type="button" class="gallery-share-open">Share your photos</button>`;
    body.prepend(invite);

    // Static markup only. Everything the visitor types is read with .value and never inserted as HTML.
    const dialog = document.createElement('dialog');
    dialog.className = 'feedback-dialog share-dialog';
    dialog.setAttribute('aria-labelledby', 'share-title');
    dialog.innerHTML = `
        <div class="feedback-heading">
            <div><h2 id="share-title">Share your photos</h2>
            <p class="feedback-muted">Photos appear in the gallery after an admin approves them.</p></div>
            <button type="button" class="feedback-close" aria-label="Close">×</button>
        </div>
        <form class="feedback-form share-form" novalidate>
            <fieldset id="share-fields">
                <label for="share-event">Which event are they from?</label>
                <select class="feedback-input" id="share-event" required>
                    <option value="">Loading events…</option>
                </select>
                <div id="share-other-wrap" hidden>
                    <label for="share-other">Event name</label>
                    <input class="feedback-input" id="share-other" maxlength="100" placeholder="e.g. Iftar at HB2, Ramadan 2026">
                </div>

                <span class="share-label">Photos <span class="feedback-muted">(up to ${MAX_PHOTOS})</span></span>
                <label class="share-drop" for="share-files">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="15" rx="2"/><circle cx="9" cy="11" r="2"/><path d="m21 17-5-5-8 8"/></svg>
                    <span>Tap to choose photos</span>
                    <small>JPG, PNG or WebP. Large photos are made smaller automatically.</small>
                </label>
                <input id="share-files" type="file" accept="image/jpeg,image/png,image/webp" multiple class="share-file-input">
                <div class="feedback-photos" id="share-previews"></div>

                <label for="share-caption">Caption <span class="feedback-muted">(optional)</span></label>
                <input class="feedback-input" id="share-caption" maxlength="200" placeholder="What's happening in these photos?">
                <label for="share-name">Your name <span class="feedback-muted">(optional, shown as credit)</span></label>
                <input class="feedback-input" id="share-name" maxlength="60" autocomplete="nickname" placeholder="Anonymous">
                <div class="share-hp" aria-hidden="true"><label>Website <input id="share-website" tabindex="-1" autocomplete="off"></label></div>

                <label class="share-consent"><input type="checkbox" id="share-consent">
                    <span>I took these photos or have permission to share them, and the people in them are happy to be on the site.</span></label>
            </fieldset>
            <button type="submit" class="feedback-submit share-submit">Send for review</button>
            <p class="feedback-status" id="share-status" role="status" aria-live="polite"></p>
        </form>
        <div class="share-done" hidden>
            <p class="share-done-mark" aria-hidden="true">✓</p>
            <h3>Thank you!</h3>
            <p>Your photos were sent. They'll appear in the gallery once an admin approves them.</p>
            <div class="share-done-actions">
                <button type="button" class="feedback-more share-again">Share more</button>
                <button type="button" class="feedback-submit share-finish">Done</button>
            </div>
        </div>`;
    document.body.append(dialog);
    const $ = selector => dialog.querySelector(selector);
    const form = $('.share-form');
    const fields = $('#share-fields');
    const eventSelect = $('#share-event');
    const otherWrap = $('#share-other-wrap');
    const filesInput = $('#share-files');
    const previews = $('#share-previews');
    const status = $('#share-status');
    const submit = $('.share-submit');
    const done = $('.share-done');
    let photos = [];
    let busy = false;
    let requestId = null;
    let occasionsLoaded = false;

    function message(text, error = false) {
        status.textContent = text;
        status.dataset.error = String(error);
    }

    async function loadOccasions() {
        if (occasionsLoaded) return;
        let rows = [];
        try {
            const response = await fetch(`${API}/rest/v1/gallery_occasions?select=id,title,event_date&order=event_date.desc`, { headers: { apikey: PUBLIC_KEY } });
            if (response.ok) rows = await response.json();
            occasionsLoaded = response.ok;
        } catch { /* Visitors can still name the event themselves. */ }
        eventSelect.replaceChildren();
        const placeholder = new Option('Choose an event', '');
        placeholder.disabled = true;
        placeholder.selected = true;
        eventSelect.append(placeholder);
        for (const row of Array.isArray(rows) ? rows : []) {
            const year = String(row.event_date || '').slice(0, 4);
            eventSelect.append(new Option(year ? `${row.title} (${year})` : row.title, row.id));
        }
        eventSelect.append(new Option('Something else…', OTHER));
    }

    async function compress(file) {
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error('Please choose JPG, PNG or WebP photos.');
        if (file.size > 15 * 1024 * 1024) throw new Error('Each photo must be 15 MB or smaller.');
        const bitmap = await createImageBitmap(file).catch(() => { throw new Error('This picture could not be read. Try a different photo.'); });
        try {
            let blob;
            // Re-encoding as JPEG shrinks the file and strips camera and location details.
            for (const [edge, quality] of [[1600, .82], [1600, .68], [1280, .7], [1280, .55]]) {
                const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(bitmap.width * scale));
                canvas.height = Math.max(1, Math.round(bitmap.height * scale));
                const context = canvas.getContext('2d');
                context.fillStyle = '#ffffff';
                context.fillRect(0, 0, canvas.width, canvas.height);
                context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
                blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
                if (blob && blob.size <= 760000) break;
            }
            if (!blob || blob.size > 760000) throw new Error('This photo is too detailed. Please use a smaller picture.');
            const data = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result).split(',')[1]);
                reader.onerror = () => reject(new Error('Could not prepare this photo.'));
                reader.readAsDataURL(blob);
            });
            return { data, url: URL.createObjectURL(blob) };
        } finally { bitmap.close(); }
    }

    function renderPreviews() {
        previews.replaceChildren();
        photos.forEach((photo, index) => {
            const item = document.createElement('div');
            item.className = 'feedback-photo';
            const img = document.createElement('img');
            img.src = photo.url;
            img.alt = `Selected photo ${index + 1}`;
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'feedback-remove';
            remove.textContent = '×';
            remove.setAttribute('aria-label', `Remove photo ${index + 1}`);
            remove.addEventListener('click', () => {
                URL.revokeObjectURL(photo.url);
                photos.splice(index, 1);
                requestId = null;
                renderPreviews();
            });
            item.append(img, remove);
            previews.append(item);
        });
        $('.share-drop span').textContent = photos.length ? `${photos.length} of ${MAX_PHOTOS} chosen. Tap to add more` : 'Tap to choose photos';
    }

    async function addPhotos(files) {
        if (busy || !files.length) return;
        if (photos.length + files.length > MAX_PHOTOS) {
            message(`You can send up to ${MAX_PHOTOS} photos at a time.`, true);
            return;
        }
        busy = true;
        fields.disabled = true;
        message('Preparing photos…');
        try {
            for (const file of files) photos.push(await compress(file));
            requestId = null;
            message('');
        } catch (error) {
            message(error.message, true);
        } finally {
            busy = false;
            fields.disabled = false;
            filesInput.value = '';
            renderPreviews();
        }
    }

    function guestToken() {
        let token = null;
        try { token = localStorage.getItem('vnit-feedback-guest'); } catch { /* private mode */ }
        if (!token || !/^[0-9a-f-]{36}$/i.test(token)) {
            token = crypto.randomUUID();
            try { localStorage.setItem('vnit-feedback-guest', token); } catch { /* private mode */ }
        }
        return token;
    }

    function resetForm() {
        photos.forEach(photo => URL.revokeObjectURL(photo.url));
        photos = [];
        requestId = null;
        form.reset();
        otherWrap.hidden = true;
        renderPreviews();
        message('');
        form.hidden = false;
        done.hidden = true;
    }

    invite.querySelector('.gallery-share-open').addEventListener('click', () => {
        if (done.hidden === false) resetForm();
        dialog.showModal();
        loadOccasions();
    });
    $('.feedback-close').addEventListener('click', () => dialog.close());
    $('.share-finish').addEventListener('click', () => { dialog.close(); resetForm(); });
    $('.share-again').addEventListener('click', resetForm);
    dialog.addEventListener('click', event => { if (event.target === dialog && !busy) dialog.close(); });
    eventSelect.addEventListener('change', () => {
        otherWrap.hidden = eventSelect.value !== OTHER;
        if (!otherWrap.hidden) $('#share-other').focus();
    });
    filesInput.addEventListener('change', () => addPhotos([...filesInput.files]));
    dialog.addEventListener('paste', event => {
        const files = [...(event.clipboardData?.files || [])].filter(file => file.type.startsWith('image/'));
        if (files.length) { event.preventDefault(); addPhotos(files); }
    });

    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (busy) return;
        const occasion = eventSelect.value;
        const other = $('#share-other').value.trim();
        if (!occasion) return message('Choose which event the photos are from.', true);
        if (occasion === OTHER && other.length < 2) return message('Type the name of the event.', true);
        if (!photos.length) return message('Add at least one photo.', true);
        if (!$('#share-consent').checked) return message('Please tick the box to confirm you can share these photos.', true);

        busy = true;
        fields.disabled = true;
        submit.disabled = true;
        message('Sending photos…');
        requestId = requestId || crypto.randomUUID();
        try {
            const response = await fetch(`${API}/functions/v1/gallery-submit`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', apikey: PUBLIC_KEY, Authorization: `Bearer ${ANON_JWT}` },
                body: JSON.stringify({
                    request_id: requestId,
                    guest_token: guestToken(),
                    occasion_id: occasion === OTHER ? null : occasion,
                    suggested_event: occasion === OTHER ? other : '',
                    submitter_name: $('#share-name').value.trim(),
                    caption: $('#share-caption').value.trim(),
                    website: $('#share-website').value,
                    consent: true,
                    photos: photos.map(photo => photo.data),
                }),
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(result.error || 'Your photos could not be sent. Please try again.');
            form.hidden = true;
            done.hidden = false;
            $('.share-finish').focus();
        } catch (error) {
            message(error.message === 'Failed to fetch' ? 'No connection. Check your internet and try again.' : error.message, true);
        } finally {
            busy = false;
            fields.disabled = false;
            submit.disabled = false;
        }
    });
})();
