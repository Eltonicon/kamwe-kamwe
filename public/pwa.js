// Makes the page installable and adds an Install button.
(function () {
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (standalone) return;                                        // already installed

  const isiOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const btn = document.createElement('button');
  btn.id = 'install';
  btn.textContent = '\uD83D\uDCF2 Install app';
  btn.style.cssText = 'margin:.5rem 0;border-radius:999px;font-weight:600;border:2px solid currentColor';
  let deferred = null;

  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; btn.hidden = false; });
  window.addEventListener('appinstalled', () => { btn.hidden = true; deferred = null; });

  btn.onclick = async () => {
    if (deferred) { deferred.prompt(); await deferred.userChoice.catch(() => {}); deferred = null; }
    else alert(isiOS ? 'To install: open this page in Safari, tap the Share button, then choose "Add to Home Screen".'
      : 'To install: open your browser menu, then choose "Install app" or "Add to Home screen". On a computer with Edge, look under "Apps". If the app is already installed, open it from your home screen or apps list.');
  };
  const place = () => {
    if (document.body.classList.contains('admin-mode')) {
      btn.style.cssText += ';position:fixed;bottom:1rem;right:1rem;z-index:70;background:#fff;color:#064e3b;padding:.6rem 1rem';
      document.body.append(btn);
    } else (document.getElementById('top') || document.querySelector('main') || document.body).append(btn);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', place); else place();
})();
