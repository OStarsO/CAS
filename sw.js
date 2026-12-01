/* sw.js — 离线缓存 + 版本热切换（P1）
   - 首次安装把代码缓存到 BUILD 桶；
   - 页面下载新版本后 postMessage({type:'SWITCH', name}) 切到新桶，旧桶保留用于回滚；
   - 页面启动成功 postMessage({type:'CONFIRM'}) 才删除旧桶；
   - 新版本起不来时页面 postMessage({type:'ROLLBACK'}) 切回旧桶。
   媒体（mp4/webm）一律不拦截、不预缓存：Range 交给浏览器原生处理。 */
const BUILD = 'cas-v20';
const META_CACHE = 'cas-meta';
const ASSETS = [
  './', './index.html', './styles.css', './app.js', './core.js',
  './manifest.webmanifest', './icon.svg'
];
const MEDIA_RE = /\.(mp4|webm|m4a|mp3|m4v)$/i;

async function readMeta() {
  try {
    const c = await caches.open(META_CACHE);
    const r = await c.match('meta.json');
    return r ? await r.json() : {};
  } catch (e) { return {}; }
}
async function writeMeta(m) {
  const c = await caches.open(META_CACHE);
  await c.put('meta.json', new Response(JSON.stringify(m), { headers: { 'Content-Type': 'application/json' } }));
}
async function activeCache() {
  const m = await readMeta();
  return m.active || BUILD;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const c = await caches.open(BUILD);
    /* cache:'reload' 绕过 HTTP 缓存，避免把旧的 app.js 装进新桶 */
    await c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' })));
    const m = await readMeta();
    if (!m.active) { m.active = BUILD; await writeMeta(m); }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const m = await readMeta();
    const keep = new Set([BUILD, META_CACHE, m.active, m.prev].filter(Boolean));
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('cas-') && !keep.has(k)).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const d = event.data || {};
  const port = event.ports && event.ports[0];
  const reply = (obj) => { if (port) port.postMessage(obj); };

  if (d.type === 'SWITCH' && d.name) {
    event.waitUntil((async () => {
      const m = await readMeta();
      if (m.active !== d.name) {
        m.prev = m.active || BUILD;
        m.active = d.name;
        m.version = d.version || '';
        m.switchedAt = Date.now();
        await writeMeta(m);
      }
      reply({ ok: true, active: m.active, prev: m.prev || '' });
    })());
    return;
  }
  if (d.type === 'CONFIRM') {
    event.waitUntil((async () => {
      const m = await readMeta();
      if (m.prev && m.prev !== m.active) { try { await caches.delete(m.prev); } catch (e) { } }
      m.prev = '';
      m.confirmedAt = Date.now();
      m.version = d.version || m.version || '';
      await writeMeta(m);
      reply({ ok: true, active: m.active });
    })());
    return;
  }
  if (d.type === 'ROLLBACK') {
    event.waitUntil((async () => {
      const m = await readMeta();
      if (!m.prev) { reply({ ok: false, reason: 'no-prev' }); return; }
      const bad = m.active;
      m.active = m.prev;
      m.prev = '';
      m.rolledBackFrom = bad;
      m.rolledBackAt = Date.now();
      await writeMeta(m);
      reply({ ok: true, active: m.active });
    })());
    return;
  }
  if (d.type === 'STATUS') {
    event.waitUntil((async () => { reply(await readMeta()); })());
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  /* 媒体请求完全交给浏览器：Range / 分片 / 预加载由媒体栈自己处理 */
  if (req.destination === 'video' || req.destination === 'audio' || MEDIA_RE.test(url.pathname)) return;

  event.respondWith((async () => {
    const name = await activeCache();
    const cache = await caches.open(name);
    let hit = await cache.match(req, { ignoreSearch: true });
    if (!hit && (req.mode === 'navigate' || /\/$/.test(url.pathname) || /index\.html$/.test(url.pathname))) {
      hit = await cache.match(new URL('./index.html', self.location.href).href);
    }
    if (hit) return hit;
    try {
      return await fetch(req);
    } catch (err) {
      /* 网络失败：回退上一版本缓存，保证页面还能打开 */
      const m = await readMeta();
      if (m.prev) {
        const c2 = await caches.open(m.prev);
        const h2 = await c2.match(req, { ignoreSearch: true });
        if (h2) return h2;
      }
      throw err;
    }
  })());
});
