/*
 * thingy: saves your Amazon Music listening into one file. Read-only.
 *
 * Use it as a bookmark while Amazon Music is open and you are signed in. It reads
 * the listening history that Amazon Music's own website shows, using the sign-in
 * you already have, and saves it to your Downloads folder when you press
 * "Save my file". It only talks to Amazon Music. Nothing is uploaded: the file
 * goes nowhere unless you send it yourself.
 */
(() => {
  'use strict';
  const SITES = /^music\.amazon\.(co\.uk|com|de|fr|it|es|ca|com\.au|co\.jp|in|com\.mx|com\.br|ae|sa|eg|nl|pl|se|com\.tr|com\.be)$/;
  if (location.protocol !== 'https:' || !SITES.test(location.hostname)) {
    if (window.confirm('The thingy works on Amazon Music.\n\nOpen Amazon Music now? When it has loaded, click the thingy bookmark again.')) location.href = 'https://music.amazon.co.uk/';
    return;
  }
  if (window.__thingy && window.__thingy.busy) { window.__thingy.focus(); return; }

  const CFG = {
    year: 2026,
    pageSize: 60,           /* Amazon's documented maximum for this list */
    maxPages: 5000,
    recentMinutes: 45,      /* how far back "the song you just played" can be */
    timeoutMs: 30000,
    optionalTimeoutMs: 15000
  };
  const FORMAT_VERSION = 3;
  const KEYS = [
    'amzn1.application.e1dc16675f9f4c78b31927d5bfd5c229', /* the web player's own key when signed in */
    'amzn1.application.4ff5579ca2e3407aba989a1f5dbdaf69'  /* alternative web key */
  ];

  /* ---------------- Amazon Music queries (checked against the live service) ---------------- */
  const HIST_Q = `query exportHistory($limit: Float, $cursor: String, $startTime: String, $endTime: String) {
  user {
    id
    recentTrackPlayback(limit: $limit, cursor: $cursor, startTime: $startTime, endTime: $endTime) {
      pageInfo { hasNextPage token }
      edges {
        playedAt
        playedDuration
        skipped
        device { id name family }
        playParams { id containerIds selections }
        node {
          id title duration isrc releaseDate popularity
          parentalSettings { hasExplicitLanguage }
          album { id title releaseDate }
          artists { id name }
          contributingArtists { edges { role node { id name } } }
          images { url }
        }
      }
    }
  }
}`;
  /* a smaller version, used if Amazon rejects one of the extra fields */
  const HIST_Q_MIN = `query exportHistoryMin($limit: Float, $cursor: String, $startTime: String, $endTime: String) {
  user {
    id
    recentTrackPlayback(limit: $limit, cursor: $cursor, startTime: $startTime, endTime: $endTime) {
      pageInfo { hasNextPage token }
      edges { playedAt playedDuration device { id name family } node { id title duration artists { id name } album { id title } } }
    }
  }
}`;
  const WHO_Q = 'query who { profile { id name } user { id name } }';
  const PROFILES_Q = 'query profiles { profile { id name } account { groups { edges { node { profiles { edgeCount edges { role node { id name profileType } } } } } } } }';
  const LIKES_Q = 'query likes($limit: Float) { user { id likes: playlists(ids: ["LIKES"]) { edges { node { id lastModifiedDate tracks(first: $limit) { totalCount edges { node { id title artists { id name } } } } } } } } }';
  const INSIGHTS_Q = `query insights {
  user {
    id
    yir: playbackInsights(campaign: YEAR_IN_REVIEW, year: ${CFG.year}) {
      startDate endDate
      tracks(limit: 100) { totalMinutes plays consecutiveDays edges { count countPercentile minutes daysListened node { id __typename ... on Track { title artists { id name } } } } }
      artists(limit: 100) { distinctCount edges { count countPercentile minutes minutesPercentile daysListened node { id __typename ... on Artist { name } } } }
      podcasts { totalMinutes distinctCount edges { count minutes daysListened minutesPercentile node { id __typename ... on PodcastShow { title } } } }
      podcastEpisodes { distinctCount }
    }
    oneYear: playbackInsights(window: "ONE_YEAR") { startDate endDate tracks { totalMinutes plays skips directedPlays } device { activeUniqueDevices } }
    alexa: playbackInsights(campaign: YEAR_IN_REVIEW, year: ${CFG.year}) { tracks(deviceFamily: ALEXA) { totalMinutes } }
  }
}`;
  /* Amazon's summaries for the two years before */
  const PREV_Q = `query previousYears {
  user {
    id
    ${[1, 2].map((k) => `y${CFG.year - k}: playbackInsights(campaign: YEAR_IN_REVIEW, year: ${CFG.year - k}) {
      startDate endDate
      tracks(limit: 50) { totalMinutes plays consecutiveDays edges { count minutes node { id __typename ... on Track { title artists { id name } } } } }
      artists(limit: 50) { distinctCount edges { count minutes minutesPercentile node { id __typename ... on Artist { name } } } }
    }`).join('\n    ')}
  }
}`;
  const STORIES_Q = `query stories {
  user {
    id
    yir: playbackInsights(campaign: YEAR_IN_REVIEW, year: ${CFG.year}) {
      stories { edges { node { id insightType items { edges { node { id primaryText secondaryText } } } } } }
    }
  }
}`;

  /* ---------------- helpers ---------------- */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); /* only used when retrying */
  const nf = (n) => Number(n).toLocaleString('en-GB');
  const iso = (t) => new Date(t).toISOString();
  const pad = (n) => String(n).padStart(2, '0');
  const localJan1 = new Date(CFG.year, 0, 1).getTime();      /* midnight on 1 January where she is */
  const localFeb1 = new Date(CFG.year, 1, 1).getTime();
  /* read a week into December too: plays from before 1 January prove the history reaches that far back */
  const START = localJan1 - 7 * 86400000;
  const toMs = (v) => {
    if (v == null || v === '') return NaN;
    if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
    if (/^\d+$/.test(String(v))) { const n = Number(v); return n < 1e12 ? n * 1000 : n; }
    return Date.parse(v);
  };
  const sizeText = (bytes) => bytes >= 1e6 ? (bytes / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1e3)) + ' KB';
  const devKeyOf = (d) => d.id || d.name || d.family || 'unknown';
  /* Amazon sends no readable device names: the web player's name is null and the iPhone app's
     "name" is just its ID (checked on real plays), so describe the device by its family instead */
  const devLabel = (d) => {
    const id = String(d.id || '');
    const name = String(d.name || '');
    if (name && name !== id && !/^[0-9A-Fa-f-]{16,}$/.test(name)) return name;
    const fam = String(d.family || '');
    const nice = /ios|iphone|ipad/i.test(fam) ? 'iPhone or iPad' : /android/i.test(fam) ? 'Android phone or tablet'
      : /web/i.test(fam) ? 'Web player' : /echo|alexa|knight|doppler|biscuit/i.test(fam) ? 'Echo or Alexa speaker'
      : /fire.?tv|aftv/i.test(fam) ? 'Fire TV' : /sonos/i.test(fam) ? 'Sonos speaker' : /mac/i.test(fam) ? 'Mac app'
      : /windows|pc/i.test(fam) ? 'Windows app' : /car|auto/i.test(fam) ? 'Car'
      : fam ? fam.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim() : 'Unknown device';
    return id ? nice + ' (ID ending ' + id.slice(-5) + ')' : nice;
  };
  class Stop extends Error { constructor(kind, message) { super(message); this.kind = kind; } }
  const fatal = (e) => !!(e && (e.kind === 'auth' || e.kind === 'cancelled')); /* errors that end the run instead of being noted */

  /* ---------------- the box (shadow root + top layer, so Amazon's page can't restyle or cover it) ---------------- */
  function makeBox() {
    if (window.__thingyKeeper) clearInterval(window.__thingyKeeper);
    for (const old of document.querySelectorAll('thingy-box')) { try { old.hidePopover && old.hidePopover(); } catch (e) { /* not open */ } old.remove(); }
    const host = document.createElement('thingy-box');
    host.style.cssText = 'all:initial;display:block;position:fixed;z-index:2147483647;top:16px;right:16px;left:auto;bottom:auto;inset:16px 16px auto auto;margin:0;padding:0;border:0;background:transparent;overflow:visible;width:auto;height:auto;';
    const usePopover = typeof host.showPopover === 'function';
    if (usePopover) host.setAttribute('popover', 'manual');
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = [
      '.card{position:relative;box-sizing:border-box;width:380px;max-width:calc(100vw - 32px);max-height:calc(100vh - 32px);overflow:auto;background:#fff;color:#1b2a55;',
      'border:3px solid #ff48b0;border-radius:18px;padding:18px 20px 16px;font:16px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;',
      'box-shadow:0 14px 44px rgba(0,0,0,.4);text-align:left}',
      '.t{font-weight:800;font-size:21px;line-height:1.2;margin:0 30px 10px 0}',
      'p{margin:0 0 10px}',
      '.warn{background:#fff3e0;border-radius:10px;padding:10px 12px}',
      '.ok{color:#00733a;font-weight:700}',
      '.small{font-size:13px;color:#4b5679}',
      '.bar{height:8px;border-radius:4px;background:#ffe0f1;overflow:hidden;margin:4px 0 12px}',
      '.bar i{display:block;width:40%;height:100%;background:#ff48b0;border-radius:4px;animation:s 1.3s ease-in-out infinite}',
      '@keyframes s{from{transform:translateX(-100%)}to{transform:translateX(260%)}}',
      '@media (prefers-reduced-motion:reduce){.bar i{animation:none;width:100%}}',
      'button{font:inherit;font-weight:700;border-radius:999px;padding:10px 16px;border:2px solid #1b2a55;background:#fff;color:#1b2a55;cursor:pointer;margin:4px 8px 0 0}',
      'button.primary{background:#ff48b0;border-color:#ff48b0;color:#1b2a55}',
      'button.choice{display:block;width:100%;text-align:left;border-radius:12px;margin:0 0 8px;padding:10px 12px;font-weight:600}',
      'button.choice span{display:block;font-weight:400;font-size:13px;color:#4b5679}',
      'button:focus-visible{outline:3px solid #0078bf;outline-offset:2px}',
      '.x{position:absolute;top:8px;right:8px;border:0;background:none;font-size:26px;line-height:1;padding:4px 10px;margin:0;color:#1b2a55}'
    ].join('');
    const card = document.createElement('div');
    card.className = 'card';
    card.setAttribute('role', 'status');
    card.setAttribute('aria-live', 'polite');
    root.append(style, card);
    /* If Amazon has a modal window open, everything outside it is unclickable, so the box goes inside the newest one;
       once that closes, the box moves back. A light check every second keeps that true between messages. */
    let shut = false;
    const topModal = () => { try { const m = document.querySelectorAll(':modal'); return m.length ? m[m.length - 1] : null; } catch (e) { return null; } };
    const attach = () => {
      const want = topModal() || document.documentElement;
      if (host.parentNode !== want) {
        try { host.hidePopover && host.hidePopover(); } catch (e) { /* not open */ }
        want.append(host);
      }
      if (usePopover) { try { if (!host.matches(':popover-open')) host.showPopover(); } catch (e) { /* top layer not available */ } }
    };
    attach();
    window.__thingyKeeper = setInterval(() => { if (shut) return; const want = topModal() || document.documentElement; if (host.parentNode !== want || !host.isConnected) attach(); }, 1000);
    let pending = null;
    const box = {
      attach,
      show({ title, lines = [], progress = false, buttons = [], choices = [], closable = true }) {
        shut = false;
        attach();
        if (progress && !buttons.length && box.onStop) buttons = [{ label: 'Stop', onClick: box.onStop }];
        card.replaceChildren();
        const h = document.createElement('div'); h.className = 't'; h.textContent = title; card.append(h);
        if (progress) { const b = document.createElement('div'); b.className = 'bar'; b.append(document.createElement('i')); card.append(b); }
        for (const l of lines) {
          if (!l) continue;
          const p = document.createElement('p');
          if (typeof l === 'string') p.textContent = l; else { p.textContent = l.text; if (l.cls) p.className = l.cls; }
          card.append(p);
        }
        for (const c of choices) {
          const b = document.createElement('button'); b.type = 'button'; b.className = 'choice'; b.textContent = c.label;
          if (c.sub) { const s = document.createElement('span'); s.textContent = c.sub; b.append(s); }
          b.addEventListener('click', c.onClick);
          card.append(b);
        }
        if (buttons.length) {
          const row = document.createElement('div');
          for (const bt of buttons) {
            const b = document.createElement('button'); b.type = 'button'; b.textContent = bt.label;
            if (bt.primary) b.className = 'primary';
            b.addEventListener('click', bt.onClick);
            row.append(b);
          }
          card.append(row);
        }
        if (closable) {
          const x = document.createElement('button'); x.className = 'x'; x.type = 'button'; x.textContent = '×';
          x.setAttribute('aria-label', 'Close'); x.addEventListener('click', () => { shut = true; if (pending) pending('closed'); try { host.hidePopover && host.hidePopover(); } catch (e) { /* not open */ } host.remove(); });
          card.append(x);
        }
      },
      /* show a question and wait for the answer */
      ask(spec) {
        return new Promise((resolve) => {
          pending = (v) => { pending = null; resolve(v); };
          box.show(Object.assign({}, spec, {
            choices: (spec.choices || []).map((c) => Object.assign({}, c, { onClick: () => pending && pending(c.value) })),
            buttons: (spec.buttons || []).map((b) => Object.assign({}, b, { onClick: () => pending && pending(b.value) }))
          }));
        });
      }
    };
    return box;
  }

  /* ---------------- talking to Amazon Music ---------------- */
  async function timedFetch(url, opts, ms) {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), ms) : null;
    try { return await fetch(url, ctl ? Object.assign({}, opts, { signal: ctl.signal }) : opts); }
    finally { if (timer) clearTimeout(timer); }
  }
  const retryAfterMs = (res, fallback) => {
    const h = res.headers && res.headers.get && res.headers.get('retry-after');
    let ms = NaN;
    if (h && /^\d+$/.test(h.trim())) ms = Number(h) * 1000; else if (h) ms = Date.parse(h) - Date.now();
    return Math.min(Math.max(isFinite(ms) ? ms : fallback, 1000), 90000);
  };

  async function loadConfig() {
    const cu = new URL('/config.json', location.origin);
    cu.searchParams.set('clientApplication', 'hornet');
    cu.searchParams.set('skipToken', 'true');
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const cr = await timedFetch(cu.href, { method: 'POST', credentials: 'include' }, CFG.timeoutMs);
        if (cr.status === 429 || cr.status >= 500) { lastErr = new Error('Amazon Music is busy (' + cr.status + ')'); await sleep(retryAfterMs(cr, 3000 * (attempt + 1))); continue; }
        if (!cr.ok) throw new Error('Amazon Music did not answer (' + cr.status + ')');
        return await cr.json();
      } catch (e) { lastErr = e; await sleep(1500 * (attempt + 1)); }
    }
    throw new Stop('failed', (lastErr && lastErr.message) || 'Amazon Music did not answer');
  }

  let onRetry = () => {}; /* set by run(): shows "still trying" while Amazon is slow */
  function makeGql(cfg, endpoint) {
    let keyIndex = 0;
    return async function gql(operationName, query, variables, opt = {}) {
      const attempts = opt.optional ? 2 : 6;
      let lastErr = null;
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (window.__thingy && window.__thingy.cancelled) throw new Stop('cancelled', 'stopped');
        const h = {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-api-key': KEYS[keyIndex],
          'x-amzn-device-id': cfg.deviceId || '',
          'x-amzn-device-type': cfg.deviceType || '',
          'x-amzn-session-id': cfg.sessionId || '',
          'music-territory': cfg.musicTerritory || ''
        };
        if (cfg.csrf) {
          if (cfg.csrf.token) h['csrf-token'] = String(cfg.csrf.token);
          if (cfg.csrf.ts != null) h['csrf-ts'] = String(cfg.csrf.ts);
          if (cfg.csrf.rnd != null) h['csrf-rnd'] = String(cfg.csrf.rnd);
        }
        let res, json = null;
        try {
          res = await timedFetch(endpoint, { method: 'POST', credentials: 'include', headers: h, body: JSON.stringify({ operationName, query, variables: variables || {} }) },
            opt.optional ? CFG.optionalTimeoutMs : CFG.timeoutMs);
          json = await res.json().catch(() => null);
        } catch (e) {
          lastErr = new Error(e && e.name === 'AbortError' ? 'Amazon took too long to answer' : 'connection problem');
          if (!opt.optional) onRetry(lastErr.message);
          await sleep(1500 * (attempt + 1)); continue;
        }
        if (res.status === 401 || res.status === 403) {
          if (keyIndex < KEYS.length - 1) { keyIndex++; continue; }
          throw new Stop('auth', 'Amazon says you are signed out');
        }
        if (res.status === 429 || res.status >= 500) { lastErr = new Error('Amazon is busy (' + res.status + ')'); if (!opt.optional) onRetry('busy'); await sleep(retryAfterMs(res, 3000 * (attempt + 1))); continue; }
        if (!json) { lastErr = new Error('Amazon sent an unreadable answer (' + res.status + ')'); await sleep(1000); continue; }
        if (opt.needsUser && json.data && json.data.user === null && keyIndex < KEYS.length - 1) { keyIndex++; continue; }
        if (json.errors && json.errors.length && !json.data) {
          throw new Stop('failed', json.errors.map((e) => e.message || e.code || (e.extensions && e.extensions.message)).join('; '));
        }
        return json;
      }
      throw new Stop('failed', (lastErr && lastErr.message) || 'Amazon Music did not answer');
    };
  }

  function normalise(e) {
    const t = toMs(e.playedAt);
    if (!isFinite(t)) return null;
    const n = e.node || {};
    const contrib = ((n.contributingArtists && n.contributingArtists.edges) || [])
      .filter((c) => c && c.node).map((c) => ({ id: c.node.id || null, name: c.node.name || null, role: c.role || null }));
    const artists = (Array.isArray(n.artists) && n.artists.length ? n.artists : contrib).filter(Boolean).map((a) => ({ id: a.id || null, name: a.name || null }));
    const d = e.device || {};
    const ps = n.parentalSettings;
    return {
      t,
      seconds: typeof e.playedDuration === 'number' && isFinite(e.playedDuration) ? e.playedDuration : null, /* seconds, checked on real plays */
      skipped: typeof e.skipped === 'boolean' ? e.skipped : null,
      device: { id: d.id || null, name: d.name || null, family: d.family || null },
      containerId: (e.playParams && e.playParams.containerIds && e.playParams.containerIds[0]) || null,
      track: {
        id: n.id || null, title: n.title || null, duration: typeof n.duration === 'number' ? n.duration : null, isrc: n.isrc || null,
        releaseDate: n.releaseDate || null, popularity: typeof n.popularity === 'number' ? n.popularity : null,
        explicit: ps && typeof ps.hasExplicitLanguage === 'boolean' ? ps.hasExplicitLanguage : null,
        album: n.album ? { id: n.album.id || null, title: n.album.title || null, releaseDate: n.album.releaseDate || null } : null,
        artists, contributors: contrib,
        image: (n.images && n.images[0] && n.images[0].url) || null
      }
    };
  }
  const startOf = (p) => p.t - (p.seconds || 0) * 1000;  /* playedAt is roughly when a play finished */

  /* ---------------- one collection run ---------------- */
  async function run(box) {
    const startedAt = Date.now();
    box.show({ title: 'thingy is starting…', lines: ['Keep this tab open.'], progress: true, closable: false });
    const cfg = await loadConfig();
    if (!cfg.customerId) {
      box.show({ title: 'Please sign in first', lines: ['Sign in to Amazon Music (the Sign in button at the top of this page), then click the thingy bookmark again.'] });
      return null;
    }
    const tld = location.hostname.replace(/^music\.amazon\./, '');
    const gql = makeGql(cfg, 'https://gql.music.amazon.' + tld + '/');
    const warnings = [];
    let found = () => 0;
    onRetry = () => box.show({ title: 'Still trying…', lines: ['Amazon is slow to answer right now. The thingy will keep trying for a minute.', found() ? 'Found ' + nf(found()) + ' plays so far.' : ''], progress: true, closable: false });

    /* whose profile is this, and how many profiles does the plan have */
    let profName = null, profiles = null;
    try {
      const w = await gql('who', WHO_Q, {}, { needsUser: true });
      if (w.data && w.data.user === null) throw new Stop('auth', 'Amazon says you are signed out');
      profName = (w.data && ((w.data.profile && w.data.profile.name) || (w.data.user && w.data.user.name))) || null;
    } catch (e) { if (fatal(e)) throw e; warnings.push('profile name: ' + e.message); }
    try {
      const pj = await gql('profiles', PROFILES_Q, {}, { optional: true });
      const cur = pj.data && pj.data.profile;
      profiles = [];
      for (const g of (pj.data && pj.data.account && pj.data.account.groups && pj.data.account.groups.edges) || []) {
        for (const e of (g && g.node && g.node.profiles && g.node.profiles.edges) || []) {
          /* only roles and types: other family members' names stay out of the file */
          if (e && e.node) profiles.push({ role: e.role || null, type: e.node.profileType || null, isCurrent: !!(cur && e.node.id === cur.id) });
        }
      }
    } catch (e) { warnings.push('profiles: ' + e.message); }
    if (profiles && profiles.length > 1) {
      const answer = await box.ask({ title: 'Quick check', lines: ['Amazon Music is set to the profile “' + (profName || 'unknown') + '” right now. Is that you?'],
        buttons: [{ label: 'Yes, that\'s me', value: 'yes', primary: true }, { label: 'No', value: 'no' }] });
      if (answer === 'closed') return null;
      if (answer !== 'yes') {
        box.show({ title: 'Switch to your profile first', lines: ['Click your picture at the top of Amazon Music, choose your own profile, then click the thingy bookmark again.'] });
        return null;
      }
    }

    const readProblems = [];
    let query = HIST_Q, qName = 'exportHistory';
    async function historyPage(vars) {
      for (let pass = 0; pass < 2; pass++) {
        let j;
        try { j = await gql(qName, query, vars, { needsUser: true }); }
        catch (e) {
          if (fatal(e)) throw e;
          if (query === HIST_Q) { warnings.push('detailed query failed, used the smaller one: ' + e.message); query = HIST_Q_MIN; qName = 'exportHistoryMin'; continue; }
          throw e;
        }
        const data = j.data || {};
        if (data.user === null) throw new Stop('auth', 'Amazon says you are signed out');
        const conn = data.user && data.user.recentTrackPlayback;
        if (j.errors && j.errors.length) warnings.push(...j.errors.slice(0, 3).map((e) => 'history: ' + (e.message || e.code || 'error')));
        if (conn) return conn;
        if (query === HIST_Q) { query = HIST_Q_MIN; qName = 'exportHistoryMin'; continue; }
        return null;
      }
      return null;
    }

    /* does Amazon still have plays from January? (one small request) */
    let januaryCheck = 'unknown';
    try {
      const jj = await gql('exportHistoryMin', HIST_Q_MIN, { limit: 1, cursor: null, startTime: iso(localJan1), endTime: iso(localFeb1) }, { needsUser: true });
      if (jj.data && jj.data.user === null) throw new Stop('auth', 'Amazon says you are signed out');
      const jc = jj.data && jj.data.user && jj.data.user.recentTrackPlayback;
      januaryCheck = jc ? ((jc.edges || []).filter(Boolean).length ? 'plays found' : 'no plays found') : 'could not check';
    } catch (e) { if (fatal(e)) throw e; januaryCheck = 'could not check'; }

    /* read Song History, newest first (no timers on this path, so a hidden tab doesn't slow it down) */
    const plays = [];
    const seen = new Set();
    let oldest = Infinity, newest = -Infinity;
    const add = (edges) => {
      let n = 0;
      for (const e of edges || []) {
        const p = e && normalise(e);
        if (!p) continue;
        const k = p.t + '|' + (p.track.id || p.track.title) + '|' + devKeyOf(p.device);
        if (seen.has(k)) continue;
        seen.add(k); plays.push(p); n++;
        if (p.t < oldest) oldest = p.t;
        if (p.t > newest) newest = p.t;
      }
      return n;
    };
    found = () => plays.length;
    let connectionDown = false;
    const progress = () => box.show({ title: 'thingy is collecting…', lines: ['Found ' + nf(plays.length) + ' plays so far.', 'Keep this tab open. If you listen a lot this can take a few minutes.'], progress: true, closable: false });
    progress();
    const main = { stop: '', pages: 0, advertisedMore: false };
    let cursor = null, stale = 0;
    for (;;) {
      if (main.pages >= CFG.maxPages) { main.stop = 'page-budget'; main.advertisedMore = true; break; }
      let conn;
      try { conn = await historyPage({ limit: CFG.pageSize, cursor, startTime: null, endTime: null }); }
      catch (e) {
        if (fatal(e) || main.pages === 0) throw e;
        readProblems.push('reading stopped: ' + e.message); main.stop = 'error'; connectionDown = true; break;
      }
      if (!conn) { main.stop = 'no-data-returned'; if (main.pages === 0) readProblems.push('Amazon returned no history list'); break; }
      main.pages++;
      const edges = (conn.edges || []).filter(Boolean);
      stale = add(edges) ? 0 : stale + 1;
      if (main.pages % 3 === 1) progress();
      const more = !!(conn.pageInfo && conn.pageInfo.hasNextPage);
      const next = more ? conn.pageInfo.token : null;
      if (!edges.length) { main.stop = more ? 'empty-page-with-more' : 'end-of-history'; main.advertisedMore = more; break; }
      if (stale >= 3) { main.stop = 'pages-repeating'; main.advertisedMore = more; break; }
      if (!more) { main.stop = 'end-of-history'; break; }
      if (!next) { main.stop = 'missing-cursor'; main.advertisedMore = true; break; }
      if (next === cursor) { main.stop = 'cursor-repeated'; main.advertisedMore = true; break; }
      if (oldest < START) { main.stop = 'passed-start-of-year'; break; }
      cursor = next;
    }

    /* if reading stopped before 1 January, ask for those dates directly (ISO dates, both ends) */
    let windowPass = null;
    if (!connectionDown && main.stop !== 'passed-start-of-year' && !(plays.length && oldest < START)) {
      windowPass = { stop: '', pages: 0 };
      const endT = isFinite(oldest) ? oldest : Date.now(); /* inclusive: the boundary is read again and duplicates dropped */
      let c = null, wstale = 0;
      for (;;) {
        if (windowPass.pages >= CFG.maxPages) { windowPass.stop = 'page-budget'; break; }
        let conn;
        try { conn = await historyPage({ limit: CFG.pageSize, cursor: c, startTime: iso(START), endTime: iso(endT) }); }
        catch (e) { if (fatal(e)) throw e; readProblems.push('reading older dates stopped: ' + e.message); windowPass.stop = 'error'; connectionDown = true; break; }
        if (!conn) { windowPass.stop = 'no-data-returned'; break; }
        windowPass.pages++;
        const raw = (conn.edges || []).filter(Boolean);
        wstale = add(raw.filter((e) => toMs(e.playedAt) <= endT)) ? 0 : wstale + 1;
        if (windowPass.pages % 3 === 1) progress();
        const more = !!(conn.pageInfo && conn.pageInfo.hasNextPage);
        const next = more ? conn.pageInfo.token : null;
        if (!raw.length) { windowPass.stop = more ? 'empty-page-with-more' : 'end-of-window'; break; }
        if (wstale >= 3) { windowPass.stop = 'pages-repeating'; break; }
        if (!more) { windowPass.stop = 'end-of-window'; break; }
        if (!next || next === c) { windowPass.stop = 'cursor-problem'; break; }
        c = next;
      }
    }

    /* does what we got hang together? */
    plays.sort((a, b) => b.t - a.t);
    const reachedStart = plays.some((p) => p.t < localJan1);
    const haveJanuary = plays.some((p) => { const s = startOf(p); return s >= localJan1 && s < localFeb1; });
    const olderDatesCovered = !!(windowPass && windowPass.stop === 'end-of-window');
    if (!['end-of-history', 'passed-start-of-year', 'error'].includes(main.stop) && !reachedStart && !olderDatesCovered) readProblems.push('reading stopped early (' + main.stop + ')');
    if (windowPass && !['end-of-window', 'error'].includes(windowPass.stop)) readProblems.push('reading older dates stopped early (' + windowPass.stop + ')');
    if (januaryCheck === 'plays found' && !haveJanuary && !reachedStart) readProblems.push('Amazon has January plays that were not collected');

    box.show({ title: 'thingy is nearly done…', lines: ['Found ' + nf(plays.length) + ' plays. Adding a few extra details.'], progress: true, closable: false });

    /* extras: Amazon's own summaries, liked songs, artist photos (each optional; skipped if the connection is down) */
    let insights = null, previousYears = null, likes = null;
    const extra = async (name, fn) => { if (connectionDown) return; try { await fn(); } catch (e) { if (fatal(e)) throw e; warnings.push(name + ': ' + e.message); if (/connection|too long/.test(e.message)) connectionDown = true; } };
    await extra('insights', async () => { const ij = await gql('insights', INSIGHTS_Q, {}, { optional: true }); insights = ij.data ? ij.data.user : null; if (ij.errors) warnings.push(...ij.errors.slice(0, 3).map((e) => 'insights: ' + (e.message || e.code))); });
    await extra('stories', async () => { const sj = await gql('stories', STORIES_Q, {}, { optional: true }); const st = sj.data && sj.data.user && sj.data.user.yir && sj.data.user.yir.stories; if (st) { insights = insights || {}; insights.stories = st; } });
    await extra('previous years', async () => {
      const pj = await gql('previousYears', PREV_Q, {}, { optional: true });
      if (pj.data && pj.data.user) { previousYears = {}; for (const k of [1, 2]) previousYears[CFG.year - k] = pj.data.user['y' + (CFG.year - k)] || null; }
    });
    await extra('likes', async () => {
      const lj = await gql('likes', LIKES_Q, { limit: 1000 }, { optional: true });
      const ln = lj.data && lj.data.user && lj.data.user.likes && lj.data.user.likes.edges && lj.data.user.likes.edges[0] && lj.data.user.likes.edges[0].node;
      if (ln && ln.tracks) likes = { totalCount: ln.tracks.totalCount, lastModified: ln.lastModifiedDate || null,
        tracks: (ln.tracks.edges || []).filter((e) => e && e.node).map((e) => ({ id: e.node.id, title: e.node.title, artists: (e.node.artists || []).map((a) => a && a.name).filter(Boolean) })) };
    });
    const inYear = () => plays.filter((p) => new Date(startOf(p)).getFullYear() === CFG.year);
    const artistSecs = {};
    for (const p of inYear()) { const a = p.track.artists[0]; if (a && a.id) artistSecs[a.id] = (artistSecs[a.id] || 0) + (p.seconds || 0); }
    const topIds = Object.entries(artistSecs).sort((a, b) => b[1] - a[1]).slice(0, 15).map((x) => x[0]).filter((id) => /^[A-Za-z0-9]{6,20}$/.test(id));
    const artists = {};
    if (topIds.length && !connectionDown) {
      try {
        const aq = 'query topArtists { ' + topIds.map((id, i) => 'a' + i + ': artist(id: "' + id + '") { id name followerCount images { url } }').join(' ') + ' }';
        const aj = await gql('topArtists', aq, {}, { optional: true });
        for (let i = 0; i < topIds.length; i++) {
          const a = aj.data && aj.data['a' + i];
          /* keyed by the ID the songs use: Amazon answers with a different "canonical" artist ID */
          if (a) artists[topIds[i]] = { name: a.name || null, canonicalId: a.id || null, followers: typeof a.followerCount === 'number' ? a.followerCount : null, image: (a.images && a.images[0] && a.images[0].url) || null };
        }
      } catch (e) { if (fatal(e)) throw e; warnings.push('artists: ' + e.message); }
    }

    /* everything needed to build the file, plus a way to pick up a song that has only just finished */
    return {
      cfg, profName, profiles, plays, januaryCheck, readProblems, warnings, main, windowPass, insights, previousYears, likes, artists, startedAt,
      reachedStart: () => plays.some((p) => p.t < localJan1),
      async refreshNewest() {
        const conn = await historyPage({ limit: 20, cursor: null, startTime: null, endTime: null });
        const n = conn ? add((conn.edges || []).filter(Boolean)) : 0;
        plays.sort((a, b) => b.t - a.t);
        return n;
      },
      oldest: () => oldest, newest: () => newest, inYear
    };
  }

  function recentCandidates(r) {
    const now = Date.now(), out = [], seenKeys = new Set();
    for (const p of r.plays) {
      if (now - p.t > CFG.recentMinutes * 60000) break;
      const thisComputer = !!(p.device.id && r.cfg.deviceId && String(p.device.id) === String(r.cfg.deviceId));
      const key = devKeyOf(p.device) + '|' + (p.track.id || p.track.title);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      out.push({ deviceKey: devKeyOf(p.device), device: thisComputer ? 'This computer' : devLabel(p.device), family: p.device.family, thisBrowser: thisComputer,
        song: p.track.title, artist: (p.track.artists[0] || {}).name || null, playedAt: iso(p.t), minutesAgo: Math.max(0, Math.round((now - p.t) / 60000)) });
      if (out.length >= 4) break;
    }
    return out;
  }

  function buildFile(r, marker) {
    const now = Date.now();
    const devices = {}, tracks = {}, rows = [];
    const merge = (into, from) => { for (const k of Object.keys(from)) if ((into[k] == null || (Array.isArray(into[k]) && !into[k].length)) && from[k] != null) into[k] = from[k]; };
    for (const p of r.plays) {
      const d = p.device; const dk = devKeyOf(d);
      if (!devices[dk]) devices[dk] = { id: d.id, name: d.name, family: d.family, label: devLabel(d), thisBrowser: !!(d.id && r.cfg.deviceId && String(d.id) === String(r.cfg.deviceId)) };
      const tk = p.track.id || ('t:' + (p.track.title || '') + '|' + ((p.track.artists[0] || {}).name || ''));
      const tr = Object.assign({}, p.track); delete tr.id;
      if (!tracks[tk]) tracks[tk] = tr;
      else { merge(tracks[tk], tr); if (tracks[tk].album && tr.album) merge(tracks[tk].album, tr.album); }
      rows.push([p.t, tk, p.seconds, dk, p.containerId, p.skipped == null ? null : (p.skipped ? 1 : 0)]);
    }
    const inYear = r.inYear();
    const per = {};
    for (const p of inYear) { /* newest first, so the first play seen per device is its latest */
      const d = p.device; const dk = devKeyOf(d);
      if (!per[dk]) per[dk] = { device: devLabel(d), key: dk, id: d.id, name: d.name, family: d.family, plays: 0, seconds: 0, first: p.t, last: p.t,
        lastSong: { title: p.track.title, artist: (p.track.artists[0] || {}).name || null, at: iso(p.t) }, artists: {} };
      const x = per[dk];
      x.plays++; x.first = Math.min(x.first, p.t); x.last = Math.max(x.last, p.t);
      x.seconds += p.seconds || 0;
      const an = (p.track.artists[0] || {}).name;
      if (an) x.artists[an] = (x.artists[an] || 0) + (p.seconds || 0);
    }
    const devicesInYear = Object.values(per).sort((a, b) => b.seconds - a.seconds || b.plays - a.plays).map((x) => ({
      device: x.device, key: x.key, id: x.id, name: x.name, family: x.family, plays: x.plays, minutes: Math.round(x.seconds / 60),
      firstUsed: iso(x.first), lastUsed: iso(x.last), lastSong: x.lastSong,
      topArtists: Object.entries(x.artists).sort((a, b) => b[1] - a[1]).slice(0, 3).map((y) => y[0]) }));
    const recentDevices = [];
    for (const p of r.plays) {
      if (now - p.t > CFG.recentMinutes * 60000) break;
      const d = p.device; const dk = devKeyOf(d);
      if (recentDevices.some((x) => x.key === dk)) continue;
      recentDevices.push({ key: dk, device: devLabel(d), id: d.id, family: d.family, name: d.name, song: p.track.title, artist: (p.track.artists[0] || {}).name || null,
        playedAt: iso(p.t), minutesAgo: Math.max(0, Math.round((now - p.t) / 60000)), thisBrowser: !!(d.id && r.cfg.deviceId && String(d.id) === String(r.cfg.deviceId)) });
    }
    const oldest = r.oldest(), newest = r.newest();
    const out = {
      format: 'amazon-music-history-export',
      version: FORMAT_VERSION,
      meta: {
        exportedAt: iso(now),
        secondsTaken: Math.round((now - r.startedAt) / 1000),
        site: location.origin,
        territory: r.cfg.musicTerritory || null,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        thisBrowserDeviceId: r.cfg.deviceId || null,
        profile: { name: r.profName },
        profiles: r.profiles,
        marker,
        playColumns: ['playedAt_ms', 'trackKey', 'playedSeconds', 'deviceKey', 'containerId', 'skipped'],
        notes: {
          playedAt: 'epoch milliseconds, UTC; roughly when the play finished (start = playedAt - playedSeconds)',
          playedSeconds: 'seconds actually listened; plays shorter than about 30 seconds are not in Amazon\'s history at all',
          skipped: 'Amazon\'s skip flag; always 0 in testing, so not reliable',
          trackDuration: 'seconds',
          releaseDate: 'song release date from Amazon (album.releaseDate for the album)',
          popularity: 'Amazon popularity score for the song (a fraction between 0 and 1 in testing)',
          artists: 'photo and follower count for the 15 most-listened artists of the year, keyed by the artist ID the songs use',
          marker: 'the song she said she had just played on her phone, which identifies her phone in devices',
          year: 'years and dates are local to timeZone and use each play\'s start time'
        },
        coverage: {
          year: CFG.year,
          complete: r.readProblems.length === 0,
          problems: r.readProblems,
          newest: isFinite(newest) ? iso(newest) : null,
          oldest: isFinite(oldest) ? iso(oldest) : null,
          reachedStartOfYear: r.reachedStart(),
          januaryCheck: r.januaryCheck,
          askedFrom: iso(START),
          main: r.main,
          olderDates: r.windowPass,
          playsFetched: r.plays.length,
          playsInYear: inYear.length
        },
        devicesInYear,
        recentDevices,
        likes: r.likes,
        insights: r.insights,
        previousYears: r.previousYears,
        errors: r.warnings
      },
      devices,
      tracks,
      artists: r.artists,
      plays: rows
    };
    return { out, text: JSON.stringify(out) };
  }

  function save(text, name) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url; a.download = name; a.rel = 'noopener'; a.style.display = 'none';
    document.documentElement.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 120000);
  }

  async function flow(box) {
    const r = await run(box);
    if (!r) return;
    if (r.readProblems.length) {
      const answer = await box.ask({ title: 'Only part of your history came through', lines: [
        'Amazon handed over ' + nf(r.plays.length) + ' plays, but it looks like some are missing. This is usually a hiccup on Amazon\'s side.',
        'Please press Try again. If it keeps happening, save what it found and send me that.'],
        buttons: [{ label: 'Try again', value: 'retry', primary: true }, { label: 'Save what it found', value: 'save' }] });
      if (answer === 'retry') return flow(box);
      if (answer !== 'save') return;
    } else if (!r.plays.length) {
      box.show({ title: 'No listening found', lines: ['Amazon has no listening history for ' + (r.profName ? 'the profile “' + r.profName + '”' : 'this profile') + '.',
        'If you have more than one profile, click your picture at the top of Amazon Music, switch to yours, and click the thingy bookmark again.'] });
      return;
    }

    /* which device is her phone? ask, rather than guess */
    let marker = { answer: 'no-recent-plays' };
    for (let checks = 0; checks < 6; checks++) {
      const cands = recentCandidates(r);
      let answer;
      if (cands.length) {
        answer = await box.ask({ title: 'One quick question', lines: ['Which song did you just play on your phone?'],
          choices: cands.map((c, i) => ({ label: '“' + (c.song || 'Unknown song') + '”' + (c.artist ? ' by ' + c.artist : ''), sub: c.device + ', ' + (c.minutesAgo ? c.minutesAgo + ' min ago' : 'just now'), value: 'pick:' + i })),
          buttons: [{ label: 'None of these', value: 'none' }, { label: 'Check again', value: 'check' }] });
      } else {
        answer = await box.ask({ title: 'One quick question', lines: ['It hasn\'t spotted a song from your phone yet.',
          'If you just played one, skip to the next song on your phone (Amazon only notes a song once it stops), wait a few seconds, then press Check again.'],
          buttons: [{ label: 'Check again', value: 'check', primary: true }, { label: 'Skip this', value: 'skip' }] });
      }
      if (answer === 'check') {
        box.show({ title: 'Checking…', lines: [], progress: true, closable: false });
        try { await r.refreshNewest(); } catch (e) { if (fatal(e)) throw e; r.warnings.push('check again: ' + e.message); }
        continue;
      }
      if (answer === 'closed') return;
      if (String(answer).startsWith('pick:')) { const c = cands[Number(String(answer).slice(5))]; marker = Object.assign({ answer: 'picked' }, c); }
      else marker = { answer: answer === 'none' ? 'none-of-these' : answer === 'skip' ? 'skipped' : String(answer), shown: cands };
      break;
    }

    const { out, text } = buildFile(r, marker);
    const d = new Date();
    const name = 'thingy-results-' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.json';
    const bytes = new Blob([text]).size;
    const ready = await box.ask({ title: 'Your file is ready', lines: [
      out.meta.coverage.complete ? 'It has ' + nf(out.plays.length) + ' plays (' + sizeText(bytes) + ').' : { text: 'It has ' + nf(out.plays.length) + ' plays (' + sizeText(bytes) + '), but some may be missing.', cls: 'warn' },
      'Press Save my file to put it in your Downloads folder.'],
      buttons: [{ label: 'Save my file', value: 'save', primary: true }] });
    if (ready !== 'save') return;
    save(text, name);
    const shareable = (() => { try { const f = new File([text], name, { type: 'application/json' }); return navigator.canShare && navigator.canShare({ files: [f] }) ? f : null; } catch (e) { return null; } })();
    const savedLines = [
      'Your browser should now be saving “' + name + '” (' + sizeText(bytes) + ') to your Downloads folder. If it asks, choose Allow or Save.',
      { text: 'Last step: send that file to me (on WhatsApp, Messages or email, attach it as a file). Then you can close this box.', cls: '' }
    ];
    const showSaved = (extra) => box.show({ title: 'Saved!', lines: extra ? savedLines.concat([extra]) : savedLines, buttons: [
      ...(shareable ? [{ label: 'Send it now', primary: true, onClick: () => { navigator.share({ files: [shareable], title: 'thingy results' }).catch((e) => { if (!e || e.name !== 'AbortError') showSaved({ text: 'Sharing didn\'t work here. Attach the file from your Downloads folder instead.', cls: 'warn' }); }); } }] : []),
      { label: 'Save it again', onClick: () => save(text, name) }] });
    showSaved();
    console.log('[thingy] saved', out.meta.coverage);
  }

  async function start() {
    const state = window.__thingy = { busy: true, cancelled: false, focus: () => {} };
    const box = makeBox();
    state.focus = () => box.attach();
    box.onStop = () => { state.cancelled = true; box.show({ title: 'Stopping…', lines: ['You can close this box. Click the thingy bookmark again whenever you like.'] }); };
    try { await flow(box); }
    catch (err) {
      console.error('[thingy]', err);
      if (err && err.kind === 'cancelled') {
        box.show({ title: 'Stopped', lines: ['Nothing was saved. Click the thingy bookmark again whenever you like.'] });
      } else if (err && err.kind === 'auth') {
        box.show({ title: 'Please sign in again', lines: ['Amazon signed you out while the thingy was reading. Refresh this page, sign in if it asks, then click the thingy bookmark again.'] });
      } else {
        box.show({ title: 'Oops, something went wrong', lines: [String(err && err.message ? err.message : err),
          'Please press Try again. If it keeps happening, take a screenshot of this box and send it to me.'],
          buttons: [{ label: 'Try again', primary: true, onClick: () => { if (!state.busy) start(); } }] });
      }
    } finally { state.busy = false; }
  }
  start();
})();
