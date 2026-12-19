// Community sharing. Anyone can:
//   • post an event to the Gallery: name, month, several photos, a description for each photo
//   • share advice, a lecture, an article or blog link, a book or a quote
// Everything waits for an admin to approve it before it appears on the guide.
(() => {
    'use strict';
    const API = 'https://bsaxkggwofrzjroqxezp.supabase.co';
    const PUBLIC_KEY = 'sb_publishable_y_PLu8Q7L-J10H4-wdrJ9g_xi6XnVQF';
    // Public anon JWT required by the Edge Function gateway. Not a secret or admin key.
    const ANON_JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImJzYXhrZ2d3b2Zyempyb3F4ZXpwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTA1ODI2NTksImV4cCI6MjEwNjE1ODY1OX0.Gr87K0spbLkWhYH0Fxl0mlUY2D2GhfOsFq2GHQtH9Qc';
    const MAX_PHOTOS = 8;
    const MAX_BYTES = 620000;

    // ── Shared helpers ──
    function guestToken() {
        let token = null;
        try { token = localStorage.getItem('vnit-feedback-guest'); } catch { /* private mode */ }
        if (!token || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token)) {
            token = crypto.randomUUID();
            try { localStorage.setItem('vnit-feedback-guest', token); } catch { /* private mode */ }
        }
        return token;
    }

    async function send(payload) {
        const response = await fetch(`${API}/functions/v1/community-submit`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', apikey: PUBLIC_KEY, Authorization: `Bearer ${ANON_JWT}` },
            body: JSON.stringify({ ...payload, guest_token: guestToken(), consent: true }),
        }).catch(() => { throw new Error('No connection. Check your internet and try again.'); });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || 'That could not be sent. Please try again.');
        return result;
    }

    function makeDialog(id, title, intro, formHtml, doneText) {
        // Static markup only. Everything visitors type is read with .value, never inserted as HTML.
        const dialog = document.createElement('dialog');
        dialog.className = 'feedback-dialog share-dialog';
        dialog.setAttribute('aria-labelledby', `${id}-title`);
        dialog.innerHTML = `
            <div class="feedback-heading">
                <div><h2 id="${id}-title">${title}</h2><p class="feedback-muted">${intro}</p></div>
                <button type="button" class="feedback-close" aria-label="Close">×</button>
            </div>
            <form class="feedback-form share-form" novalidate>
                <fieldset class="share-fields">${formHtml}
                    <label for="${id}-name">Your name <span class="feedback-muted">(optional, shown as credit)</span></label>
                    <input class="feedback-input" id="${id}-name" maxlength="60" autocomplete="nickname" placeholder="Anonymous">
                    <div class="share-hp" aria-hidden="true"><label>Website <input class="share-website" tabindex="-1" autocomplete="off"></label></div>
                    <label class="share-consent"><input type="checkbox" class="share-consent-box">
                        <span>${id === 'share-photos'
                            ? 'I took these photos or have permission to share them, and the people in them are happy to be on the site.'
                            : 'This is appropriate to share with students, and links go to the real source.'}</span></label>
                </fieldset>
                <button type="submit" class="feedback-submit share-submit">Send for review</button>
                <p class="feedback-status share-status" role="status" aria-live="polite"></p>
            </form>
            <div class="share-done" hidden>
                <p class="share-done-mark" aria-hidden="true">✓</p>
                <h3>Thank you!</h3>
                <p>${doneText}</p>
                <div class="share-done-actions">
                    <button type="button" class="feedback-more share-again">Share another</button>
                    <button type="button" class="feedback-submit share-finish">Done</button>
                </div>
            </div>`;
        document.body.append(dialog);
        const form = dialog.querySelector('.share-form');
        const done = dialog.querySelector('.share-done');
        const status = dialog.querySelector('.share-status');
        const api = {
            dialog, form, done,
            $: selector => dialog.querySelector(selector),
            message(text, error = false) { status.textContent = text; status.dataset.error = String(error); },
            busy: false,
            onReset: () => {},
            reset() {
                form.reset(); api.onReset(); api.message('');
                form.hidden = false; done.hidden = true;
            },
            open() { if (!done.hidden) api.reset(); dialog.showModal(); },
            lock(on) {
                api.busy = on;
                dialog.querySelector('.share-fields').disabled = on;
                dialog.querySelector('.share-submit').disabled = on;
            },
            name: () => dialog.querySelector(`#${id}-name`).value.trim(),
            honeypot: () => dialog.querySelector('.share-website').value,
            consented: () => dialog.querySelector('.share-consent-box').checked,
            finish() { form.hidden = true; done.hidden = false; dialog.querySelector('.share-finish').focus(); },
        };
        dialog.querySelector('.feedback-close').addEventListener('click', () => dialog.close());
        dialog.querySelector('.share-finish').addEventListener('click', () => { dialog.close(); api.reset(); });
        dialog.querySelector('.share-again').addEventListener('click', () => api.reset());
        dialog.addEventListener('click', event => { if (event.target === dialog && !api.busy) dialog.close(); });
        return api;
    }

    function makeInvite(container, heading, text, buttonText, onOpen) {
        if (!container) return;
        const invite = document.createElement('div');
        invite.className = 'gallery-share';
        const words = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = heading;
        const p = document.createElement('p');
        p.textContent = text;
        words.append(strong, p);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'gallery-share-open';
        button.textContent = buttonText;
        button.addEventListener('click', onOpen);
        invite.append(words, button);
        container.prepend(invite);
    }

    // ── Gallery: post an event with photos ──
    const galleryBody = document.querySelector('.gallery-accordion-item .gallery-body');
    if (galleryBody) {
        const thisMonth = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 7);
        const photosForm = makeDialog('share-photos', 'Post photos',
            'Photos appear in the gallery after an admin approves them.', `
                <label for="share-event">Event name</label>
                <input class="feedback-input" id="share-event" maxlength="100" list="share-event-list" placeholder="e.g. Iftar at HB2" autocomplete="off">
                <datalist id="share-event-list"></datalist>
                <label for="share-month">When was it?</label>
                <input class="feedback-input" id="share-month" type="month" max="${thisMonth}" value="${thisMonth}">
                <label for="share-about">About the event <span class="feedback-muted">(optional)</span></label>
                <textarea class="feedback-input share-area" id="share-about" maxlength="500" rows="2" placeholder="A line or two about what happened"></textarea>

                <span class="share-label">Photos <span class="feedback-muted">(up to ${MAX_PHOTOS}, each can have its own description)</span></span>
                <label class="share-drop" for="share-files">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="15" rx="2"/><circle cx="9" cy="11" r="2"/><path d="m21 17-5-5-8 8"/></svg>
                    <span class="share-drop-text">Tap to choose photos</span>
                    <small>JPG, PNG or WebP. Large photos are made smaller automatically.</small>
                </label>
                <input id="share-files" type="file" accept="image/jpeg,image/png,image/webp" multiple class="share-file-input">
                <div class="share-photo-list" id="share-photo-list"></div>`,
            "Your photos were sent. They'll appear in the gallery once an admin approves them.");
        const { $ } = photosForm;
        const list = $('#share-photo-list');
        const filesInput = $('#share-files');
        let photos = [];
        let requestId = null;
        let eventsLoaded = false;

        async function loadEventNames() {
            if (eventsLoaded) return;
            try {
                const response = await fetch(`${API}/rest/v1/gallery_occasions?select=title&order=event_date.desc`, { headers: { apikey: PUBLIC_KEY } });
                if (!response.ok) return;
                const rows = await response.json();
                const options = $('#share-event-list');
                [...new Set(rows.map(row => row.title))].forEach(title => options.append(new Option(title)));
                eventsLoaded = true;
            } catch { /* Suggestions are optional. */ }
        }

        async function compress(file) {
            if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error('Please choose JPG, PNG or WebP photos.');
            if (file.size > 20 * 1024 * 1024) throw new Error('Each photo must be 20 MB or smaller.');
            const bitmap = await createImageBitmap(file).catch(() => { throw new Error('This picture could not be read. Try a different photo.'); });
            try {
                let blob;
                // Re-encoding as JPEG shrinks the file and strips camera and location details.
                for (const [edge, quality] of [[1600, .8], [1600, .66], [1280, .7], [1280, .55], [1024, .55]]) {
                    const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
                    const canvas = document.createElement('canvas');
                    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
                    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
                    const context = canvas.getContext('2d');
                    context.fillStyle = '#ffffff';
                    context.fillRect(0, 0, canvas.width, canvas.height);
                    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
                    blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
                    if (blob && blob.size <= MAX_BYTES) break;
                }
                if (!blob || blob.size > MAX_BYTES) throw new Error('This photo is too detailed. Please use a smaller picture.');
                const data = await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(String(reader.result).split(',')[1]);
                    reader.onerror = () => reject(new Error('Could not prepare this photo.'));
                    reader.readAsDataURL(blob);
                });
                return { data, url: URL.createObjectURL(blob), description: '' };
            } finally { bitmap.close(); }
        }

        function renderPhotos() {
            list.replaceChildren();
            photos.forEach((photo, index) => {
                const row = document.createElement('div');
                row.className = 'share-photo-row';
                const img = document.createElement('img');
                img.src = photo.url;
                img.alt = `Photo ${index + 1}`;
                const right = document.createElement('div');
                right.className = 'share-photo-side';
                const label = document.createElement('label');
                label.className = 'feedback-muted';
                label.htmlFor = `share-desc-${index}`;
                label.textContent = `Description for photo ${index + 1} (optional)`;
                const area = document.createElement('textarea');
                area.className = 'feedback-input share-area';
                area.id = `share-desc-${index}`;
                area.rows = 2;
                area.maxLength = 300;
                area.placeholder = 'Who, what, where…';
                area.value = photo.description;
                area.addEventListener('input', () => { photo.description = area.value; });
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'share-photo-remove';
                remove.textContent = 'Remove';
                remove.setAttribute('aria-label', `Remove photo ${index + 1}`);
                remove.addEventListener('click', () => {
                    URL.revokeObjectURL(photo.url);
                    photos.splice(index, 1);
                    requestId = null;
                    renderPhotos();
                });
                right.append(label, area, remove);
                row.append(img, right);
                list.append(row);
            });
            $('.share-drop-text').textContent = photos.length
                ? (photos.length >= MAX_PHOTOS ? `${MAX_PHOTOS} photos chosen` : `${photos.length} chosen. Tap to add more`)
                : 'Tap to choose photos';
        }

        async function addPhotos(files) {
            if (photosForm.busy || !files.length) return;
            if (photos.length + files.length > MAX_PHOTOS) {
                photosForm.message(`You can post up to ${MAX_PHOTOS} photos at a time. Send the rest as another post.`, true);
                return;
            }
            photosForm.lock(true);
            photosForm.message('Preparing photos…');
            try {
                for (const file of files) photos.push(await compress(file));
                requestId = null;
                photosForm.message('');
            } catch (error) {
                photosForm.message(error.message, true);
            } finally {
                photosForm.lock(false);
                filesInput.value = '';
                renderPhotos();
            }
        }

        photosForm.onReset = () => {
            photos.forEach(photo => URL.revokeObjectURL(photo.url));
            photos = [];
            requestId = null;
            $('#share-month').value = thisMonth;
            renderPhotos();
        };
        filesInput.addEventListener('change', () => addPhotos([...filesInput.files]));
        photosForm.dialog.addEventListener('paste', event => {
            const files = [...(event.clipboardData?.files || [])].filter(file => file.type.startsWith('image/'));
            if (files.length) { event.preventDefault(); addPhotos(files); }
        });
        photosForm.form.addEventListener('submit', async event => {
            event.preventDefault();
            if (photosForm.busy) return;
            const title = $('#share-event').value.trim();
            const month = $('#share-month').value;
            if (title.length < 2) return photosForm.message('Type the name of the event.', true);
            if (!/^\d{4}-\d{2}$/.test(month)) return photosForm.message('Choose the month of the event.', true);
            if (!photos.length) return photosForm.message('Add at least one photo.', true);
            if (!photosForm.consented()) return photosForm.message('Please tick the box to confirm you can share these photos.', true);
            photosForm.lock(true);
            photosForm.message(`Sending ${photos.length} photo${photos.length === 1 ? '' : 's'}…`);
            requestId = requestId || crypto.randomUUID();
            try {
                await send({
                    kind: 'photos', request_id: requestId, event_title: title, event_date: month,
                    event_description: $('#share-about').value.trim(), name: photosForm.name(), website: photosForm.honeypot(),
                    photos: photos.map(photo => photo.data), descriptions: photos.map(photo => photo.description.trim()),
                });
                photosForm.finish();
            } catch (error) { photosForm.message(error.message, true); }
            finally { photosForm.lock(false); }
        });

        makeInvite(galleryBody, 'Have photos from an event?', 'Post them with a few words. An admin checks each post before it appears.', 'Post photos', () => {
            photosForm.open();
            loadEventNames();
        });
    }

    // ── Personal Advice: share a lecture, article, book, quote or advice ──
    const adviceBody = document.querySelector('#personal-advice .accordion-body');
    if (adviceBody) {
        const adviceForm = makeDialog('share-advice', 'Share something helpful',
            'A lecture, article, blog, book or a piece of advice. An admin checks it before it appears.', `
                <label for="advice-kind">What are you sharing?</label>
                <select class="feedback-input" id="advice-kind">
                    <option value="Lecture">A lecture or video</option>
                    <option value="Article">An article or blog</option>
                    <option value="Book">A book</option>
                    <option value="Quote">A quote</option>
                    <option value="Advice" selected>Advice from experience</option>
                    <option value="Other">Something else</option>
                </select>
                <label for="advice-title">Title</label>
                <input class="feedback-input" id="advice-title" maxlength="120" placeholder="e.g. How to plan your first semester">
                <label for="advice-url">Link <span class="feedback-muted">(optional: YouTube, blog, article)</span></label>
                <input class="feedback-input" id="advice-url" type="url" inputmode="url" maxlength="500" placeholder="https://">
                <label for="advice-quote">Key takeaway or quote <span class="feedback-muted">(optional)</span></label>
                <textarea class="feedback-input share-area" id="advice-quote" maxlength="1000" rows="2" placeholder="The one line juniors should remember"></textarea>
                <label for="advice-details">Why it helps <span class="feedback-muted">(optional)</span></label>
                <textarea class="feedback-input share-area" id="advice-details" maxlength="2000" rows="3" placeholder="A few words on what you learned from it"></textarea>`,
            "Thanks for sharing. It will appear in Personal Advice once an admin approves it.");
        const { $ } = adviceForm;
        let requestId = null;
        adviceForm.onReset = () => { requestId = null; };
        adviceForm.form.addEventListener('input', () => { requestId = null; });
        adviceForm.form.addEventListener('submit', async event => {
            event.preventDefault();
            if (adviceForm.busy) return;
            const title = $('#advice-title').value.trim();
            let url = $('#advice-url').value.trim();
            if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
            url = url.replace(/^http:\/\//i, 'https://');
            const quote = $('#advice-quote').value.trim();
            const details = $('#advice-details').value.trim();
            if (title.length < 2) return adviceForm.message('Give it a short title.', true);
            if (url) { try { new URL(url); } catch { return adviceForm.message('That link doesn’t look right. Paste the full address.', true); } }
            if (!url && !quote && !details) return adviceForm.message('Add a link, a quote or a few words about it.', true);
            if (!adviceForm.consented()) return adviceForm.message('Please tick the box to confirm.', true);
            adviceForm.lock(true);
            adviceForm.message('Sending…');
            requestId = requestId || crypto.randomUUID();
            try {
                await send({
                    kind: 'advice', request_id: requestId, category: $('#advice-kind').value, title, url, quote, details,
                    name: adviceForm.name(), website: adviceForm.honeypot(),
                });
                adviceForm.finish();
            } catch (error) { adviceForm.message(error.message, true); }
            finally { adviceForm.lock(false); }
        });
        const intro = adviceBody.querySelector(':scope > p');
        const holder = document.createElement('div');
        intro?.after(holder);
        makeInvite(holder, 'Found something that helped you?', 'Share a lecture, a blog post, a book or your own advice for juniors.', 'Share', () => adviceForm.open());
    }
})();
