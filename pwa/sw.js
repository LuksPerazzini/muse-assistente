/* Muse Central PWA Service Worker
 * Segurança:
 * - Cacheia SOMENTE o shell estático (nunca respostas de API, tokens ou dados do usuário).
 * - Push na tela bloqueada nunca exibe conteúdo sensível, OTP, token ou corpo de e-mail.
 */

const SHELL_CACHE = 'muse-pwa-shell-v1';
const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.webmanifest',
  './icon.svg'
];

const SECRET_RE = /(bearer\s+[a-z0-9._-]+|eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}|ghp_[a-zA-Z0-9]{10,}|ya29\.[a-zA-Z0-9._-]+|\b\d{6,8}\b|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/gi;

function scrubPushText(input, maxLen) {
  return String(input || '')
    .replace(/[<>]/g, '')
    .replace(SECRET_RE, '[PROTEGIDO]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Nunca intercepta/cacheia chamadas externas (Supabase, APIs, etc.)
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req))
  );
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const priority = ['urgent', 'important', 'info'].includes(payload.priority) ? payload.priority : 'info';
  const sensitive = payload.sensitivity === 'sensitive' || Boolean(payload.requiresApproval);
  const badge = priority === 'urgent' ? 'Urgente' : priority === 'important' ? 'Importante' : 'Atualização';

  const title = `Muse · ${badge}`;
  const body = sensitive
    ? (payload.requiresApproval
      ? 'Nova solicitação aguardando sua aprovação no Muse Central.'
      : 'Nova atualização protegida disponível. Abra o Muse para ver.')
    : scrubPushText(payload.title || payload.summary || 'Nova atualização no Muse Central.', 110);

  const targetUrl = payload.requiresApproval ? './index.html#approvals' : './index.html#timeline';
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: './icon.svg',
      badge: './icon.svg',
      tag: `muse-${priority}`,
      data: { url: targetUrl }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification && event.notification.data && event.notification.data.url) || './index.html';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(target);
      return undefined;
    })
  );
});
