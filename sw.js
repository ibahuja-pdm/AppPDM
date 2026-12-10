/* Service Worker de PDM · Mantenimiento
   - La app (index.html, manifest, íconos) se abre AL INSTANTE desde la copia
     guardada en el celular. En segundo plano se descarga la versión del
     servidor; si cambió, se guarda y se avisa a la página (APP_UPDATED). La
     página recarga sola si se acaba de abrir y nadie está capturando nada;
     si no, muestra "Hay una versión nueva · Toca para actualizar".
   - También se busca versión nueva cuando la app vuelve del segundo plano
     (la página manda CHECK_UPDATE). Antes solo se revisaba al abrir desde
     cero: en Android la app suele quedarse en memoria y no se enteraba.
   - index.html vive en una caché ESTABLE ('pdm-shell') que no depende de
     CACHE_VERSION. Antes vivía en 'pdm-vN-app': al publicar un sw.js nuevo,
     la versión nueva de index.html que se acababa de bajar se guardaba en la
     caché vieja y la activación la borraba, así que el celular seguía
     mostrando la versión anterior.
   - Solo la primerísima vez (sin copia guardada) se usa la red. Si no
     responde en NO_CACHE_TIMEOUT_MS, se muestra una pantalla de "Conectando"
     con botón de reintentar, en lugar de dejar la pantalla en negro.
   - Las librerías de Firebase / QR / lector de QR / Excel (CDN) se guardan la
     primera vez y se sirven al instante ('pdm-cdn', estable).
   - Firestore, Monday.com y Open-Meteo NO se tocan (van directo a la red).
   ¿Cuándo cambiar CACHE_VERSION?
   - Cambios solo en index.html: NO hace falta.
   - Cambios en este sw.js o en los íconos/manifest: SÍ (pdm-v7 → pdm-v8...). */

const CACHE_VERSION = 'pdm-v7';
const APP_CACHE = CACHE_VERSION + '-app';     // manifest e íconos
const SHELL_CACHE = 'pdm-shell';              // index.html (estable entre versiones)
const CDN_CACHE = 'pdm-cdn';                  // librerías (estable entre versiones)
const SHELL_URL = './index.html';

const STATIC_FILES = ['./manifest.json', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-512-maskable.png'];
const CDN_HOSTS = ['www.gstatic.com', 'cdnjs.cloudflare.com', 'cdn.jsdelivr.net'];
const KEEP_CACHES = [APP_CACHE, SHELL_CACHE, CDN_CACHE];
const INSTALL_FETCH_TIMEOUT_MS = 8000;
const NO_CACHE_TIMEOUT_MS = 10000;
const REFRESH_TIMEOUT_MS = 20000;

function fetchWithTimeout(url, ms, init) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(url, init).then((r) => { clearTimeout(t); resolve(r); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/* Copia guardada de index.html: primero la caché estable y, si no está
   (celular que viene de pdm-v6 o anterior), cualquier caché vieja. */
async function cachedShell() {
  const shell = await caches.open(SHELL_CACHE);
  return (await shell.match(SHELL_URL)) || caches.match(SHELL_URL, { ignoreSearch: true });
}

/* Instalación. Mientras un service worker nuevo se instala, Chrome detiene
   la apertura de la app; por eso NO se espera a la red si ya hay copia
   guardada (se reutiliza y lo nuevo se baja después, en segundo plano). */
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL_CACHE);
    if (!(await shell.match(SHELL_URL))) {
      const old = await caches.match(SHELL_URL, { ignoreSearch: true });
      if (old) {
        await shell.put(SHELL_URL, old);
      } else {
        try {
          const res = await fetchWithTimeout(SHELL_URL, INSTALL_FETCH_TIMEOUT_MS, { cache: 'no-cache' });
          if (res && res.ok && !res.redirected) await shell.put(SHELL_URL, res);
        } catch (_) { /* sin copia y sin red: se reintenta después */ }
      }
    }
    if (!(await shell.match(SHELL_URL))) {
      throw new Error('No se pudo guardar la app; se reintenta en la siguiente apertura');
    }
    const cache = await caches.open(APP_CACHE);
    await Promise.all(STATIC_FILES.map(async (url) => {
      const old = await caches.match(url, { ignoreSearch: true });
      if (old) { await cache.put(url, old); return; }
      try {
        const res = await fetchWithTimeout(url, INSTALL_FETCH_TIMEOUT_MS, { cache: 'no-cache' });
        if (res && res.ok) await cache.put(url, res);
      } catch (_) {}
    }));
    await self.skipWaiting();
  })());
});

/* Activación: pasa las librerías de las cachés viejas de CDN a la estable,
   borra lo viejo y, en segundo plano, revisa si hay index.html nuevo. */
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
    await Promise.all(keys.filter((k) => !KEEP_CACHES.includes(k)).map((k) => caches.delete(k)));
    await self.clients.claim();
    // Sin await: no debe retrasar la apertura.
    refreshStaticFiles();
    refreshShell();
  })());
});

/* Manifest e íconos de la versión nueva, en segundo plano. */
async function refreshStaticFiles() {
  const cache = await caches.open(APP_CACHE);
  await Promise.all(STATIC_FILES.map(async (url) => {
    try {
      const res = await fetchWithTimeout(url, 30000, { cache: 'no-cache' });
      if (res && res.ok) await cache.put(url, res);
    } catch (_) {}
  }));
}

// La página pide revisar al volver del segundo plano (y cada 30 min).
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CHECK_UPDATE') event.waitUntil(refreshShell());
});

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
    const shell = cachedShell();
    event.respondWith(shell.then((c) => c || firstLoad(req)));
    event.waitUntil(shell.then((c) => c ? refreshShell() : null));
    return;
  }
  // manifest, íconos: copia guardada (se renuevan al publicar un sw.js nuevo).
  event.respondWith(caches.match(req, { ignoreSearch: true }).then((c) => c || fetch(req)));
});

/* Baja index.html del servidor (sin la caché HTTP del navegador, para no
   recibir una copia vieja de GitHub Pages) y, si es distinto del guardado,
   lo guarda y avisa a la página. Una sola revisión a la vez. */
let shellCheck = null;
function refreshShell() {
  if (!shellCheck) shellCheck = doRefreshShell().finally(() => { shellCheck = null; });
  return shellCheck;
}
async function doRefreshShell() {
  try {
    const res = await fetchWithTimeout(SHELL_URL, REFRESH_TIMEOUT_MS, { cache: 'no-cache', credentials: 'same-origin' });
    if (!res || !res.ok || res.redirected) return;
    const shell = await caches.open(SHELL_CACHE);
    const cached = await shell.match(SHELL_URL);
    const [fresh, old] = await Promise.all([res.clone().text(), cached ? cached.text() : '']);
    if (fresh === old) return;
    await shell.put(SHELL_URL, res);
    await notifyUpdated();
  } catch (_) { /* sin red: se queda la copia guardada */ }
}

/* Avisa a las ventanas abiertas. Si la página apenas se está creando
   (la revisión terminó antes que ella), se reintenta unos segundos. */
async function notifyUpdated() {
  for (let i = 0; i < 10; i++) {
    const wins = await self.clients.matchAll({ type: 'window' });
    if (wins.length) { wins.forEach((w) => w.postMessage({ type: 'APP_UPDATED' })); return; }
    await new Promise((r) => setTimeout(r, 500));
  }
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
   Si no contesta a tiempo o falla, se muestra la pantalla de "Conectando". */
function firstLoad(req) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    const timer = setTimeout(() => finish(connectingPage()), NO_CACHE_TIMEOUT_MS);
    fetch(req).then((res) => {
      clearTimeout(timer);
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(SHELL_CACHE).then((cache) => cache.put(SHELL_URL, copy));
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
