/* Muse Central PWA Service Worker (v2)
 * Segurança:
 * - Cacheia SOMENTE o shell estático versionado (nunca respostas de API, tokens ou dados do usuário).
 * - Respeita horário de silêncio e prioridade mínima recebidos do app.
 * - Push na tela bloqueada nunca exibe conteúdo sensível, OTP, token ou corpo de e-mail.
 * - NETWORK_FIRST_PATHS (env-config.js, app.js, pwa-core.js, index.html, manifest) é servido com
 *   `Cache-Control: no-store` pelo servidor local (scripts/serve-pwa.js) e o host do Supabase é
 *   pinado exatamente em pwa/env-config.js (sem fallback para produção). Isso reduz o risco de
 *   shell malicioso via MitM ou comprometimento de staging sem quebrar update/offline (offline cai
 *   para o cache versionado SHELL_CACHE).
 * - O handler de ativação não força espera ativa para não quebrar sessões em andamento; o usuário
 *   ou estratégia explícita pode aguardar nova versão.
 */

const SHELL_CACHE = 'muse-pwa-shell-v6';
const ALLOWED_SW_HOSTS = new Set(['127.0.0.1', 'localhost', 'muse-assistente.pages.dev']);
function isAllowedSwHost() {
  const host = (typeof self !== 'undefined' && self.location && self.location.hostname)
    ? String(self.location.hostname).toLowerCase()
    : '';
  return ALLOWED_SW_HOSTS.has(host);
}
const NETWORK_FIRST_PATHS = new Set([
  '/',
  '/index.html',
  '/env-config.js',
  '/app.js',
  '/pwa-core.js',
  '/manifest.webmanifest'
]);
const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './env-config.js',
  './pwa-core.js',
  './app.js',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png'
];

const SECRET_RE = /(bearer\s+[a-z0-9._-]+|eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}|ghp_[a-zA-Z0-9]{10,}|ya29\.[a-zA-Z0-9._-]+|\b\d{6,8}\b|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/gi;

let notifPrefs = {
  enabled: true,
  minPriority: 'important',
  quietHoursEnabled: true,
  quietStart: '22:00',
  quietEnd: '07:00',
  allowUrgentInQuietHours: false
};

function scrubPushText(input, maxLen) {
  return String(input || '')
    .replace(/[<>]/g, '')
    .replace(SECRET_RE, '[PROTEGIDO]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function isQuietNow(prefs, now = new Date()) {
  if (!prefs || !prefs.quietHoursEnabled) return false;
  const parse = (s, fb) => {
    const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/);
    return m ? Number(m[1]) * 60 + Number(m[2]) : fb;
  };
  const start = parse(prefs.quietStart, 22 * 60);
  const end = parse(prefs.quietEnd, 7 * 60);
  const cur = now.getHours() * 60 + now.getMinutes();
  if (start === end) return false;
  return start < end ? (cur >= start && cur < end) : (cur >= start || cur < end);
}

self.addEventListener('message', (event) => {
  const msg = event && event.data;
  if (msg && msg.type === 'SET_NOTIF_PREFS' && msg.prefs && typeof msg.prefs === 'object') {
    notifPrefs = { ...notifPrefs, ...msg.prefs };
  }
  if (msg && msg.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

// Atualização segura: NÃO chama self.skipWaiting() no install para não quebrar sessões ativas em andamento.
// T8.3: em host desconhecido, não precacheia nada (fail-closed).
self.addEventListener('install', (event) => {
  if (!isAllowedSwHost()) return;
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS))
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
  if (!isAllowedSwHost()) return;
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const isShellEntry = req.mode === 'navigate' || NETWORK_FIRST_PATHS.has(url.pathname);
  if (isShellEntry) {
    // Network-first para shell/env-config: online recebe sempre a versão nova; offline cai para cache versionado
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
    return;
  }
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req))
  );
});

self.addEventListener('push', (event) => {
  // Web Push remoto está FORA do MVP. Ainda assim, se um evento push chegar ao SW,
  // nunca suprimir silenciosamente (exigência Web Push); exibir aviso mínimo sem conteúdo sensível,
  // usando silent:true durante horário de silêncio ou abaixo da prioridade mínima.
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const priority = ['urgent', 'important', 'info'].includes(payload.priority) ? payload.priority : 'info';
  const rank = { info: 1, important: 2, urgent: 3 };
  const minRank = rank[notifPrefs.minPriority] || 2;
  const quietOrMuted = notifPrefs.enabled === false ||
    rank[priority] < minRank ||
    (isQuietNow(notifPrefs, new Date()) && !(notifPrefs.allowUrgentInQuietHours && priority === 'urgent'));

  const sensitive = payload.sensitivity === 'sensitive' || Boolean(payload.requiresApproval) || quietOrMuted;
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
      silent: quietOrMuted,
      icon: './icon-192.png',
      badge: './icon-192.png',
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
