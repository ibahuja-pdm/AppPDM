/* Service Worker de PDM · Mantenimiento
   - La app (index.html, manifest, íconos) se abre AL INSTANTE desde la copia
     guardada en el celular. En segundo plano se descarga la versión del
     servidor; si cambió, se guarda y la página muestra el aviso "Hay una
     versión nueva · Toca para actualizar".
   - Publicar una versión nueva no frena la apertura ni borra la copia
     guardada: la instalación reutiliza lo que ya está en el celular y lo
     nuevo se descarga en segundo plano (ver "Instalación").
   - Solo la primerísima vez (sin copia guardada) se usa la red. Si no
     responde en NO_CACHE_TIMEOUT_MS, se muestra una pantalla de "Conectando"
     con botón de reintentar, en lugar de dejar la pantalla en negro.
   - Las librerías de Firebase / QR / lector de QR / Excel (CDN) se guardan la primera vez
     y se sirven al instante. Su caché no depende de CACHE_VERSION (sus
     direcciones ya incluyen la versión), así que no se vuelven a bajar
     cada vez que se publica un cambio.
   - Firestore, Monday.com y Open-Meteo NO se tocan (van directo a la red).
   ¿Cuándo cambiar CACHE_VERSION?
   - Cambios solo en index.html: NO hace falta. La copia guardada se
     actualiza sola y el usuario ve el aviso para recargar.
   - Cambios en este sw.js o en los íconos: SÍ, súbela (pdm-v6 → pdm-v7...). */

const CACHE_VERSION = 'pdm-v6';
const APP_CACHE = CACHE_VERSION + '-app';
const CDN_CACHE = 'pdm-cdn';                  // estable entre versiones
const SHELL_URL = './index.html';

const APP_SHELL = ['./index.html', './manifest.json', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-512-maskable.png'];
const CDN_HOSTS = ['www.gstatic.com', 'cdnjs.cloudflare.com', 'cdn.jsdelivr.net'];
const INSTALL_FETCH_TIMEOUT_MS = 8000;
const NO_CACHE_TIMEOUT_MS = 10000;
const REFRESH_TIMEOUT_MS = 20000;

function fetchWithTimeout(url, ms, init) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(url, init).then((r) => { clearTimeout(t); resolve(r); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/* Instalación. IMPORTANTE: mientras un service worker nuevo se instala,
   Chrome detiene la apertura de la app hasta que termina. Por eso la
   instalación NO espera a la red cuando ya hay una copia guardada: copia la
   que ya existe (instantáneo) y la versión nueva se descarga después, en
   segundo plano (refreshShell / refreshStaticFiles), con el aviso de
   "Hay una versión nueva". Antes se descargaba todo aquí, sin límite de
   tiempo: con datos móviles débiles, la primera apertura después de cada
   publicación se quedaba en negro.
   Solo la primerísima instalación (sin copia) descarga de la red, con
   límite de tiempo; si no logra guardar index.html, falla y se reintenta
   en la siguiente apertura. */
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE);
    await Promise.all(APP_SHELL.map(async (url) => {
      const old = await caches.match(url, { ignoreSearch: true });
      if (old) { await cache.put(url, old); return; }
      try {
        const res = await fetchWithTimeout(url, INSTALL_FETCH_TIMEOUT_MS, { cache: 'no-cache' });
        if (res && res.ok) await cache.put(url, res);
      } catch (_) { /* sin copia y sin red: se reintenta después */ }
    }));
    if (!(await cache.match(SHELL_URL))) {
      await caches.delete(APP_CACHE);
      throw new Error('No se pudo guardar la app; se reintenta en la siguiente apertura');
    }
    await self.skipWaiting();
  })());
});

/* Activación: primero pasa las librerías de las cachés viejas de CDN a la
   estable (para no volver a bajarlas) y solo después borra lo viejo. */
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const cdn = await caches.open(CDN_CACHE);
    for (const k of keys.filter((k) => /^pdm-v\d+-cdn$/.test(k))) {
      const old = await caches.open(k);
      for (const req of await old.keys()) {
        if (!(await cdn.match(req))) { const r = await old.match(req); if (r) await cdn.put(req, r); }
      }
    }
    await Promise.all(keys.filter((k) => k !== APP_CACHE && k !== CDN_CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
    refreshStaticFiles(); // sin await: no debe retrasar la apertura
  })());
});

/* Manifest e íconos de la versión nueva, en segundo plano y sin prisa. Si
   no hay señal se quedan los guardados y se reintenta en la próxima versión. */
async function refreshStaticFiles() {
  const cache = await caches.open(APP_CACHE);
  await Promise.all(APP_SHELL.filter((u) => u !== SHELL_URL).map(async (url) => {
    try {
      const res = await fetchWithTimeout(url, 30000, { cache: 'no-cache' });
      if (res && res.ok) await cache.put(url, res);
    } catch (_) {}
  }));
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Librerías de CDN (versión fija en la URL): caché primero.
  if (CDN_HOSTS.includes(url.hostname)) {
    event.respondWith(cacheFirst(req));
    return;
  }

  // Solo se manejan archivos de la propia app; todo lo demás va directo a la red.
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    // Toda navegación (/, /index.html, /#nueva-ot...) usa la misma copia.
    const cachedShell = caches.match(SHELL_URL);
    event.respondWith(cachedShell.then((c) => c || firstLoad(req)));
    event.waitUntil(cachedShell.then((c) => c ? refreshShell(req) : null));
    return;
  }
  // manifest, íconos: copia guardada. No se vuelven a pedir en cada apertura:
  // solo cambian al publicar un service worker nuevo, que los descarga al
  // instalarse. (Una actualización en segundo plano colgada por mala señal
  // podía además retrasar la apertura de la app.)
  event.respondWith(caches.match(req, { ignoreSearch: true }).then((c) => c || fetch(req)));
});

/* Baja la versión del servidor (sin usar la caché HTTP del navegador, para
   no recibir una copia vieja de GitHub Pages) y, si es distinta de la que se
   acaba de mostrar, la guarda y avisa a la página. */
async function refreshShell(req) {
  try {
    // Con límite de tiempo: mientras esté pendiente, una versión nueva del
    // service worker no puede activarse.
    const res = await fetchWithTimeout(req.url, REFRESH_TIMEOUT_MS, { cache: 'no-cache', credentials: 'same-origin' });
    if (!res || !res.ok) return;
    // Se vuelve a leer de la caché: la copia de respondWith ya se entregó.
    const cached = await caches.match(SHELL_URL);
    const [fresh, old] = await Promise.all([res.clone().text(), cached ? cached.text() : '']);
    if (fresh === old) return;
    const cache = await caches.open(APP_CACHE);
    await cache.put(SHELL_URL, res);
    const wins = await self.clients.matchAll({ type: 'window' });
    wins.forEach((w) => w.postMessage({ type: 'APP_UPDATED' }));
  } catch (_) { /* sin red: se queda la copia guardada */ }
}

async function cacheFirst(req) {
  const cached = await caches.match(req);
  if (cached) return cached;
  const res = await fetch(req);
  if (res && (res.ok || res.type === 'opaque')) {
    const cache = await caches.open(CDN_CACHE);
    cache.put(req, res.clone());
  }
  return res;
}

/* Primera apertura en este celular (no hay copia guardada): se usa la red.
   Si no contesta a tiempo o falla, se muestra la pantalla de "Conectando"
   en lugar de dejar la pantalla en negro sin explicación. */
function firstLoad(req) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    const timer = setTimeout(() => finish(connectingPage()), NO_CACHE_TIMEOUT_MS);
    fetch(req).then((res) => {
      clearTimeout(timer);
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(APP_CACHE).then((cache) => cache.put(SHELL_URL, copy));
        finish(res);
      } else {
        finish(connectingPage());
      }
    }).catch(() => { clearTimeout(timer); finish(connectingPage()); });
  });
}
function connectingPage() {
  const html = `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>PDM · Mantenimiento</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#000;color:#fff;
font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;text-align:center;padding:24px;box-sizing:border-box}
.s{width:34px;height:34px;border:3px solid #333;border-top-color:#fff;border-radius:50%;margin:0 auto 18px;animation:r .8s linear infinite}
@keyframes r{to{transform:rotate(360deg)}}h1{font-size:19px;margin:0 0 8px}p{color:#9a9aa1;font-size:14px;margin:0 0 22px;line-height:1.4}
button{background:#fff;color:#000;border:0;border-radius:14px;padding:14px 28px;font-size:16px;font-weight:700}</style></head>
<body><div><div class="s"></div><h1>Conectando…</h1>
<p>La señal está débil y la app todavía no se ha descargado en este celular.<br>Se reintenta sola; también puedes tocar el botón.</p>
<button onclick="location.reload()">Reintentar</button></div>
<script>setTimeout(function(){location.reload()},15000);addEventListener('online',function(){location.reload()});</script>
</body></html>`;
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
