/* Service Worker de PDM · Mantenimiento
   - La app (index.html, manifest, íconos) se abre AL INSTANTE desde la copia
     guardada en el celular. En segundo plano se descarga la versión del
     servidor; si cambió, se guarda y la página muestra el aviso "Hay una
     versión nueva · Toca para actualizar". Antes se esperaba a la red hasta
     3 s en cada apertura, que con datos móviles se sentía en todas.
   - Solo la primerísima vez (sin copia guardada) se usa la red, con el
     mismo respaldo de 3 s.
   - Las librerías de Firebase / QR (CDN) se guardan en caché la primera vez y
     después se sirven al instante: ya no se descargan en cada apertura.
   - Firestore, Monday.com y Open-Meteo NO se tocan (van directo a la red).
   ¿Cuándo cambiar CACHE_VERSION?
   - Cambios solo en index.html: NO hace falta. La copia guardada se
     actualiza sola y el usuario ve el aviso para recargar.
   - Cambios en este sw.js, en los íconos, o al cambiar la versión de una
     librería de CDN: SÍ, súbela (pdm-v4 → pdm-v5...). Así se borran las
     cachés viejas y no se acumulan versiones en el celular. */

const CACHE_VERSION = 'pdm-v4';
const APP_CACHE = CACHE_VERSION + '-app';
const CDN_CACHE = CACHE_VERSION + '-cdn';

const APP_SHELL = ['./', './index.html', './manifest.json', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-512-maskable.png'];
const CDN_HOSTS = ['www.gstatic.com', 'cdnjs.cloudflare.com'];
const NETWORK_TIMEOUT_MS = 3000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(APP_CACHE).then((cache) =>
      // Uno por uno: si falta un archivo (p. ej. icon-512) no truena la instalación.
      Promise.all(APP_SHELL.map((url) => cache.add(url).catch(() => null)))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !k.startsWith(CACHE_VERSION)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Librerías de CDN (versión fija en la URL): caché primero.
  if (CDN_HOSTS.includes(url.hostname)) {
    event.respondWith(cacheFirst(req, CDN_CACHE));
    return;
  }

  // Solo se manejan archivos de la propia app; todo lo demás va directo a la red.
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    // Toda navegación (/, /index.html, /#nueva-ot...) usa la misma copia.
    const cachedShell = caches.match('./index.html');
    event.respondWith(cachedShell.then((c) => c || networkWithTimeout(req, './index.html')));
    event.waitUntil(cachedShell.then((c) => c ? refreshShell(req) : null));
    return;
  }
  // manifest, íconos: copia guardada al instante y se actualiza en segundo plano.
  const cachedAsset = caches.match(req, { ignoreSearch: true });
  event.respondWith(cachedAsset.then((c) => c || networkWithTimeout(req)));
  event.waitUntil(cachedAsset.then((c) => c ? refreshAsset(req) : null));
});

/* Baja la versión del servidor (sin usar la caché HTTP del navegador, para
   no recibir una copia vieja de GitHub Pages) y, si es distinta de la que se
   acaba de mostrar, la guarda y avisa a la página. */
async function refreshShell(req) {
  try {
    const res = await fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' });
    if (!res || !res.ok) return;
    // Se vuelve a leer de la caché: la copia de respondWith ya se entregó.
    const cached = await caches.match('./index.html');
    const [fresh, old] = await Promise.all([res.clone().text(), cached ? cached.text() : '']);
    if (fresh === old) return;
    const cache = await caches.open(APP_CACHE);
    await cache.put('./index.html', res);
    const wins = await self.clients.matchAll({ type: 'window' });
    wins.forEach((w) => w.postMessage({ type: 'APP_UPDATED' }));
  } catch (_) { /* sin red: se queda la copia guardada */ }
}
async function refreshAsset(req) {
  try {
    const res = await fetch(req, { cache: 'no-cache' });
    if (res && res.ok) (await caches.open(APP_CACHE)).put(req, res);
  } catch (_) {}
}

async function cacheFirst(req, cacheName) {
  const cached = await caches.match(req);
  if (cached) return cached;
  const res = await fetch(req);
  if (res && (res.ok || res.type === 'opaque')) {
    const cache = await caches.open(cacheName);
    cache.put(req, res.clone());
  }
  return res;
}

/* Red primero, pero si no responde en NETWORK_TIMEOUT_MS se usa la copia en
   caché. La respuesta de red, cuando llega, actualiza la caché para la
   próxima vez. */
function networkWithTimeout(req, fallbackUrl) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => { if (!settled && res) { settled = true; resolve(res); } };

    const fromCache = () => caches.match(req, { ignoreSearch: true })
      .then((c) => c || (fallbackUrl ? caches.match(fallbackUrl) : null));

    const timer = setTimeout(() => fromCache().then(finish), NETWORK_TIMEOUT_MS);

    fetch(req).then((res) => {
      clearTimeout(timer);
      if (res && res.ok) {
        // Los clones se hacen aquí mismo, antes de entregar la respuesta al navegador.
        const copy = res.clone();
        const shellCopy = req.mode === 'navigate' ? res.clone() : null;
        caches.open(APP_CACHE).then((cache) => {
          cache.put(req, copy);
          if (shellCopy) cache.put('./index.html', shellCopy);
        });
      }
      finish(res);
    }).catch(() => {
      clearTimeout(timer);
      fromCache().then((c) => finish(c || new Response('Sin conexión', { status: 503 })));
    });
  });
}
