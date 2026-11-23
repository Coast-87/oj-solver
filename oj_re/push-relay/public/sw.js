// sw.js —— 收到推送信号后自己去拉最新一条再弹通知（空载荷策略）
const DB = 'relay-kv';
const STORE = 'kv';

function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function kvGet(k) {
  try {
    const db = await idb();
    return await new Promise((res) => {
      const t = db.transaction(STORE).objectStore(STORE).get(k);
      t.onsuccess = () => res(t.result);
      t.onerror = () => res(null);
    });
  } catch { return null; }
}
async function kvSet(k, v) {
  try {
    const db = await idb();
    await new Promise((res) => {
      const t = db.transaction(STORE, 'readwrite').objectStore(STORE).put(v, k);
      t.onsuccess = () => res();
      t.onerror = () => res();
    });
  } catch {}
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// 页面把 token 推给 SW（localStorage 在 SW 里读不到）
self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'token' && e.data.token) e.waitUntil(kvSet('token', e.data.token));
});

self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let data = { title: '新消息', body: '', tag: 'oj' };
    try {
      const token = await kvGet('token');
      const r = await fetch(`api/messages?since=0&limit=1&token=${encodeURIComponent(token || '')}`, { cache: 'no-store' });
      const j = await r.json();
      if (j && j.messages && j.messages.length) data = j.messages[j.messages.length - 1];
    } catch {}
    await self.registration.showNotification(data.title || '新消息', {
      body: data.body || '',
      tag: data.tag || 'oj',
      renotify: true,
      requireInteraction: false,
      data: { url: '/' },
      icon: 'icon.svg',
      badge: 'icon.svg',
      vibrate: [80, 40, 80],
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil((async () => {
    const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of cs) {
      if ('focus' in c) { try { await c.focus(); return; } catch {} }
    }
    if (self.clients.openWindow) await self.clients.openWindow(url);
  })());
});
