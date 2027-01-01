// Decrypts the locked game files on this phone. Nothing readable is stored on the server.
const VER = '20270101181202';
const CACHE = 'hb-t-enc';   // kept across updates; each file is keyed by its own version
let vers = null, versAt = 0, index = null;
let failAt = 0, pend = null;
async function getVers(force) {
  if (vers && !force && Date.now() - versAt < 60000) return vers;
  if (!force && Date.now() - failAt < 30000) return vers || {};   // 刚刚才抓不到:先用手机里有的,不要每个档都干等
  return pend ||= (async () => {
    try {
      const r = await fetch(new URL('d/v.json', self.registration.scope).pathname + '?t=' + Date.now(), { cache: 'no-store', signal: AbortSignal.timeout?.(8000) });
      if (!r.ok) throw 0;
      const j = await r.json(); index = j; vers = Object.fromEntries(Object.entries(j.files).map(([n, f]) => [n, f[0]])); versAt = Date.now();
    } catch (_) { failAt = Date.now(); }
    pend = null; return vers || {};
  })();
}
// 几百个小档并成几包放在网上,要哪个档就只抓那一段。
async function fetchPacked(name, again) {
  if (!index) await getVers(true);
  const f = index && index.files[name]; if (!f) return new Response('', { status: 404 });
  const [, first, off, len] = f, P = index.pack, parts = [];
  for (let p = Math.floor(off / P); p <= Math.floor((off + len - 1) / P); p++) {
    const a = Math.max(off, p * P) - p * P, b = Math.min(off + len, (p + 1) * P) - p * P;
    const r = await fetch(new URL('d/' + index.packs[first + p], self.registration.scope).pathname, { headers: { Range: `bytes=${a}-${b - 1}` } });
    if (r.status === 206) parts.push(await r.blob());
    else if (r.ok) parts.push((await r.blob()).slice(a, b));
    else if (!again) { await getVers(true); return fetchPacked(name, true); }   // 刚换版,旧包没了:重读清单再抓一次
    else return new Response('', { status: 404 });
  }
  const body = new Blob(parts);
  return body.size === len ? new Response(body, { headers: { 'Content-Length': String(len) } }) : new Response('', { status: 503 });
}
async function pruneCache() {
  const v = await getVers(true); if (!v || !Object.keys(v).length) return;
  const keep = new Set(Object.entries(v).map(([n, h]) => 'd/' + n + '.bin?h=' + h));
  for (const cn of [CACHE, VCACHE]) { const c = await caches.open(cn);
  for (const req of await c.keys()) { const u = new URL(req.url); const k = u.pathname.split('/').slice(-2).join('/') + u.search; if (!keep.has(k)) await c.delete(req); } }
}
const BASE = new URL('./', self.registration.scope).pathname;
const APP = BASE + 'app/';
const VCACHE = CACHE + '-v', VKEEP = 30;   // 影片另放一格,只留最近看的 30 支
const CHUNK = 262144, SEG = CHUNK + 28;
const TYPES = { woff2: 'font/woff2', mp4: 'video/mp4', webp: 'image/webp', jpg: 'image/jpeg', html: 'text/html; charset=utf-8', mp3: 'audio/mpeg', png: 'image/png', json: 'application/json', webmanifest: 'application/manifest+json', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', txt: 'text/plain; charset=utf-8' };
let keys = null;

function openDb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('wg-k', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('k');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function getKeys() {
  if (keys) return keys;
  try {
    const db = await openDb();
    keys = await new Promise((res) => {
      const q = db.transaction('k').objectStore('k').get('keys');
      q.onsuccess = () => res(q.result || null);
      q.onerror = () => res(null);
    });
  } catch (_) { keys = null; }
  return keys;
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('hb-t-') && k !== CACHE && k !== VCACHE && !(!'hb-t-'.endsWith('t-') && k.startsWith('hb-t-t-'))) await caches.delete(k);   // only our own caches
  await self.clients.claim();
  pruneCache();
})()));
self.addEventListener('message', (e) => { if (e.data === 'reset') keys = null; });

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || !u.pathname.startsWith(APP)) return;
  e.respondWith(serve(e.request, u.pathname.slice(APP.length)));
});

// 影片第一次看:边下边放,不用等整支下载完;同一支同时有人要(播放 + 备着分享)也只下载一次(12-17 主窗二加)。
const live = new Map();
function stream(url, f, idx, done) {
  if (live.has(url)) return live.get(url);
  const [, first, off, len] = f, P = idx.pack, buf = new Uint8Array(len);
  const st = { size: len, got: 0, bad: false, wait: [] }, wake = () => { const w = st.wait; st.wait = []; w.forEach((x) => x()); };
  st.read = async (a, b) => { while (st.got < b) { if (st.bad) throw 0; await new Promise((x) => st.wait.push(x)); } return buf.slice(a, b).buffer; };
  st.end = (async () => {
    try {
      for (let p = Math.floor(off / P); p <= Math.floor((off + len - 1) / P); p++) {
        const a = Math.max(off, p * P) - p * P, b = Math.min(off + len, (p + 1) * P) - p * P;
        const r = await fetch(new URL('d/' + idx.packs[first + p], self.registration.scope).pathname, { headers: { Range: `bytes=${a}-${b - 1}` } });
        if (r.status !== 206 || !r.body) throw 0;
        const rd = r.body.getReader(); let left = b - a;
        for (;;) { const { done: fin, value } = await rd.read(); if (fin) break; if (value.length > left) throw 0; buf.set(value, st.got); st.got += value.length; left -= value.length; wake(); }
        if (left) throw 0;
      }
      await done(new Blob([buf]));
    } catch (_) { st.bad = st.got < len; wake(); }
    live.delete(url); return !st.bad;
  })();
  live.set(url, st); return st;
}
const whole = (blob) => ({ size: blob.size, got: blob.size, read: (a, b) => blob.slice(a, b).arrayBuffer() });

// 影片:只读、只解要播的那几段,一次最多 1 MB,不会整支进内存。
async function video(req, src, k) {
  let head; try { head = new DataView(await src.read(0, 12)); } catch (_) { return new Response('', { status: 503 }); }
  if (head.getUint32(0) !== 0x57475631) return new Response('', { status: 500 });
  const total = Number(head.getBigUint64(4));
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.get('range') || '');
  let s = 0, en = total - 1;
  if (m && (m[1] || m[2])) { if (!m[1]) s = Math.max(0, total - Number(m[2])); else { s = Number(m[1]); if (m[2]) en = Math.min(Number(m[2]), total - 1); } }
  if (s >= total) return new Response('', { status: 416, headers: { 'Content-Range': 'bytes */' + total } });
  const ranged = !!m; if (ranged) en = Math.min(en, s + 1048575, Math.max(Math.floor(s / CHUNK) + 1, Math.floor((src.got - 12) / SEG)) * CHUNK - 1);   // 还在下载:有多少先给多少,至少给一段
  const a = Math.floor(s / CHUNK), b = Math.floor(en / CHUNK), parts = [];
  try {
    for (let i = a; i <= b; i++) {
      const seg = await src.read(12 + i * SEG, Math.min(12 + (i + 1) * SEG, src.size));
      parts.push(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(seg, 0, 12), additionalData: new TextEncoder().encode(String(i)) }, k.aes, new Uint8Array(seg, 12)));
    }
  } catch (_) { return new Response('', { status: 500 }); }
  const body = new Blob(parts).slice(s - a * CHUNK, en - a * CHUNK + 1);
  const h = { 'Content-Type': 'video/mp4', 'Content-Length': String(en - s + 1), 'Accept-Ranges': 'bytes' };
  if (ranged) h['Content-Range'] = `bytes ${s}-${en}/${total}`;
  return new Response(body, { status: ranged ? 206 : 200, headers: h });
}
async function serve(req, path) {
  path = decodeURIComponent(path || 'index.html');
  if (path.endsWith('/')) path += 'index.html';
  const k = await getKeys();
  if (!k) return req.mode === 'navigate' ? Response.redirect(new URL(BASE, self.registration.scope), 302) : new Response('', { status: 401 });
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k.mac, new TextEncoder().encode(path)));
  const name = Array.from(sig.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  const v = await getVers(req.mode === 'navigate');
  const url = BASE + 'd/' + name + '.bin?h=' + (v[name] || 'x' + Date.now());
  const isV = path.endsWith('.mp4');
  const cache = await caches.open(isV ? VCACHE : CACHE);
  let r = await cache.match(url);
  if (!r && !v[name]) r = (await cache.matchAll(BASE + 'd/' + name + '.bin', { ignoreSearch: true })).pop();   // offline: use what we have
  const keep = async (x) => { try { await cache.put(url, new Response(x, { headers: { 'Content-Length': String(x.size) } })); const ks = await cache.keys(); for (const q of ks.slice(0, Math.max(0, ks.length - VKEEP))) await cache.delete(q); } catch (_) {} };
  if (!r && isV && index?.files[name]) {
    const st = stream(url, index.files[name], index, keep), out = await video(req, st, k);
    if (out.ok) return out;   // 中途断了或旧包没了:走下面原本的办法再抓一次
    r = await cache.match(url);
  }
  if (!r) {
    try { r = await fetchPacked(name); } catch (_) { return new Response('', { status: 503 }); }
    if (!r.ok) return new Response('', { status: 404 });
    try { await cache.put(url, r.clone()); if (isV) { const ks = await cache.keys(); for (const q of ks.slice(0, Math.max(0, ks.length - VKEEP))) await cache.delete(q); } } catch (_) {}
  }
  if (isV) return video(req, whole(await r.blob()), k);
  const buf = await r.arrayBuffer();
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(buf, 0, 12) }, k.aes, new Uint8Array(buf, 12));
  } catch (_) { return new Response('', { status: 500 }); }
  const type = TYPES[path.split('.').pop().toLowerCase()] || 'application/octet-stream';
  const total = plain.byteLength;
  const range = req.headers.get('range');
  const m = range && /bytes=(\d*)-(\d*)/.exec(range);
  if (m && (m[1] || m[2])) {
    let s, en;
    if (!m[1]) { s = Math.max(0, total - Number(m[2])); en = total - 1; }
    else { s = Number(m[1]); en = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1; }
    if (s >= total) return new Response('', { status: 416, headers: { 'Content-Range': 'bytes */' + total } });
    return new Response(plain.slice(s, en + 1), { status: 206, headers: { 'Content-Type': type, 'Content-Range': `bytes ${s}-${en}/${total}`, 'Content-Length': String(en - s + 1), 'Accept-Ranges': 'bytes' } });
  }
  return new Response(plain, { status: 200, headers: { 'Content-Type': type, 'Content-Length': String(total), 'Accept-Ranges': 'bytes' } });
}
