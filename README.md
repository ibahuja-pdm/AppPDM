# PDM · Mantenimiento

PWA de gestión de mantenimiento. Se publica con GitHub Pages desde la raíz de la rama `main`.

Estructura: `index.html`, `sw.js`, `manifest.json`, `.nojekyll` e `icons/`.

Cambiar solo `index.html`: no hace falta tocar `CACHE_VERSION`.
Cambiar `sw.js`, manifest o íconos: subir `CACHE_VERSION` en `sw.js` (pdm-v9 → pdm-v10...).
