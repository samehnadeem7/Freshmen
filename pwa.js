// Installable app support: registers the offline service worker and offers an "Install app" button.
(() => {
  'use strict';
  if (!('serviceWorker' in navigator)) return;

  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js', { scope: './' }).then(() => navigator.serviceWorker.ready).then(registration => {
      // Hand the worker everything this page loaded, so it is all available offline next time.
      const urls = [location.href.split('#')[0], ...performance.getEntriesByType('resource').map(entry => entry.name)];
      registration.active?.postMessage({ type: 'cache-urls', urls });
    }).catch(() => { /* The site still works normally without offline support. */ });
  });

  const header = document.querySelector('header .subtitle');
  if (!header) return; // Only the main guide page shows the install button.

  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (standalone) return;

  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let deferredPrompt = null;

  const wrap = document.createElement('div');
  wrap.className = 'install-wrap';
  wrap.hidden = true;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'install-btn';
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0-4-4m4 4 4-4M5 21h14"/></svg><span>Install app</span>';
  const tip = document.createElement('p');
  tip.className = 'install-tip';
  tip.hidden = true;
  tip.textContent = 'On iPhone: tap the Share button in Safari, then “Add to Home Screen”.';
  wrap.append(button, tip);
  header.after(wrap);

  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    deferredPrompt = event;
    wrap.hidden = false;
  });
  if (isIOS) wrap.hidden = false;

  button.addEventListener('click', async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice.catch(() => null);
      deferredPrompt = null;
      if (choice?.outcome === 'accepted') wrap.hidden = true;
    } else {
      tip.hidden = !tip.hidden;
    }
  });
  window.addEventListener('appinstalled', () => { wrap.hidden = true; });
})();
