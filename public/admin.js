// Admin app: sign-in screen, new-order alerts and sign-out. The dashboard itself lives in app.js.
(async function () {
  document.body.classList.add('admin-mode');
  const api = window.hotelApi;
  const box = document.createElement('div');
  box.id = 'adminlogin';
  document.body.append(box);

  if (!api) {
    box.innerHTML = '<div class="card"><h2>Admin</h2><p>This app is not connected to a backend yet. Set <b>HOTEL_API_URL</b> in config.js.</p></div>';
    return;
  }
  const user = await api.use('user'), db = await api.use('db');
  const base = (window.HOTEL_API_URL || '').replace(/\/$/, '');

  if (!(await user.isOwner())) {
    box.innerHTML = '<form class="card"><h2>Admin sign-in</h2><input id="apw" type="password" autocomplete="current-password" placeholder="Administrator password" aria-label="Administrator password"><button class="go" id="alogin">Sign in</button><p id="amsg" role="alert"></p></form>';
    const form = box.querySelector('form');
    form.onsubmit = async e => {
      e.preventDefault();
      const msg = document.getElementById('amsg'); msg.textContent = '';
      try {
        const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: document.getElementById('apw').value }) });
        if (r.status === 429) throw new Error('Too many attempts. Wait a minute.');
        if (!r.ok) throw new Error('Wrong password.');
        localStorage.setItem('adminToken', (await r.json()).token);
        location.reload();
      } catch (err) { msg.textContent = err.message === 'Failed to fetch' ? 'Could not reach the backend.' : err.message; }
    };
    return;
  }

  // Signed in: show the dashboard.
  box.remove();
  const nav = document.querySelector('nav');
  const open = () => { const b = [...nav.children].find(x => x.textContent === 'Admin'); if (b) { b.click(); return true; } return false; };
  if (!open()) new MutationObserver((m, o) => { if (open()) o.disconnect(); }).observe(nav, { childList: true });

  const bar = document.createElement('div');
  bar.id = 'adminbar';
  const alerts = document.createElement('button'), out = document.createElement('button');
  alerts.textContent = '\uD83D\uDD14 Alerts'; out.textContent = 'Sign out';
  bar.append(alerts, out);
  document.querySelector('main').prepend(bar);
  out.onclick = () => { localStorage.removeItem('adminToken'); location.reload(); };
  alerts.onclick = async () => {
    if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
    beep(); alerts.textContent = '\uD83D\uDD14 Alerts on';
  };

  function beep() {
    try {
      const a = new (window.AudioContext || window.webkitAudioContext)(), o = a.createOscillator(), g = a.createGain();
      o.connect(g); g.connect(a.destination); o.frequency.value = 880; g.gain.value = 0.15; o.start(); o.stop(a.currentTime + 0.25);
    } catch (e) {}
  }

  // Alert when a new request arrives while the app is open.
  let known = null;
  db.collection('requests').onSnapshot(s => {
    const total = s.docs.reduce((n, d) => n + ((d.data().items || []).length), 0);
    if (known !== null && total > known) {
      beep();
      document.title = '(' + (total - known) + ' new) Kamwe Kamwe Admin';
      if ('Notification' in window && Notification.permission === 'granted') new Notification('New order or request', { body: 'Open the dashboard to see it.', icon: 'icons/admin-192.png' });
    }
    known = total;
  }, () => {});
  document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = 'Kamwe Kamwe Admin'; });
})();
