const CACHE_NAME = 'synop-pwa-v1';
const urlsToCache = [
  './pwa.html',
  './manifest.json'
];

// Install: cache assets
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(urlsToCache))
      .then(() => self.skipWaiting())
  );
});

// Activate: clean old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(cacheNames => {
      return Promise.all(
        cacheNames.filter(name => name !== CACHE_NAME)
          .map(name => caches.delete(name))
      );
    }).then(() => self.clients.claim())
  );
});

// Fetch: serve from cache, fallback to network
self.addEventListener('fetch', (event) => {
  event.respondWith(
    caches.match(event.request)
      .then(response => {
        if (response) return response;
        return fetch(event.request);
      })
  );
});

// ═══════════════════════════════════════════════════════════════
// BACKGROUND SYNC — Queue and retry form submissions
// ═══════════════════════════════════════════════════════════════

const DB_NAME = 'synop_db';
const DB_VERSION = 1;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('submissions')) {
        db.createObjectStore('submissions', { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror = (e) => reject(e);
  });
}

async function getPendingSubmissions() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('submissions', 'readonly');
    const store = tx.objectStore('submissions');
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function deleteSubmission(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('submissions', 'readwrite');
    const store = tx.objectStore('submissions');
    const req = store.delete(id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function flushOutbox() {
  const items = await getPendingSubmissions();
  console.log('[SW] Flushing outbox, items:', items.length);

  for (const item of items) {
    try {
      // Build form data
      const formData = new URLSearchParams();
      Object.entries(item.fields).forEach(([k, v]) => formData.append(k, v));

      const response = await fetch(item.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formData.toString(),
        mode: 'no-cors' // For cross-origin submissions
      });

      // Delete from queue on success (or no-cors opaque response)
      await deleteSubmission(item.id);
      console.log('[SW] Submitted:', item.type, item.url);

      // Notify clients
      const clients = await self.clients.matchAll({ type: 'window' });
      clients.forEach(client => {
        client.postMessage({
          type: 'SYNC_SUCCESS',
          submissionType: item.type,
          url: item.url,
          timestamp: Date.now()
        });
      });
    } catch (err) {
      console.log('[SW] Submit failed, will retry:', err);
      throw err; // Let browser retry with backoff
    }
  }
}

// Handle sync event
self.addEventListener('sync', (event) => {
  if (event.tag === 'synop-submit') {
    console.log('[SW] Background sync triggered:', event.tag);
    event.waitUntil(flushOutbox());
  }
});

// Handle push notifications (if server push is configured)
self.addEventListener('push', (event) => {
  const data = event.data ? event.data.json() : {};
  event.waitUntil(
    self.registration.showNotification(data.title || 'SYNOP Alarm', {
      body: data.body || 'Time to transmit!',
      icon: '',
      badge: '',
      requireInteraction: true,
      vibrate: [500, 200, 500, 200, 500],
      data: data
    })
  );
});

// Handle notification click
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.openWindow('./pwa.html')
  );
});

// Handle messages from main thread
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
