'use strict';

/* The shop opened as a Telegram Mini App (the bot's "Open App" / t.me/<bot>?startapp
   links). Loaded before store.js and account.js on every shop page.

   - Telegram adds #tgWebAppData=… to the address when it opens the app; later pages in
     the same app session are remembered in sessionStorage.
   - The buyer is logged in with their Telegram account (signed init data, checked on the
     server), so My orders and store credit work without the Log in with Telegram step.
   - A link's start parameter ("p" + the shop path, base64url) opens that page.
   - The visit counts as from Telegram in Admin → Analytics.

   window.CTCG_TG_READY settles once that is done (or straight away outside Telegram), so
   the pages ask who is logged in only after the app's login. */
(function () {
  const FLAG = 'ctcg_tgapp';
  const store = {
    get(k) {
      try { return sessionStorage.getItem(k); } catch { return null; }
    },
    set(k, v) {
      try { sessionStorage.setItem(k, v); } catch { /* private mode: fine */ }
    },
  };
  const inApp = /tgWebAppData=/.test(location.hash) || store.get(FLAG) === '1';
  if (!inApp) {
    window.CTCG_TG_READY = Promise.resolve(false);
    return;
  }
  store.set(FLAG, '1');
  document.documentElement.classList.add('in-tg-app');

  // Counted as a Telegram visit (store.js reads this; Analytics gets one arrival a session).
  try {
    localStorage.setItem('ctcg_source', JSON.stringify({ source: 'telegram', at: Date.now() }));
  } catch { /* fine */ }
  if (store.get(FLAG + '_counted') !== '1') {
    store.set(FLAG + '_counted', '1');
    fetch('/api/arrival', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ src: 'tg' }),
      keepalive: true,
    }).catch(() => {});
  }

  function loadSdk() {
    if (window.Telegram && window.Telegram.WebApp) return Promise.resolve(window.Telegram.WebApp);
    return new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = 'https://telegram.org/js/telegram-web-app.js';
      s.onload = () => resolve(window.Telegram && window.Telegram.WebApp);
      s.onerror = () => resolve(null);
      document.head.appendChild(s);
    });
  }

  const toHex = (rgb) => {
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(rgb || '');
    return m ? '#' + m.slice(1, 4).map((n) => Number(n).toString(16).padStart(2, '0')).join('') : '';
  };

  /** "p" + base64url(path) → "/leftovers?q=…"; only paths on this site. */
  function startPath(param) {
    if (!/^p[A-Za-z0-9_-]+$/.test(param || '')) return '';
    try {
      const b64 = param.slice(1).replace(/-/g, '+').replace(/_/g, '/');
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const path = new TextDecoder().decode(bytes);
      return /^\/(?!\/)/.test(path) ? path : '';
    } catch {
      return '';
    }
  }

  async function setUp() {
    const wa = await loadSdk();
    if (!wa) return false;
    try {
      wa.ready();
      wa.expand();
      const bg = toHex(getComputedStyle(document.body).backgroundColor);
      if (bg && wa.setHeaderColor) wa.setHeaderColor(bg);
      if (bg && wa.setBackgroundColor) wa.setBackgroundColor(bg);
    } catch { /* older Telegram apps: fine */ }

    // Back button off the home page.
    if (wa.BackButton && location.pathname !== '/') {
      wa.BackButton.show();
      wa.BackButton.onClick(() => (history.length > 1 ? history.back() : location.assign('/')));
    }

    if (wa.initData) {
      await fetch('/api/customer/webapp-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initData: wa.initData }),
      }).catch(() => {});
    }

    // The page a link asked for, once per app launch.
    const param = wa.initDataUnsafe && wa.initDataUnsafe.start_param;
    if (param && store.get(FLAG + '_start') !== param) {
      store.set(FLAG + '_start', param);
      const path = startPath(param);
      if (path && path !== location.pathname + location.search + location.hash) {
        const to = new URL(path, location.href);
        // Only the #part differs: that alone wouldn't load the page again.
        if (to.pathname + to.search === location.pathname + location.search) {
          history.replaceState(null, '', path);
          location.reload();
        } else {
          location.replace(path);
        }
        return new Promise(() => {}); // the page is going away
      }
    }
    // The SDK has read its #tgWebAppData=…; keep the address clean.
    if (/tgWebAppData=/.test(location.hash)) history.replaceState(history.state, '', location.pathname + location.search);
    return true;
  }

  // Never hold the page up for long if Telegram's script is slow to arrive.
  window.CTCG_TG_READY = Promise.race([setUp().catch(() => false), new Promise((r) => setTimeout(() => r(false), 4000))]);
})();
