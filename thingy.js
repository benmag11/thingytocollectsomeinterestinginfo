/*
 * thingy: saves your Amazon Music listening history into one file. Read-only.
 *
 * Use it as a bookmark while Amazon Music (music.amazon.co.uk) is open and you
 * are signed in. It reads the same Song History that Amazon Music's own website
 * shows, using the sign-in you already have, and saves "thingy-results.json"
 * to your Downloads folder. It changes nothing in your account and sends
 * nothing anywhere: you send the file yourself.
 */
(() => {
  'use strict';
  const CFG = {
    year: 2026,
    pageSize: 60,          /* Amazon's documented maximum for this list */
    maxPages: 5000,
    recentMinutes: 20,     /* "the song you just played" window */
    fileName: 'thingy-results.json'
  };
  const FORMAT_VERSION = 3;
  const KEYS = [
    'amzn1.application.e1dc16675f9f4c78b31927d5bfd5c229', /* the web player's own key when signed in */
    'amzn1.application.4ff5579ca2e3407aba989a1f5dbdaf69'  /* alternative web key */
  ];

  /* ---------------- Amazon Music queries (all checked against the live service) ---------------- */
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
  /* smaller fallback in case Amazon changes or breaks one of the extra fields */
  const HIST_Q_MIN = `query exportHistoryMin($limit: Float, $cursor: String, $startTime: String, $endTime: String) {
  user {
    id
    recentTrackPlayback(limit: $limit, cursor: $cursor, startTime: $startTime, endTime: $endTime) {
      pageInfo { hasNextPage token }
      edges { playedAt playedDuration device { id name family } node { id title duration artists { id name } album { id title } } }
    }
  }
}`;
  const WHO_Q = 'query who { profile { id name } user { id name handle } }';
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
  /* Amazon's summaries for the two previous years (for a "time machine" comparison) */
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
  const START = Date.UTC(CFG.year, 0, 1) - 14 * 3600 * 1000; /* covers New Year in every time zone */
  const nf = (n) => Number(n).toLocaleString('en-GB');
  const toMs = (v) => {
    if (v == null || v === '') return NaN;
    if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
    if (/^\d+$/.test(String(v))) { const n = Number(v); return n < 1e12 ? n * 1000 : n; }
    return Date.parse(v);
  };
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

  /* ---------------- the little box (in a shadow root so Amazon's styles can't change it) ---------------- */
  function makeBox() {
    for (const old of document.querySelectorAll('thingy-box')) old.remove();
    /* its own element name, so page rules like "div { display: none }" can't touch it */
    const host = document.createElement('thingy-box');
    host.style.cssText = 'all:initial;display:block;position:fixed;z-index:2147483647;top:16px;right:16px;';
    const root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    const style = document.createElement('style');
    style.textContent = [
      '.card{position:relative;box-sizing:border-box;width:360px;max-width:calc(100vw - 32px);max-height:calc(100vh - 32px);overflow:auto;background:#fff;color:#1b2a55;',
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
      'button.primary{background:#ff48b0;border-color:#ff48b0;color:#fff}',
      'button:focus-visible{outline:3px solid #0078bf;outline-offset:2px}',
      '.x{position:absolute;top:8px;right:8px;border:0;background:none;font-size:26px;line-height:1;padding:4px 10px;margin:0;color:#1b2a55}'
    ].join('');
    const card = document.createElement('div');
    card.className = 'card';
    card.setAttribute('role', 'status');
    card.setAttribute('aria-live', 'polite');
    root.append(style, card);
    (document.body || document.documentElement).append(host);
    return {
      show({ title, lines = [], progress = false, buttons = [], closable = true }) {
        card.replaceChildren();
        const h = document.createElement('div'); h.className = 't'; h.textContent = title; card.append(h);
        if (progress) { const b = document.createElement('div'); b.className = 'bar'; b.append(document.createElement('i')); card.append(b); }
        for (const l of lines) {
          if (!l) continue;
          const p = document.createElement('p');
          if (typeof l === 'string') p.textContent = l; else { p.textContent = l.text; if (l.cls) p.className = l.cls; }
          card.append(p);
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
          x.setAttribute('aria-label', 'Close'); x.addEventListener('click', () => host.remove());
          card.append(x);
        }
      }
    };
  }

  /* ---------------- talking to Amazon Music ---------------- */
  async function loadConfig() {
    const cu = new URL('/config.json', location.origin);
    cu.searchParams.set('clientApplication', 'hornet');
    cu.searchParams.set('skipToken', 'true');
    const cr = await fetch(cu.href, { method: 'POST', credentials: 'include' });
    if (!cr.ok) throw new Error('Amazon Music did not answer (' + cr.status + ')');
    return cr.json();
  }

  function makeGql(cfg, endpoint) {
    let keyIndex = 0;
    return async function gql(operationName, query, variables) {
      let lastErr = null;
      for (let attempt = 0; attempt < 6; attempt++) {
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
          res = await fetch(endpoint, { method: 'POST', credentials: 'include', headers: h, body: JSON.stringify({ operationName, query, variables: variables || {} }) });
          json = await res.json().catch(() => null);
        } catch (e) {
          lastErr = e; await sleep(1500 * (attempt + 1)); continue;
        }
        const authFail = res.status === 401 || res.status === 403 || (json && json.data && json.data.user === null && operationName !== 'who' && operationName !== 'profiles');
        if (authFail && keyIndex < KEYS.length - 1) { keyIndex++; continue; }
        if (res.status === 429 || res.status >= 500) { lastErr = new Error('Amazon is busy (' + res.status + ')'); await sleep(3000 * (attempt + 1)); continue; }
        if (!json) { lastErr = new Error('Amazon sent an unreadable answer (' + res.status + ')'); await sleep(1000); continue; }
        if (json.errors && json.errors.length && !json.data) {
          throw new Error(json.errors.map((e) => e.message || e.code || (e.extensions && e.extensions.message)).join('; '));
        }
        return json;
      }
      throw lastErr || new Error('Amazon Music did not answer');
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
    return {
      t,
      playedDuration: typeof e.playedDuration === 'number' ? e.playedDuration : null,
      skipped: e.skipped == null ? null : !!e.skipped,
      device: { id: d.id || null, name: d.name || null, family: d.family || null },
      containerId: (e.playParams && e.playParams.containerIds && e.playParams.containerIds[0]) || null,
      track: {
        id: n.id || null, title: n.title || null, duration: typeof n.duration === 'number' ? n.duration : null, isrc: n.isrc || null,
        releaseDate: n.releaseDate || null, popularity: typeof n.popularity === 'number' ? n.popularity : null,
        explicit: n.parentalSettings ? !!n.parentalSettings.hasExplicitLanguage : null,
        album: n.album ? { id: n.album.id || null, title: n.album.title || null, releaseDate: n.album.releaseDate || null } : null,
        artists, contributors: contrib,
        image: (n.images && n.images[0] && n.images[0].url) || null
      }
    };
  }

  /* ---------------- main ---------------- */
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
    const errors = [];

    /* whose profile, and who else is on the plan */
    let who = null, profiles = null;
    try { who = (await gql('who', WHO_Q, {})).data; } catch (e) { errors.push('who: ' + e.message); }
    try {
      const pj = await gql('profiles', PROFILES_Q, {});
      const cur = pj.data && pj.data.profile;
      profiles = [];
      for (const g of (pj.data && pj.data.account && pj.data.account.groups && pj.data.account.groups.edges) || []) {
        for (const e of (g && g.node && g.node.profiles && g.node.profiles.edges) || []) {
          if (e && e.node) profiles.push({ name: e.node.name || null, role: e.role || null, type: e.node.profileType || null, isCurrent: !!(cur && e.node.id === cur.id) });
        }
      }
    } catch (e) { errors.push('profiles: ' + e.message); }
    const profName = (who && ((who.profile && who.profile.name) || (who.user && who.user.name))) || null;

    /* does Amazon still have plays from January? (one small request) */
    let januaryCheck = 'unknown';
    try {
      const jj = await gql('exportHistoryMin', HIST_Q_MIN, { limit: 1, cursor: null, startTime: new Date(Date.UTC(CFG.year, 0, 1)).toISOString(), endTime: new Date(Date.UTC(CFG.year, 1, 1)).toISOString() });
      const jc = jj.data && jj.data.user && jj.data.user.recentTrackPlayback;
      januaryCheck = jc ? (jc.edges && jc.edges.length ? 'plays found' : 'no plays found') : 'could not check';
    } catch (e) { januaryCheck = 'could not check'; }

    /* page through Song History, newest first (no timers here, so a hidden tab doesn't slow it down) */
    const plays = [];
    const seen = new Set();
    let query = HIST_Q, qName = 'exportHistory';
    let cursor = null, pages = 0, stop = '', oldest = Infinity, newest = -Infinity, stale = 0;
    const add = (edges) => {
      let n = 0;
      for (const e of edges || []) {
        const p = e && normalise(e);
        if (!p) continue;
        const k = p.t + '|' + (p.track.id || p.track.title);
        if (seen.has(k)) continue;
        seen.add(k); plays.push(p); n++;
        if (p.t < oldest) oldest = p.t;
        if (p.t > newest) newest = p.t;
      }
      return n;
    };
    const progress = () => box.show({ title: 'thingy is collecting…', lines: ['Found ' + nf(plays.length) + ' songs so far.', 'Keep this tab open. It usually takes a minute or two.'], progress: true, closable: false });
    progress();
    while (pages < CFG.maxPages) {
      let j;
      try {
        j = await gql(qName, query, { limit: CFG.pageSize, cursor, startTime: null, endTime: null });
      } catch (e) {
        if (query === HIST_Q && pages === 0) { errors.push('full query failed: ' + e.message); query = HIST_Q_MIN; qName = 'exportHistoryMin'; continue; }
        throw e;
      }
      if (j.errors) errors.push(...j.errors.map((e) => e.message || e.code).slice(0, 3));
      const conn = j.data && j.data.user && j.data.user.recentTrackPlayback;
      if (!conn) { stop = pages === 0 ? 'no-history-returned' : 'no-more-data'; break; }
      pages++;
      const edges = conn.edges || [];
      stale = add(edges) ? 0 : stale + 1;
      if (pages % 3 === 1) progress();
      const next = conn.pageInfo && conn.pageInfo.hasNextPage ? conn.pageInfo.token : null;
      if (!edges.length) { stop = 'empty-page'; break; }
      if (stale >= 3) { stop = 'pages-repeating'; break; }
      if (!next) { stop = 'end-of-history'; break; }
      if (next === cursor) { stop = 'cursor-repeated'; break; }
      if (oldest < START) { stop = 'passed-start-of-year'; break; }
      cursor = next;
    }

    /* if paging stopped before 1 January, ask for the older dates directly (Amazon wants ISO dates, both ends) */
    let windowNote = null;
    if (stop !== 'passed-start-of-year' && isFinite(oldest) && oldest > START) {
      const before = plays.length;
      const endT = oldest - 1;
      let c = null, wp = 0;
      while (wp < CFG.maxPages) {
        let j;
        try { j = await gql(qName, query, { limit: CFG.pageSize, cursor: c, startTime: new Date(START).toISOString(), endTime: new Date(endT).toISOString() }); }
        catch (e) { errors.push('date window: ' + e.message); break; }
        const conn = j.data && j.data.user && j.data.user.recentTrackPlayback;
        if (!conn || !(conn.edges || []).length) break;
        const older = conn.edges.filter((e) => toMs(e.playedAt) <= endT);
        if (!older.length || !add(older)) break;
        wp++;
        if (wp % 3 === 1) progress();
        const next = conn.pageInfo && conn.pageInfo.hasNextPage ? conn.pageInfo.token : null;
        if (!next || next === c) break;
        c = next;
      }
      if (plays.length > before) windowNote = 'older plays found by asking for dates directly';
    }

    box.show({ title: 'thingy is nearly done…', lines: ['Found ' + nf(plays.length) + ' songs. Adding a few extra details.'], progress: true, closable: false });

    /* Amazon's own year summary for this profile, its story cards, and liked songs */
    let insights = null;
    try {
      const ij = await gql('insights', INSIGHTS_Q, {});
      insights = ij.data ? ij.data.user : null;
      if (ij.errors) errors.push(...ij.errors.map((e) => 'insights: ' + (e.message || e.code)).slice(0, 3));
    } catch (e) { errors.push('insights: ' + e.message); }
    try {
      const sj = await gql('stories', STORIES_Q, {});
      const st = sj.data && sj.data.user && sj.data.user.yir && sj.data.user.yir.stories;
      if (st) { insights = insights || {}; insights.stories = st; }
    } catch (e) { errors.push('stories: ' + e.message); }
    let previousYears = null;
    try {
      const pj = await gql('previousYears', PREV_Q, {});
      if (pj.data && pj.data.user) { previousYears = {}; for (const k of [1, 2]) previousYears[CFG.year - k] = pj.data.user['y' + (CFG.year - k)] || null; }
    } catch (e) { errors.push('previous years: ' + e.message); }
    let likes = null;
    try {
      const lj = await gql('likes', LIKES_Q, { limit: 1000 });
      const ln = lj.data && lj.data.user && lj.data.user.likes && lj.data.user.likes.edges && lj.data.user.likes.edges[0] && lj.data.user.likes.edges[0].node;
      if (ln && ln.tracks) likes = { totalCount: ln.tracks.totalCount, lastModified: ln.lastModifiedDate || null,
        tracks: (ln.tracks.edges || []).filter((e) => e && e.node).map((e) => ({ id: e.node.id, title: e.node.title, artists: (e.node.artists || []).map((a) => a && a.name).filter(Boolean) })) };
    } catch (e) { errors.push('likes: ' + e.message); }

    /* ---------- build the file: one compact JSON ---------- */
    plays.sort((a, b) => b.t - a.t);
    const pds = plays.map((p) => p.playedDuration).filter((x) => typeof x === 'number' && x > 0).sort((a, b) => a - b);
    const pdDiv = pds.length && pds[pds.length >> 1] > 3000 ? 1000 : 1; /* seconds on real plays; guard against milliseconds */
    const devices = {}, tracks = {}, rows = [];
    for (const p of plays) {
      const d = p.device;
      const dk = d.id || d.name || d.family || 'unknown';
      if (!devices[dk]) devices[dk] = { id: d.id, name: d.name, family: d.family, label: devLabel(d), thisBrowser: !!(d.id && cfg.deviceId && String(d.id) === String(cfg.deviceId)) };
      const tk = p.track.id || ('t:' + (p.track.title || '') + '|' + ((p.track.artists[0] || {}).name || ''));
      if (!tracks[tk]) { const tr = Object.assign({}, p.track); delete tr.id; tracks[tk] = tr; }
      rows.push([p.t, tk, p.playedDuration == null ? null : p.playedDuration / pdDiv, dk, p.containerId, p.skipped == null ? null : (p.skipped ? 1 : 0)]);
    }
    const inYear = plays.filter((p) => new Date(p.t).getFullYear() === CFG.year);
    const reachedStart = plays.some((p) => p.t < Date.UTC(CFG.year, 0, 1)) || stop === 'passed-start-of-year';
    const per = {};
    for (const p of inYear) { /* newest first, so the first play seen per device is its latest */
      const d = p.device; const dk = d.id || d.name || d.family || 'unknown';
      if (!per[dk]) per[dk] = { device: devLabel(d), key: dk, id: d.id, name: d.name, family: d.family, plays: 0, seconds: 0, first: p.t, last: p.t,
        lastSong: { title: p.track.title, artist: (p.track.artists[0] || {}).name || null, at: new Date(p.t).toISOString() }, artists: {} };
      const r = per[dk];
      r.plays++; r.first = Math.min(r.first, p.t); r.last = Math.max(r.last, p.t);
      const sec = p.playedDuration == null ? 0 : p.playedDuration / pdDiv;
      r.seconds += sec;
      const an = (p.track.artists[0] || {}).name;
      if (an) r.artists[an] = (r.artists[an] || 0) + sec;
    }
    const devicesInYear = Object.values(per).sort((a, b) => b.seconds - a.seconds || b.plays - a.plays).map((r) => ({
      device: r.device, key: r.key, id: r.id, name: r.name, family: r.family, plays: r.plays, minutes: Math.round(r.seconds / 60),
      firstUsed: new Date(r.first).toISOString(), lastUsed: new Date(r.last).toISOString(), lastSong: r.lastSong,
      topArtists: Object.entries(r.artists).sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]) }));
    /* photos and follower counts for the 15 most-listened artists this year (all devices) */
    const artistSecs = {};
    for (const p of inYear) { const a = p.track.artists[0]; if (a && a.id) artistSecs[a.id] = (artistSecs[a.id] || 0) + (p.playedDuration == null ? 0 : p.playedDuration / pdDiv); }
    const topIds = Object.entries(artistSecs).sort((a, b) => b[1] - a[1]).slice(0, 15).map((x) => x[0]).filter((id) => /^[A-Za-z0-9]{6,20}$/.test(id));
    const artists = {};
    if (topIds.length) {
      try {
        const aq = 'query topArtists { ' + topIds.map((id, i) => 'a' + i + ': artist(id: "' + id + '") { id name followerCount images { url } }').join(' ') + ' }';
        const aj = await gql('topArtists', aq, {});
        for (let i = 0; i < topIds.length; i++) {
          const a = aj.data && aj.data['a' + i];
          /* keyed by the ID the songs use: Amazon answers with a different "canonical" artist ID */
          if (a) artists[topIds[i]] = { name: a.name || null, canonicalId: a.id || null, followers: typeof a.followerCount === 'number' ? a.followerCount : null, image: (a.images && a.images[0] && a.images[0].url) || null };
        }
      } catch (e) { errors.push('artists: ' + e.message); }
    }
    const now = Date.now();
    const recentDevices = [];
    for (const p of plays) {
      if (now - p.t > CFG.recentMinutes * 60000) break;
      const d = p.device; const dk = d.id || d.name || d.family || 'unknown';
      if (recentDevices.some((x) => x.key === dk)) continue;
      recentDevices.push({ key: dk, device: devLabel(d), id: d.id, family: d.family, name: d.name, song: p.track.title, artist: (p.track.artists[0] || {}).name || null,
        playedAt: new Date(p.t).toISOString(), minutesAgo: Math.max(0, Math.round((now - p.t) / 60000)), thisBrowser: !!(d.id && cfg.deviceId && String(d.id) === String(cfg.deviceId)) });
    }

    const out = {
      format: 'amazon-music-history-export',
      version: FORMAT_VERSION,
      meta: {
        exportedAt: new Date(now).toISOString(),
        secondsTaken: Math.round((now - startedAt) / 1000),
        site: location.origin,
        territory: cfg.musicTerritory || null,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        thisBrowserDeviceId: cfg.deviceId || null,
        profile: who && who.profile, user: who && who.user,
        profiles,
        playColumns: ['playedAt_ms', 'trackKey', 'playedSeconds', 'deviceKey', 'containerId', 'skipped'],
        notes: {
          playedAt: 'epoch milliseconds, UTC; roughly when the play finished (start = playedAt - playedSeconds)',
          playedSeconds: 'seconds actually listened; plays shorter than about 30 seconds are not in Amazon\'s history at all',
          skipped: 'Amazon\'s skip flag; always 0 in testing, so not reliable',
          trackDuration: 'seconds',
          releaseDate: 'song release date from Amazon (album.releaseDate for the album)',
          popularity: 'Amazon popularity score for the song (scale not documented; higher = more popular)',
          artists: 'photo and follower count for the 15 most-listened artists of the year, keyed by artist ID'
        },
        coverage: {
          year: CFG.year,
          newest: isFinite(newest) ? new Date(newest).toISOString() : null,
          oldest: isFinite(oldest) ? new Date(oldest).toISOString() : null,
          reachedStartOfYear: reachedStart,
          januaryCheck,
          stoppedBecause: stop, windowNote, pages,
          playsFetched: plays.length, playsInYear: inYear.length
        },
        devicesInYear,
        recentDevices,
        likes,
        insights,
        previousYears,
        errors
      },
      devices,
      tracks,
      artists,
      plays: rows
    };
    const text = JSON.stringify(out);
    return { out, text, profName, profiles, recentDevices, cfg };
  }

  function save(text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url; a.download = CFG.fileName; a.rel = 'noopener'; a.style.display = 'none';
    (document.body || document.documentElement).append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 120000);
  }

  async function start() {
    const box = makeBox();
    try {
      const res = await run(box);
      if (!res) return;
      const { out, text, profName, profiles, recentDevices } = res;
      const n = out.plays.length;
      if (!n) {
        box.show({ title: 'No songs found', lines: ['Amazon didn\'t return any listening for ' + (profName ? 'the profile “' + profName + '”' : 'this profile') + '.',
          'If you have more than one profile, click your picture at the top of Amazon Music, switch to yours, and click the thingy bookmark again.'] });
        return;
      }
      save(text);
      const lines = [];
      if (profiles && profiles.length > 1) {
        lines.push({ text: 'This was the listening for “' + (profName || 'this profile') + '”. If that isn\'t you, click your picture at the top of Amazon Music, switch to your own profile, and click the thingy bookmark again.', cls: 'warn' });
      }
      lines.push('Saved ' + nf(n) + ' songs into a file called ' + CFG.fileName + ' in your Downloads folder.');
      lines.push('If your browser asked whether to allow the download, choose Allow. If it asked where to save it, just press Save.');
      lines.push({ text: 'Last step: send that file back to me (WhatsApp, Messages or email are all fine). Then you can close this box.', cls: '' });
      const phone = recentDevices.find((d) => !d.thisBrowser) || recentDevices[0];
      if (phone) lines.push({ text: '✓ It spotted the song you just played (“' + (phone.song || 'a song') + '”).', cls: 'ok' });
      else lines.push({ text: 'It didn\'t spot a song played in the last ' + CFG.recentMinutes + ' minutes. That\'s fine. If you can, play a song on your phone for a minute, click the thingy bookmark again, and send the newest file.', cls: 'small' });
      const buttons = [];
      try {
        const file = new File([text], CFG.fileName, { type: 'application/json' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          buttons.push({ label: 'Send it now', primary: true, onClick: () => { navigator.share({ files: [file], title: 'thingy results' }).catch(() => {}); } });
        }
      } catch (e) { /* sharing not available here */ }
      buttons.push({ label: 'Save the file again', onClick: () => save(text) });
      box.show({ title: 'All done!', lines, buttons });
      console.log('[thingy] done', out.meta.coverage);
    } catch (err) {
      console.error('[thingy]', err);
      box.show({ title: 'Oops, something went wrong', lines: [String(err && err.message ? err.message : err),
        'Please click the thingy bookmark again. If it keeps happening, take a screenshot of this box and send it to me.'],
        buttons: [{ label: 'Try again', primary: true, onClick: () => { start(); } }] });
    }
  }

  if (!/^music\.amazon\./.test(location.hostname)) {
    alert('The thingy works on Amazon Music.\n\nPress OK to open Amazon Music. When it has loaded, click the thingy bookmark again.');
    location.href = 'https://music.amazon.co.uk/';
    return;
  }
  start();
})();
