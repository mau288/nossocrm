/* eslint-disable no-restricted-globals */
// Minimal Service Worker (MVP): cache app shell assets for faster launch.
// Note: This does NOT provide offline data sync.

// ARK (19/12/2026): v3. Ate a v2 o "stale-while-revalidate" abaixo valia para TODO GET, inclusive
// os de dados (PostgREST do Supabase em outra origem e /api/*). Como a chave do cache e so a URL,
// cada releitura devolvia a resposta da leitura ANTERIOR: tela um ciclo atrasada (conversas,
// mensagens, configuracoes salvas que so apareciam depois de recarregar) e, em navegador
// compartilhado, resposta de um usuario servida a outro. Agora so arquivo estatico da propria
// origem passa pelo cache. Trocar o nome do cache apaga o antigo no 'activate'.
const CACHE_NAME = 'nossocrm-shell-v3';
const SHELL_URLS = [
  '/',
  '/login',
  '/boards',
  '/inbox',
  '/contacts',
  '/activities',
  '/icons/icon.svg',
  '/icons/maskable.svg',
];

const STATIC_PREFIXES = ['/_next/static/', '/icons/', '/fonts/', '/images/'];
const STATIC_EXT = /\.(?:js|css|woff2?|ttf|otf|svg|png|jpg|jpeg|gif|webp|avif|ico)$/i;

function isStaticAsset(url) {
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith('/api/')) return false;
  return STATIC_PREFIXES.some((p) => url.pathname.startsWith(p)) || STATIC_EXT.test(url.pathname);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.map((k) => (k === CACHE_NAME ? Promise.resolve() : caches.delete(k))))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Network-first for navigations, fallback to cache if offline.
  if (req.mode === 'navigate') {
    if (url.origin !== self.location.origin) return;
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match('/')))
    );
    return;
  }

  // Dados (Supabase, /api, RSC do Next, qualquer outra origem): direto na rede, sem cache.
  if (!isStaticAsset(url)) return;

  // Stale-while-revalidate for static assets.
  event.respondWith(
    caches.match(req).then((cached) => {
      const fetchPromise = fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || fetchPromise;
    })
  );
});
