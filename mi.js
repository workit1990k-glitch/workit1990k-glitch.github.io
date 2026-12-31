(() => {
  'use strict';

  const NS = 'mav-dl';
  const CDN_HOSTS = ['surrit.com', 'nineyu.com', 'fourhoi.com'];
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const CDN_HOST_RE = /(?:surrit|nineyu|fourhoi)(?:\.com|\.store)/i;

  // Pin the native fetch once — the page may wrap window.fetch later.
  const nativeFetch = window.fetch.bind(window);

  const sniffed = new Set();
  const state = {
    open: false,
    qualities: [],
    selected: 0,
    download: null,
    abort: null,
    booting: false,
    ready: false,
    playlistUrl: '',
    cover: '',
    coverBlobUrl: '',
  };

  // ---------- network sniffing ----------
  function rememberUrl(raw) {
    if (!raw || typeof raw !== 'string') return;
    const url = raw.split('#')[0];
    if (/\.m3u8(\?|$)/i.test(url) && (CDN_HOST_RE.test(url) || /playlist\.m3u8|video\.m3u8/i.test(url))) {
      sniffed.add(url);
      if (state.ready && !state.qualities.length) queueDiscover();
      return;
    }
    const cdn = url.match(new RegExp(`(${CDN_HOST_RE.source})\\/(${UUID_RE.source})\\/`, 'i'));
    if (cdn) {
      sniffed.add(`https://${cdn[1]}/${cdn[2]}/playlist.m3u8`);
      if (state.ready && !state.qualities.length) queueDiscover();
    }
  }

  function hookTarget(target) {
    if (!target || target.__mavHooked) return;
    target.__mavHooked = true;
    try {
      const origFetch = target.fetch;
      if (typeof origFetch === 'function') {
        target.fetch = function (input) {
          rememberUrl(typeof input === 'string' ? input : input && input.url);
          return origFetch.apply(this, arguments);
        };
      }
    } catch {}
    try {
      const XHR = target.XMLHttpRequest;
      if (!XHR || !XHR.prototype) return;
      const origOpen = XHR.prototype.open;
      XHR.prototype.open = function (method, url) {
        rememberUrl(String(url || ''));
        return origOpen.apply(this, arguments);
      };
    } catch {}
  }

  hookTarget(window);
  try {
    const po = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) rememberUrl(entry.name);
    });
    po.observe({ type: 'resource', buffered: true });
  } catch {}
  try {
    performance.getEntriesByType('resource').forEach((entry) => rememberUrl(entry.name));
  } catch {}

  // ---------- dom helpers ----------
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const text = (el) => (el && el.textContent || '').replace(/\s+/g, ' ').trim();
  const escapeHtml = (v) => String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const escapeAttr = (v) => escapeHtml(v).replace(/'/g, '&#39;');

  const formatBytes = (n) => {
    if (!n || n < 0) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0, v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${v >= 10 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
  };
  const formatEta = (s) => {
    if (!Number.isFinite(s) || s < 0) return '—';
    s = Math.round(s);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60), r = s % 60;
    if (m < 60) return `${m}m ${r}s`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  };
  const sanitizeName = (n) => String(n || 'video')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 120) || 'video';
  const resolveUrl = (b, p) => {
    p = String(p || '').trim();
    if (!p) return '';
    if (/^https?:\/\//i.test(p)) return p;
    try { return new URL(p, b).href; } catch { return p; }
  };

  // ---------- cover extraction ----------
  function extractCover() {
    const video = $('video[data-poster]') || $('video');
    let url = video?.getAttribute?.('data-poster') || '';
    if (!url) {
      const poster = $('.plyr__poster');
      const bg = poster?.style?.backgroundImage || '';
      const m = bg.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/i);
      if (m) url = m[1];
    }
    if (!url) url = video?.getAttribute?.('poster') || '';
    if (!url) url = (document.querySelector("meta[property='og:image']") || {}).content || '';
    return url ? resolveUrl(location.href, url) : '';
  }

  async function loadCoverBlob(url) {
    if (state.coverBlobUrl && state.cover === url) return state.coverBlobUrl;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const buf = await fetchBuffer(url);
        const blob = new Blob([buf], { type: 'image/jpeg' });
        const obj = URL.createObjectURL(blob);
        if (state.coverBlobUrl) { try { URL.revokeObjectURL(state.coverBlobUrl); } catch {} }
        state.coverBlobUrl = obj;
        return obj;
      } catch (e) {
        if (attempt === 2) return url;
        await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
      }
    }
  }

  // ---------- code extraction ----------
  function extractCode(raw) {
    const s = String(raw || '').toUpperCase();
    const REs = [
      /\b(FC2(?:[-_]?PPV)?[-_]?\d{5,8})\b/i,
      /\b(HEYZO[-_]?\d{4})\b/i,
      /\b(\d{6}[-_]\d{2,4})\b/,
      /\b([A-Z]{2,11}-?\d{2,6})\b/i,
    ];
    for (const re of REs) {
      const m = s.match(re);
      if (!m) continue;
      let c = m[1].toUpperCase().replace(/_/g, '-');
      const f = c.match(/^FC2(?:-?PPV)?-?(\d{5,8})$/);
      if (f) c = `FC2-PPV-${f[1]}`;
      if (/^[A-Z]+[0-9]+$/.test(c) && !c.includes('-')) c = c.replace(/([A-Z]+)(\d+)/, '$1-$2');
      if (/^(HTTP|HTTPS|HTML|MISS|AV)$/.test(c)) continue;
      return c;
    }
    return '';
  }

  function pageCode() {
    const tail = (location.pathname.split('/').filter(Boolean)
      .filter(p => !/^(dm\d+)$/i.test(p) && !/^(cn|zh|en|ja|ko|tw|hk)$/i.test(p))
      .pop() || '')
      .replace(/[-_]?uncensored.*$/i, '')
      .replace(/[-_]?chinese-subtitle.*$/i, '');
    const h1 = $('h1');
    const og = (document.querySelector("meta[property='og:title']") || {}).content || '';
    return extractCode(tail) || extractCode(text(h1)) || extractCode(og) || '';
  }

  function isVideoPage() {
    return !!pageCode();
  }

  // ---------- fetch helpers ----------
  function request(url, opts = {}) {
    const { method = 'GET', headers = {}, responseType = 'text', body } = opts;
    return nativeFetch(url, { method, headers, body }).then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (responseType === 'arraybuffer') return { status: res.status, response: await res.arrayBuffer(), finalUrl: res.url };
      return { status: res.status, response: await res.text(), finalUrl: res.url };
    });
  }

  function isCdnUrl(url) {
    return CDN_HOST_RE.test(url) || /\.m3u8(\?|#|$)/i.test(url);
  }

  // CDN requests: always carry Referer + Origin. Retry once without referrer policy
  // if the CDN rejects the first attempt.
  function cdnInit() {
    return {
      credentials: 'omit',
      mode: 'cors',
      referrer: location.href,
      referrerPolicy: 'strict-origin-when-cross-origin',
      headers: { Accept: '*/*', Origin: location.origin },
    };
  }

  async function fetchText(url, headers) {
    if (isCdnUrl(url)) {
      const init = cdnInit();
      try {
        const res = await nativeFetch(url, init);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.text();
      } catch (e) {
        const status = Number((e.message || '').match(/HTTP (\d+)/)?.[1] || 0);
        // 401/403: try once with no-referrer-policy, otherwise bail fast.
        if (status === 401 || status === 403) {
          const res = await nativeFetch(url, { ...init, referrerPolicy: 'no-referrer' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return await res.text();
        }
        throw e;
      }
    }
    const res = await request(url, { headers });
    return String(res.response || '');
  }

  async function fetchBuffer(url, headers) {
    if (isCdnUrl(url)) {
      const init = cdnInit();
      try {
        const res = await nativeFetch(url, init);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.arrayBuffer();
      } catch (e) {
        const status = Number((e.message || '').match(/HTTP (\d+)/)?.[1] || 0);
        if (status === 401 || status === 403) {
          const res = await nativeFetch(url, { ...init, referrerPolicy: 'no-referrer' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return await res.arrayBuffer();
        }
        throw e;
      }
    }
    const res = await request(url, { responseType: 'arraybuffer', headers });
    return res.response;
  }

  // ---------- playlist discovery ----------
  function playlistFromUuid(uuid, host) {
    const h = host || CDN_HOSTS[0];
    return `https://${h.replace(/^https?:\/\//, '')}/${uuid}/playlist.m3u8`;
  }

  function extractPlaylistFromHtml(html) {
    if (!html) return '';
    const raw = String(html).replace(/\\\//g, '/').replace(/\\u002f/gi, '/');
    const direct = raw.match(/https?:\/\/(?:surrit|nineyu|fourhoi)(?:\.com|\.store)\/[0-9a-f-]{36}\/playlist\.m3u8/i);
    if (direct) return direct[0];
    const seek = raw.match(/((?:surrit|nineyu|fourhoi)(?:\.com|\.store))\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/seek/i);
    if (seek) return playlistFromUuid(seek[2], seek[1]);
    const cdnPath = raw.match(/((?:surrit|nineyu|fourhoi)(?:\.com|\.store))\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i);
    if (cdnPath) return playlistFromUuid(cdnPath[2], cdnPath[1]);
    return '';
  }

  function playlistFromSniffed() {
    const urls = [...sniffed];
    const master = urls.find(u => /playlist\.m3u8/i.test(u));
    if (master) return master;
    const media = urls.find(u => /video\.m3u8/i.test(u));
    if (media) {
      try {
        const u = new URL(media);
        const parts = u.pathname.split('/').filter(Boolean);
        if (parts.length >= 2 && UUID_RE.test(parts[0])) return `${u.origin}/${parts[0]}/playlist.m3u8`;
      } catch {}
      return media;
    }
    return '';
  }

  function parseMasterPlaylist(text, baseUrl) {
    const lines = text.split(/\r?\n/);
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      const meta = line.slice('#EXT-X-STREAM-INF:'.length);
      let next = '';
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() && !lines[j].trim().startsWith('#')) { next = lines[j].trim(); break; }
      }
      if (!next) continue;
      const res = (meta.match(/RESOLUTION=(\d+x\d+)/i) || [])[1] || '';
      const bw = Number((meta.match(/BANDWIDTH=(\d+)/i) || [])[1] || 0);
      const name = (meta.match(/NAME="?([^",]+)"?/i) || [])[1] || '';
      const height = Number((res.split('x')[1] || name.match(/(\d{3,4})/)?.[1] || 0));
      variants.push({
        label: name || (height ? `${height}p` : 'Source'),
        resolution: res, bandwidth: bw, height: height || 0,
        url: resolveUrl(baseUrl, next),
      });
    }
    variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
    if (variants.length) return variants;
    if (lines.some(l => l.startsWith('#EXTINF') || (!l.startsWith('#') && l.trim()))) {
      return [{ label: 'Source', resolution: '', bandwidth: 0, height: 0, url: baseUrl }];
    }
    return [];
  }

  function parseMediaPlaylist(text, baseUrl) {
    const lines = text.split(/\r?\n/);
    const segments = [];
    let keyUri = '', keyIv = null, seq = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        seq = Number(line.split(':')[1]) || 0;
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const method = (line.match(/METHOD=([^,]+)/) || [])[1];
        if (method === 'NONE') { keyUri = ''; keyIv = null; }
        else if (method === 'AES-128') {
          const uri = (line.match(/URI="([^"]+)"/) || [])[1] || '';
          const ivHex = (line.match(/IV=0x([0-9a-f]+)/i) || [])[1];
          keyUri = resolveUrl(baseUrl, uri);
          keyIv = ivHex ? hexToBytes(ivHex) : null;
        }
      } else if (line.startsWith('#EXTINF')) {
        let path = '';
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j].trim() && !lines[j].trim().startsWith('#')) { path = lines[j].trim(); break; }
        }
        if (!path) continue;
        const iv = keyIv || sequenceIv(seq);
        const duration = Number((line.match(/#EXTINF:([\d.]+)/) || [])[1] || 0);
        segments.push({ url: resolveUrl(baseUrl, path), iv, seq, duration });
        seq++;
      }
    }
    const duration = segments.reduce((s, x) => s + (Number(x.duration) || 0), 0);
    return { segments, keyUri, duration };
  }

  function hexToBytes(hex) {
    const clean = hex.length % 2 ? `0${hex}` : hex;
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
    return out;
  }

  function sequenceIv(seq) {
    const iv = new Uint8Array(16);
    new DataView(iv.buffer).setUint32(12, seq >>> 0);
    return iv;
  }

  async function decryptAes(buffer, keyBytes, iv) {
    const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, buffer));
  }

  function playlistFromPlayer() {
    try { performance.getEntriesByType('resource').forEach(e => rememberUrl(e.name)); } catch {}
    for (const v of $$('video')) {
      rememberUrl(v.currentSrc || v.src);
      try { if (v.hls?.url) rememberUrl(v.hls.url); } catch {}
    }
    return playlistFromSniffed();
  }

  async function discoverPlaylist() {
    const fromPlayer = playlistFromPlayer();
    if (fromPlayer) return fromPlayer;
    const html = document.documentElement ? document.documentElement.innerHTML : '';
    const fromDom = extractPlaylistFromHtml(html);
    if (fromDom) return fromDom;
    for (const s of $$('script')) {
      const inline = s.textContent || '';
      if (inline.length > 40) {
        const f = extractPlaylistFromHtml(inline);
        if (f) return f;
      }
      const src = s.src || '';
      if (!src || /googletag|cloudflare|analytics|ads|gtag|facebook|tiktok/i.test(src)) continue;
      try {
        const body = await fetchText(src);
        const f = extractPlaylistFromHtml(body);
        if (f) return f;
      } catch {}
    }
    return playlistFromSniffed();
  }

  function guessBitrate(h) {
    if (h >= 1600) return 8e6;
    if (h >= 1080) return 5e6;
    if (h >= 720) return 2.5e6;
    if (h >= 480) return 1.2e6;
    return 8e5;
  }

  function estimateBytes(q) {
    const d = Number(q.duration) || 0;
    const b = Number(q.bandwidth) || guessBitrate(q.height || 0);
    if (!d || !b) return 0;
    return b * d / 8;
  }

  async function loadQualities(playlistUrl) {
    const text = await fetchText(playlistUrl);
    const variants = parseMasterPlaylist(text, playlistUrl);
    await Promise.all(variants.map(async (item) => {
      try {
        const mediaText = await fetchText(item.url);
        const media = parseMediaPlaylist(mediaText, item.url);
        item.duration = media.duration || 0;
        item.bytesEst = estimateBytes(item);
      } catch {
        item.duration = 0;
        item.bytesEst = 0;
      }
    }));
    return variants;
  }

  async function loadQualitiesWithFallback(playlistUrl) {
    const urls = [];
    const push = (u) => { if (u && !urls.includes(u)) urls.push(u); };
    push(playlistUrl);
    const uuid = (playlistUrl.match(UUID_RE) || [])[0];
    if (uuid) for (const h of CDN_HOSTS) push(playlistFromUuid(uuid, h));
    let lastErr;
    for (const url of urls) {
      try {
        const q = await loadQualities(url);
        if (q.length) { state.playlistUrl = url; return q; }
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('Failed to load playlist');
  }

  // ---------- file handle helpers ----------
  function hasPicker(name) {
    try { return typeof window[name] === 'function'; } catch { return false; }
  }
  function isIllegalInvocation(err) {
    return /illegal invocation/i.test(String(err?.message || err || ''));
  }
  async function callHandle(handle, name, args) {
    const invoke = (obj) => {
      if (!obj) throw new TypeError(`${name} unavailable`);
      const fn = obj[name];
      if (typeof fn !== 'function') throw new TypeError(`${name} unavailable`);
      return fn.apply(obj, args);
    };
    try { return await invoke(handle); }
    catch (err) {
      if (!isIllegalInvocation(err)) throw err;
      return await invoke(handle);
    }
  }
  async function chooseSaveTarget(filename, types) {
    if (!hasPicker('showSaveFilePicker')) return { kind: 'blob' };
    try {
      const fileHandle = await window.showSaveFilePicker({
        suggestedName: filename,
        types: types || [{ description: 'MPEG-TS video', accept: { 'video/mp2t': ['.ts', '.mp4'] } }],
      });
      return { kind: 'file', fileHandle };
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      return { kind: 'blob', fallback: true };
    }
  }

  // Mobile-friendly anchor download: survives async chains better than a bare click().
  function triggerAnchorDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    // Defer the click a tick so iOS Safari registers it after the async work.
    setTimeout(() => {
      try { a.click(); } catch {}
      setTimeout(() => { try { a.remove(); } catch {} }, 1000);
    }, 30);
    return url;
  }

  // ---------- download cover ----------
  async function downloadCover() {
    if (!state.cover) { toast('No cover URL found'); return; }
    toast('Fetching cover…');
    let buf = null, lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        buf = await fetchBuffer(state.cover);
        break;
      } catch (e) {
        lastErr = e;
        if (attempt < 2) await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
      }
    }
    if (!buf) {
      toast('Cover failed: ' + (lastErr?.message || 'unknown'));
      console.warn('[mav-dl] cover fetch failed:', lastErr);
      return;
    }
    const bytes = new Uint8Array(buf);
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47;
    const isWebp = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    const ext = isPng ? 'png' : isWebp ? 'webp' : 'jpg';
    const mime = isPng ? 'image/png' : isWebp ? 'image/webp' : 'image/jpeg';
    const base = sanitizeName(pageCode() || 'missav');
    const filename = `${base} cover.${ext}`;
    const types = [{ description: ext === 'png' ? 'PNG image' : ext === 'webp' ? 'WebP image' : 'JPEG image',
                     accept: { [mime]: ['.' + ext] } }];

    let preset;
    try { preset = await chooseSaveTarget(filename, types); }
    catch (err) {
      if (err?.name === 'AbortError') { toast('Cancelled'); return; }
      preset = { kind: 'blob' };
    }
    try {
      if (preset.kind === 'file') {
        const writable = await callHandle(preset.fileHandle, 'createWritable', []);
        await callHandle(writable, 'write', [bytes]);
        await callHandle(writable, 'close', []);
        toast(`Cover saved: ${filename}`);
      } else {
        const blob = new Blob([bytes], { type: mime });
        triggerAnchorDownload(blob, filename);
        toast(`Cover saved: ${filename}`);
      }
    } catch (e) {
      if (e?.name === 'AbortError') toast('Cancelled');
      else toast('Cover save failed: ' + (e?.message || 'unknown'));
    }
  }

  // ---------- downloader (raw TS concatenation, no mux.js) ----------
  async function downloadQuality(quality, filename, onProgress, signal, preset) {
    const text = await fetchText(quality.url);
    const media = parseMediaPlaylist(text, quality.url);
    if (!media.segments.length) throw new Error('Empty playlist');

    let keyBytes = null;
    if (media.keyUri) keyBytes = new Uint8Array(await fetchBuffer(media.keyUri));

    let writable = null, fileHandle = null, useHandleCall = false;
    if (preset?.kind === 'file') {
      fileHandle = preset.fileHandle;
      useHandleCall = true;
      try { writable = await callHandle(fileHandle, 'createWritable', []); }
      catch (err) {
        if (err?.name === 'AbortError') throw err;
        fileHandle = null; useHandleCall = false;
        toast('Cannot write to file, using browser download');
      }
    }

    const outChunks = writable ? null : [];
    let outBytes = 0;
    let downloadedBytes = 0;
    let writeError = null;

    async function emit(part) {
      if (!part || !part.byteLength) return;
      outBytes += part.byteLength;
      if (writable) {
        try {
          if (useHandleCall) await callHandle(writable, 'write', [part]);
          else await writable.write(part);
        } catch (e) {
          if (e?.name === 'AbortError') throw e;
          writeError = e;
          console.error('[mav-dl] write failed:', e?.message, 'part bytes:', part.byteLength);
        }
      } else {
        outChunks.push(part);
        // Yield to the event loop on large blobs so the tab stays responsive
        // (also helps mobile browsers keep the async chain alive).
        if (outBytes > 48 * 1024 * 1024 && outBytes % (16 * 1024 * 1024) < part.byteLength) {
          await new Promise(r => setTimeout(r, 0));
        }
      }
    }

    const total = media.segments.length;
    let done = 0;
    const started = performance.now();
    // Lower concurrency on the blob path: fewer in-flight requests = less CDN throttling,
    // and mobile networks handle 4 parallel segments better than 6.
    const concurrency = Math.min(preset?.kind === 'file' ? 6 : 4, total);
    let cursor = 0;
    let nextWrite = 0;
    const ready = new Map();

    const fetchOne = async (index) => {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      const seg = media.segments[index];
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          let buf = new Uint8Array(await fetchBuffer(seg.url));
          if (keyBytes) buf = await decryptAes(buf, keyBytes, seg.iv);
          downloadedBytes += buf.byteLength;
          return buf;
        } catch (e) {
          lastErr = e;
          const status = Number((e.message || '').match(/HTTP (\d+)/)?.[1] || 0);
          // 401/403: deterministic — retry once after the fetchBuffer fallback, then give up.
          if (status === 401 || status === 403) {
            if (attempt === 0) { await new Promise(r => setTimeout(r, 250)); continue; }
            throw e;
          }
          if (status >= 400 && status < 500 && status !== 429) throw e;
          await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
        }
      }
      throw lastErr || new Error(`Segment ${index} failed`);
    };

    const report = () => {
      const elapsed = (performance.now() - started) / 1000;
      const speed = elapsed > 0 ? downloadedBytes / elapsed : 0;
      const remain = done > 0 ? ((total - done) * (elapsed / done)) : 0;
      onProgress({
        done, total, bytes: downloadedBytes, outBytes,
        speed, eta: remain, pct: total ? (done / total) * 100 : 0,
      });
    };

    const heartbeat = setInterval(() => {
      if (!signal?.aborted) report();
    }, 500);

    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
        const index = cursor++;
        if (index >= total) return;
        const buf = await fetchOne(index);
        ready.set(index, buf);
        while (ready.has(nextWrite)) {
          const piece = ready.get(nextWrite);
          ready.delete(nextWrite);
          await emit(piece);
          nextWrite++;
          done++;
          report();
        }
      }
    });

    try {
      await Promise.all(workers);
      clearInterval(heartbeat);

      if (writable) {
        try {
          if (useHandleCall) await callHandle(writable, 'close', []);
          else await writable.close();
        } catch (e) {
          console.error('[mav-dl] close failed:', e?.message);
          throw e;
        }
        if (writeError) console.warn('[mav-dl] finished with write errors, file may be incomplete');
        return { mode: 'file', handle: fileHandle, filename, bytes: outBytes };
      }
      const blob = new Blob(outChunks, { type: 'video/mp2t' });
      const url = triggerAnchorDownload(blob, filename);
      return { mode: 'blob', blobUrl: url, filename, bytes: blob.size };
    } catch (err) {
      clearInterval(heartbeat);
      try {
        if (writable) {
          if (useHandleCall) await callHandle(writable, 'abort', []);
          else await writable.abort();
        }
      } catch {}
      throw err;
    }
  }

  // ---------- UI ----------
  const CSS = `
:host { all: initial; position: fixed !important; inset: 0 !important; width: 100% !important; height: 100% !important; z-index: 2147483647 !important; pointer-events: none !important; }
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
.wrap { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #f3efe6; --bg: #0c0c0e; --bg2: #141416; --bg3: #1c1c20; --line: rgba(255,255,255,.08); --t: #f3efe6; --dim: #8c877e; --gold: #c6a46c; --gold2: #e6d3ae; --ok: #7ea37e; --bad: #c9736b; --shadow: 0 24px 80px rgba(0,0,0,.48); }
button { font: inherit; color: inherit; cursor: pointer; -webkit-appearance: none; appearance: none; }
.fab, .panel.on, .toast.on { pointer-events: auto; }
.fab { position: fixed; top: 16px; right: 16px; width: 44px; height: 44px; border: 1px solid var(--line); border-radius: 14px; background: rgba(20,20,22,.86); backdrop-filter: blur(18px); color: var(--gold2); display: grid; place-items: center; box-shadow: var(--shadow); transition: transform .2s ease, border-color .2s, opacity .2s; touch-action: manipulation; }
.fab:hover { transform: translateY(-1px); border-color: rgba(198,164,108,.45); }
.fab:active { transform: scale(.96); }
.fab svg { width: 20px; height: 20px; }
.fab .dot { position: absolute; top: 7px; right: 7px; width: 7px; height: 7px; border-radius: 99px; background: var(--gold); box-shadow: 0 0 0 3px rgba(198,164,108,.18); }
.panel { position: fixed; top: 16px; right: 16px; width: min(380px, calc(100vw - 32px)); max-height: calc(100vh - 32px); background: linear-gradient(180deg, rgba(20,20,22,.96), rgba(12,12,14,.98)); border: 1px solid var(--line); border-radius: 20px; box-shadow: var(--shadow); backdrop-filter: blur(28px); display: flex; flex-direction: column; overflow: hidden; transform: translateY(-12px); opacity: 0; visibility: hidden; pointer-events: none; transition: transform .24s cubic-bezier(.22,1,.36,1), opacity .2s ease, visibility .2s; }
.panel.on { transform: none; opacity: 1; visibility: visible; pointer-events: auto; }
.head { padding: 16px; display: flex; gap: 12px; align-items: flex-start; }
.mark { width: 36px; height: 36px; border-radius: 11px; flex: none; display: grid; place-items: center; color: var(--gold); background: linear-gradient(180deg, #24221d, #171614); border: 1px solid rgba(198,164,108,.22); }
.mark svg { width: 18px; height: 18px; }
.who { min-width: 0; flex: 1; }
.code { font-size: 15px; letter-spacing: .04em; font-weight: 620; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub { margin-top: 3px; color: var(--dim); font-size: 12px; line-height: 1.45; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.icon { width: 36px; height: 36px; border: 0; background: transparent; color: var(--dim); border-radius: 10px; display: grid; place-items: center; flex: none; touch-action: manipulation; }
.icon:hover { background: var(--bg3); color: var(--t); }
.icon:active { background: var(--bg3); }
.icon svg { width: 16px; height: 16px; }
.body { flex: 1 1 auto; overflow: auto; padding: 0 16px 18px; min-height: 0; max-height: min(70vh, 560px); -webkit-overflow-scrolling: touch; overscroll-behavior: contain; }
.body::-webkit-scrollbar { width: 8px; }
.body::-webkit-scrollbar-thumb { background: #2a2a2e; border-radius: 99px; }
.k { font-size: 11px; letter-spacing: .14em; text-transform: uppercase; color: var(--dim); margin: 0 0 8px; }
.cover-row { display: grid; grid-template-columns: 96px 1fr; gap: 10px; align-items: center; margin-bottom: 12px; }
.cover-thumb { width: 96px; height: 60px; border-radius: 9px; object-fit: cover; background: #0a0a0c; border: 1px solid var(--line); display: block; }
.cover-meta { min-width: 0; }
.cover-meta .lbl { font-size: 11px; letter-spacing: .12em; text-transform: uppercase; color: var(--dim); }
.cover-meta .val { font-size: 12px; color: var(--t); margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.chips { display: flex; flex-wrap: wrap; gap: 8px; }
.chip { border: 1px solid var(--line); background: #121214; color: var(--t); border-radius: 999px; padding: 8px 12px; font-size: 12px; min-height: 36px; touch-action: manipulation; }
.chip.on { border-color: rgba(198,164,108,.55); background: rgba(198,164,108,.12); color: var(--gold2); }
.actions { display: grid; gap: 8px; margin-top: 16px; }
.btn { height: 44px; border-radius: 12px; border: 1px solid transparent; display: flex; align-items: center; justify-content: center; gap: 8px; font-size: 13.5px; touch-action: manipulation; }
.btn svg { width: 16px; height: 16px; }
.btn:active { transform: scale(.98); }
.btn.pri { background: linear-gradient(180deg, #d4b57d, #b79252); color: #1a140c; font-weight: 620; }
.btn.pri:disabled { opacity: .45; cursor: not-allowed; }
.btn.ghost { background: #141416; border-color: var(--line); color: var(--t); }
.row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.progress { margin-top: 16px; padding: 12px; border-radius: 14px; background: #101012; border: 1px solid var(--line); }
.bar { height: 4px; border-radius: 99px; background: #232326; overflow: hidden; }
.bar > i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, #9a7a45, #e6d3ae); transition: width .2s; }
.pmeta { display: flex; justify-content: space-between; gap: 8px; margin-top: 8px; font-size: 11px; color: var(--dim); flex-wrap: wrap; }
.hint { margin-top: 14px; color: var(--dim); font-size: 12px; line-height: 1.55; }
.empty { color: var(--dim); font-size: 13px; line-height: 1.6; padding: 18px 4px; }
.toast { position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%) translateY(12px); background: #1b1b1f; border: 1px solid var(--line); color: var(--t); padding: 10px 14px; border-radius: 12px; font-size: 12px; opacity: 0; transition: .2s ease; pointer-events: none; max-width: calc(100vw - 32px); text-align: center; z-index: 2147483647; }
.toast.on { opacity: 1; transform: translateX(-50%); }

/* ---------- mobile: bottom sheet ---------- */
@media (max-width: 640px) {
  .fab { top: auto; bottom: calc(16px + env(safe-area-inset-bottom, 0px)); right: 16px; width: 48px; height: 48px; border-radius: 16px; }
  .fab svg { width: 22px; height: 22px; }
  .panel {
    top: auto; right: 0; left: 0; bottom: 0;
    width: 100%; max-width: 100%;
    max-height: calc(100dvh - 24px);
    border-radius: 22px 22px 0 0;
    border-left: 0; border-right: 0; border-bottom: 0;
    padding-bottom: env(safe-area-inset-bottom, 0px);
    transform: translateY(100%);
  }
  .panel.on { transform: none; }
  .panel::before {
    content: "";
    display: block;
    width: 40px; height: 4px;
    border-radius: 99px;
    background: rgba(255,255,255,.18);
    margin: 8px auto 0;
    flex: none;
  }
  .head { padding: 12px 16px 8px; }
  .body { max-height: calc(100dvh - 140px); padding: 0 16px calc(18px + env(safe-area-inset-bottom, 0px)); }
  .row2 { grid-template-columns: 1fr 1fr; }
  .btn { height: 48px; font-size: 14px; }
  .chip { min-height: 40px; padding: 9px 14px; font-size: 13px; }
  .cover-row { grid-template-columns: 88px 1fr; }
  .cover-thumb { width: 88px; height: 55px; }
  .toast { bottom: calc(84px + env(safe-area-inset-bottom, 0px)); }
}

/* very short screens (landscape phones) */
@media (max-height: 480px) {
  .body { max-height: calc(100dvh - 110px); }
  .cover-row { display: none; }
}
}`;

  const ICONS = {
    down: '<svg viewBox="0 0 24 24" fill="none"><path d="M12 5v10m0 0 4-4m-4 4-4-4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 18.5h12" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none"><path d="M7 7l10 10M17 7 7 17" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none"><rect x="8" y="8" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.6"/><path d="M6.5 15.5H6A2 2 0 0 1 4 13.5v-7A2 2 0 0 1 6 4.5h7A2 2 0 0 1 15 6.5V7" stroke="currentColor" stroke-width="1.6"/></svg>',
    logo: '<svg viewBox="0 0 24 24" fill="none"><rect x="3" y="5" width="18" height="14" rx="3" stroke="currentColor" stroke-width="1.6"/><path d="M10 9.2v5.6l5-2.8-5-2.8Z" fill="currentColor"/></svg>',
  };

  let root, ui = {};

  function mount() {
    if (document.getElementById(`${NS}-host`)) return;
    const host = document.createElement('div');
    host.id = `${NS}-host`;
    host.setAttribute('style', 'position:fixed;inset:0;width:100%;height:100%;z-index:2147483647;pointer-events:none;');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${CSS}</style>
      <div class="wrap">
        <button class="fab" id="fab" title="MissAV Downloader" aria-label="Open downloader">${ICONS.down}<i class="dot" hidden></i></button>
        <aside class="panel" id="panel" role="dialog" aria-label="Downloader">
          <div class="head">
            <div class="mark">${ICONS.logo}</div>
            <div class="who">
              <div class="code" id="code">MissAV Downloader</div>
              <div class="sub" id="sub">Detecting page…</div>
            </div>
            <button class="icon" id="close" aria-label="Close">${ICONS.close}</button>
          </div>
          <div class="body" id="body"></div>
        </aside>
        <div class="toast" id="toast" role="status" aria-live="polite"></div>
      </div>`;
    document.documentElement.appendChild(host);
    root = shadow;
    ui = {
      fab: shadow.getElementById('fab'),
      panel: shadow.getElementById('panel'),
      body: shadow.getElementById('body'),
      code: shadow.getElementById('code'),
      sub: shadow.getElementById('sub'),
      toast: shadow.getElementById('toast'),
      close: shadow.getElementById('close'),
    };
    ui.fab.addEventListener('click', () => setOpen(!state.open));
    ui.close.addEventListener('click', () => setOpen(false));
    ui.body.addEventListener('click', onBodyClick);

    // Backdrop click closes the sheet on mobile (click on the dimmed wrap area).
    shadow.querySelector('.wrap').addEventListener('click', (e) => {
      if (e.target === e.currentTarget && state.open) setOpen(false);
    });

    // Escape key closes on desktop.
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.open) setOpen(false);
    });
  }

  function setOpen(open) {
    state.open = open;
    if (open) refreshCover();
    render();
  }

  async function refreshCover() {
    const url = extractCover();
    if (!url) { state.cover = ''; return; }
    state.cover = url;
    await loadCoverBlob(url).catch(() => {});
    if (state.open) render();
  }

  function toast(msg) {
    ui.toast.textContent = msg;
    ui.toast.classList.add('on');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => ui.toast.classList.remove('on'), 2000);
  }

  function copyText(v) {
    const t = String(v || '');
    if (!t) return;
    const done = () => toast('Copied');
    navigator.clipboard?.writeText(t).then(done).catch(() => {
      const ta = document.createElement('textarea');
      ta.value = t;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      done();
    });
  }

  function render() {
    if (!root) return;
    ui.panel.classList.toggle('on', state.open);
    const code = pageCode();
    ui.code.textContent = code || 'MissAV Downloader';
    ui.sub.textContent = code ? 'Video detected' : 'Not a video page';
    ui.fab.querySelector('.dot').hidden = !state.qualities.length;
    ui.body.innerHTML = renderDownload();
  }

  function renderDownload() {
    if (!isVideoPage()) {
      return '<div class="empty">Open a video page and the quality list will appear here.</div>';
    }
    const q = state.qualities;
    const selected = q[state.selected];
    const d = state.download;
    const coverUrl = state.coverBlobUrl || state.cover;
    const coverHtml = coverUrl
      ? `<div class="cover-row">
           <img class="cover-thumb" src="${escapeAttr(coverUrl)}" alt="thumbnail">
           <div class="cover-meta">
             <div class="lbl">Thumbnail</div>
             <div class="val">${escapeHtml(state.cover.split('/').pop() || 'cover')}</div>
           </div>
         </div>`
      : '<div class="hint" style="margin-top:0">No cover image found on page.</div>';
    const chips = q.length
      ? q.map((item, i) => `<button class="chip ${i === state.selected ? 'on' : ''}" data-act="quality" data-i="${i}">${escapeHtml(item.label)}${item.bytesEst ? ` · ~${formatBytes(item.bytesEst)}` : item.resolution ? ` · ${item.resolution}` : ''}</button>`).join('')
      : '<span style="color:var(--dim);font-size:12px">No qualities yet. Start playback on the page, then click Rescan.</span>';
    const pct = d ? d.pct.toFixed(1) : '0.0';
    const selEst = selected?.bytesEst ? `~${formatBytes(selected.bytesEst)}` : '';
    const doneLine = d?.finished && !d.running
      ? `<div class="hint" style="color:var(--ok);margin-top:12px">Saved to ${escapeHtml(d.dirName ? `${d.dirName}/${d.filename}` : d.filename)}</div>`
      : '';
    return `
      ${coverHtml}
      <div class="k">Quality${selEst ? ` — ${selEst}` : ''}</div>
      <div class="chips">${chips}</div>
      <div class="actions">
        <button class="btn pri" data-act="download" ${!selected || state.download?.running ? 'disabled' : ''}>${ICONS.down}${state.download?.running ? 'Downloading…' : 'Download selected'}</button>
        <div class="row2">
          <button class="btn ghost" data-act="copy-m3u8" ${!selected ? 'disabled' : ''}>${ICONS.copy}Copy m3u8</button>
          <button class="btn ghost" data-act="download-cover" ${!state.cover ? 'disabled' : ''}>${ICONS.down}Download cover</button>
        </div>
        <button class="btn ghost" data-act="rescan">Rescan</button>
        ${state.download?.running ? '<button class="btn ghost" data-act="abort">Cancel</button>' : ''}
      </div>
      <div class="progress">
        <div class="bar"><i style="width:${d ? d.pct : 0}%"></i></div>
        <div class="pmeta">
          <span>${d ? `${d.done}/${d.total} · ${formatBytes(d.bytes)}${d.outBytes ? ` · out ${formatBytes(d.outBytes)}` : ''}` : 'Waiting'}</span>
          <span>${d ? `${formatBytes(d.speed)}/s · ${formatEta(d.eta)} · ${pct}%` : ''}</span>
        </div>
      </div>
      ${doneLine}
      <div class="hint">Output is raw MPEG-TS segments concatenated into one file (video/audio copied, no re-encode). Rename to .ts or remux with ffmpeg -i file.mp4 -c copy -movflags +faststart out.mp4 if needed. Cover can be saved separately with Download cover.</div>
    `;
  }

  function onBodyClick(ev) {
    const act = ev.target.closest('[data-act]');
    if (!act) return;
    const kind = act.dataset.act;
    if (kind === 'quality') { state.selected = Number(act.dataset.i) || 0; render(); }
    else if (kind === 'download') startDownload();
    else if (kind === 'download-cover') downloadCover();
    else if (kind === 'abort') state.abort?.abort();
    else if (kind === 'copy-m3u8') copyText(state.qualities[state.selected]?.url);
    else if (kind === 'rescan') { toast('Rescanning…'); bootVideo(true); }
  }

  // ---------- download orchestration ----------
  async function startDownload() {
    const quality = state.qualities[state.selected];
    if (!quality || state.download?.running) return;

    const label = (quality.label || '').trim();
    const qTag = label && /^\d{3,4}p$/i.test(label) ? label
      : quality.height ? `${quality.height}p` : '';
    const base = sanitizeName(pageCode() || 'missav');
    const filename = `${base}${qTag ? ' ' + qTag : ''}.ts`;

    // IMPORTANT: picker MUST be the first await in this handler, otherwise the
    // user-gesture is consumed and showSaveFilePicker throws SecurityError
    // (which silently falls back to the blob path — the source of the 403s).
    let preset;
    try { preset = await chooseSaveTarget(filename); }
    catch (err) {
      if (err?.name === 'AbortError') { toast('Cancelled'); return; }
      preset = { kind: 'blob' };
    }
    if (preset.fallback) toast('Picker unavailable, using browser download');
    console.log('[mav-dl] save target:', preset.kind, preset.fallback ? '(fallback)' : '');

    const ctrl = new AbortController();
    state.abort = ctrl;
    if (state.download?.blobUrl) {
      try { URL.revokeObjectURL(state.download.blobUrl); } catch {}
    }
    state.download = { running: true, finished: false, done: 0, total: 0, bytes: 0, outBytes: 0, speed: 0, eta: 0, pct: 0 };
    render();

    try {
      const result = await downloadQuality(quality, filename, (info) => {
        state.download = { running: true, finished: false, ...info };
        const bar = root.querySelector('.bar > i');
        const meta = root.querySelector('.pmeta');
        if (bar) bar.style.width = `${info.pct}%`;
        if (meta) {
          const outInfo = info.outBytes ? ` · out ${formatBytes(info.outBytes)}` : '';
          meta.innerHTML = `<span>${info.done}/${info.total} · ${formatBytes(info.bytes)}${outInfo}</span><span>${formatBytes(info.speed)}/s · ${formatEta(info.eta)} · ${info.pct.toFixed(1)}%</span>`;
        }
      }, ctrl.signal, preset);
      state.download = {
        running: false, finished: true, pct: 100,
        bytes: result.bytes || state.download.bytes || 0,
        filename: result.filename || filename,
        dirName: result.mode === 'file' ? preset.fileHandle?.name || '' : '',
        blobUrl: result.blobUrl || '',
      };
      toast(result.mode === 'file' ? 'Saved to selected file (TS)' : 'Saved to browser downloads (TS)');
    } catch (e) {
      if (e?.name === 'AbortError') toast('Cancelled');
      else toast(e?.message || 'Download failed');
      if (state.download) { state.download.running = false; state.download.finished = false; }
    } finally {
      state.abort = null;
      render();
    }
  }

  // ---------- boot ----------
  let discoverTimer = 0;
  function queueDiscover() {
    if (!isVideoPage()) return;
    clearTimeout(discoverTimer);
    discoverTimer = setTimeout(() => bootVideo(false), 200);
  }

  async function bootVideo(force = false) {
    if (state.booting) return;
    if (state.qualities.length && !force) return;
    state.booting = true;
    render();
    if (!isVideoPage()) { state.booting = false; state.ready = true; return; }
    try {
      const cover = extractCover();
      if (cover) { state.cover = cover; refreshCover(); }
      const playlist = await discoverPlaylist();
      if (!playlist) { render(); return; }
      const qualities = await loadQualitiesWithFallback(playlist);
      if (!qualities.length) throw new Error('Empty playlist');
      state.qualities = qualities;
      state.selected = 0;
      render();
    } catch (e) {
      if (force) toast(e?.message || 'Parse failed');
      render();
    } finally {
      state.booting = false;
      state.ready = true;
    }
  }

  function watchPlayback() {
    document.addEventListener('play', () => queueDiscover(), true);
    document.addEventListener('loadedmetadata', () => queueDiscover(), true);
  }

  function waitReady() {
    if (document.documentElement) {
      mount();
      watchPlayback();
      if (document.readyState === 'complete') bootVideo();
      else window.addEventListener('load', () => bootVideo(), { once: true });
      setTimeout(() => bootVideo(), 1200);
      setTimeout(() => { if (!state.qualities.length) bootVideo(); }, 3500);
      return;
    }
    requestAnimationFrame(waitReady);
  }

  waitReady();
})();
