// Supabase Edge Function: oauth-broker (Fase 2 — Conectores OAuth oficiais)
// Tokens NUNCA saem do servidor; ficam cifrados em public.oauth_tokens com AES-256-GCM.
// Suporta: Microsoft 365 / Entra ID (corporativo ou pessoal) e Google Calendar.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
const OAUTH_MASTER_KEY = Deno.env.get('MUSE_OAUTH_MASTER_KEY') || '';

const MS_TENANT = Deno.env.get('MICROSOFT_TENANT_ID') || 'organizations';
const MS_CLIENT_ID = Deno.env.get('MICROSOFT_CLIENT_ID') || '';
const MS_CLIENT_SECRET = Deno.env.get('MICROSOFT_CLIENT_SECRET') || '';

const GOOGLE_CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID') || '';
const GOOGLE_CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET') || '';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
};

function jsonRes(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }
  });
}

function htmlRes(title: string, message: string, status = 200) {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(title)}</title>
    <style>body{font-family:Segoe UI,sans-serif;background:#0b1120;color:#e5e7eb;display:grid;place-items:center;height:100vh;margin:0}
    .card{background:#111827;border:1px solid #334155;border-radius:16px;padding:28px;max-width:420px;text-align:center}
    h1{font-size:18px;margin:0 0 10px}p{font-size:13px;color:#94a3b8;line-height:1.5}</style></head>
    <body><div class="card"><h1>${esc(title)}</h1><p>${esc(message)}</p></div></body></html>`;
  return new Response(new TextEncoder().encode(html), {
    status,
    headers: new Headers({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    })
  });
}

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

const DISABLED_BROKER_TOOLS = new Set([
  'microsoft:outlook.send_mail'
]);

const SENSITIVE_BROKER_TOOLS = new Set([
  'google:gmail.send_mail',
  'google:gmail.create_draft',
  'google:gcal.create_event',
  'microsoft:outlook.create_draft',
  'microsoft:outlook.create_event'
]);

const PROVIDER_MIN_READ_SCOPES: Record<string, string[]> = {
  microsoft: [
    'openid',
    'profile',
    'email',
    'offline_access',
    'User.Read',
    'Mail.Read',
    'Calendars.Read',
    'Contacts.Read'
  ],
  google: [
    'openid',
    'email',
    'https://www.googleapis.com/auth/calendar.readonly',
    'https://www.googleapis.com/auth/gmail.readonly'
  ],
  github: [
    'read:user'
  ],
  meta: [
    'instagram_basic',
    'pages_show_list'
  ]
};

const PROVIDER_ALLOWED_SCOPES: Record<string, string[]> = {
  microsoft: [
    'openid',
    'profile',
    'email',
    'offline_access',
    'User.Read',
    'Mail.Read',
    'Calendars.Read',
    'Mail.ReadWrite',
    'Calendars.ReadWrite',
    'Contacts.Read'
  ],
  google: [
    'openid',
    'email',
    'https://www.googleapis.com/auth/calendar.readonly',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.compose',
    'https://www.googleapis.com/auth/gmail.send'
  ],
  github: [
    'read:user',
    'public_repo'
  ],
  meta: [
    'instagram_basic',
    'pages_show_list'
  ]
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveAllowedOAuthScopes(
  provider: string,
  requestedScopes: unknown,
  opts: { consentMode?: string; hasActiveConnection?: boolean } = {}
): { ok: true; scopes: string[] } | { ok: false; status: number; error: string } {
  const allowed = PROVIDER_ALLOWED_SCOPES[provider];
  const minRead = PROVIDER_MIN_READ_SCOPES[provider];
  if (!allowed || !minRead) return { ok: false, status: 400, error: 'Provedor OAuth inválido.' };

  const isIncremental = opts.consentMode === 'incremental';
  if (isIncremental && !opts.hasActiveConnection) {
    return { ok: false, status: 403, error: 'Consentimento incremental exige uma conexão ativa em modo leitura primeiro.' };
  }

  // Menor privilégio: conexão inicial sem lista explícita pede APENAS leitura mínima.
  if (requestedScopes === undefined || requestedScopes === null || (Array.isArray(requestedScopes) && requestedScopes.length === 0)) {
    return { ok: true, scopes: [...minRead] };
  }
  if (!Array.isArray(requestedScopes)) return { ok: false, status: 400, error: 'Lista de escopos inválida.' };
  const allowedSet = new Set(allowed);
  const minReadSet = new Set(minRead);
  const out: string[] = [];
  for (const s of requestedScopes) {
    const clean = String(s || '').trim();
    if (!clean || !allowedSet.has(clean)) {
      return { ok: false, status: 400, error: 'Escopo OAuth fora da allowlist do servidor.' };
    }
    if (!isIncremental && !minReadSet.has(clean)) {
      return {
        ok: false,
        status: 403,
        error: 'Escopo de escrita recusado no primeiro consentimento. Conecte primeiro em leitura mínima e solicite consentimento incremental separado.'
      };
    }
    if (!out.includes(clean)) out.push(clean);
  }
  return { ok: true, scopes: out };
}

function isUnknownOutcomeError(err: unknown): boolean {
  const e = err as { name?: string; code?: string; message?: string };
  const name = String(e?.name || '');
  const msg = String(e?.message || '').toLowerCase();
  return name === 'AbortError' || name === 'TimeoutError' || msg.includes('timeout') || msg.includes('aborted') || msg.includes('network');
}

async function canonicalBrokerParamsHash(provider: string, toolName: string, params: Record<string, unknown>): Promise<string> {
  const cleanProvider = String(provider || '').toLowerCase();
  const key = `${cleanProvider}:${toolName}`;
  const p = params && typeof params === 'object' ? params : {};
  let canonical: Record<string, string> = {};
  if (key === 'google:gmail.send_mail' || key === 'google:gmail.create_draft' || key === 'microsoft:outlook.create_draft') {
    canonical = {
      toEmail: String(p.toEmail || '').trim().toLowerCase(),
      subject: String(p.subject || '').trim(),
      body: String(p.body || '')
    };
  } else if (key === 'google:gcal.create_event') {
    canonical = {
      subject: String(p.subject || 'Compromisso').trim(),
      startIso: String(p.startIso || '').trim(),
      endIso: String(p.endIso || '').trim()
    };
  } else if (key === 'microsoft:outlook.create_event') {
    canonical = {
      subject: String(p.subject || 'Compromisso').trim(),
      startIso: String(p.startIso || '').trim(),
      endIso: String(p.endIso || '').trim(),
      timeZone: String(p.timeZone || 'America/Sao_Paulo').trim()
    };
  } else if (toolName === 'oauth.revoke') {
    canonical = {
      provider: String(p.provider || cleanProvider).trim().toLowerCase()
    };
  }
  return sha256Hex(`${cleanProvider}|${toolName}|${JSON.stringify(canonical)}`);
}

async function sha256B64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return b64url(new Uint8Array(digest));
}

async function getAesKey(): Promise<CryptoKey> {
  if (!OAUTH_MASTER_KEY || OAUTH_MASTER_KEY.length < 32) {
    throw new Error('MUSE_OAUTH_MASTER_KEY não configurada no servidor.');
  }
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(OAUTH_MASTER_KEY));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptSecret(plain: string): Promise<string> {
  const key = await getAesKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
  return `v1:${b64url(iv)}:${b64url(new Uint8Array(ct))}`;
}

async function decryptSecret(enc: string): Promise<string> {
  const parts = String(enc || '').split(':');
  if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('Formato de token cifrado inválido.');
  const fromB64Url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const key = await getAesKey();
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64Url(parts[1]) }, key, fromB64Url(parts[2]));
  return new TextDecoder().decode(plain);
}

function adminClient() {
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
}

async function getAuthenticatedUser(req: Request) {
  const authHeader = req.headers.get('authorization') || '';
  const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!jwt) return null;
  const supa = adminClient();
  const { data, error } = await supa.auth.getUser(jwt);
  if (error || !data?.user) return null;
  return data.user;
}

function getCallbackUrl(provider: string) {
  return `${SUPABASE_URL.replace(/\/+$/, '')}/functions/v1/oauth-broker/oauth/${provider}/callback`;
}

async function ensureValidAccessToken(supa: ReturnType<typeof adminClient>, userId: string, provider: string) {
  const { data: tok, error } = await supa
    .from('oauth_tokens')
    .select('connection_id, access_token_enc, refresh_token_enc, expires_at')
    .eq('user_id', userId)
    .eq('provider', provider)
    .maybeSingle();

  if (error || !tok) throw new Error(`Conector ${provider} não está conectado.`);

  const expMs = tok.expires_at ? Date.parse(tok.expires_at) : 0;
  if (expMs > Date.now() + 60_000) {
    return await decryptSecret(tok.access_token_enc);
  }

  if (!tok.refresh_token_enc) {
    await supa.from('oauth_connections').update({ status: 'expired', last_error: 'Refresh token ausente.' }).eq('id', tok.connection_id);
    throw new Error('Sessão do conector expirou. Reconecte no painel Conexões.');
  }

  const refreshToken = await decryptSecret(tok.refresh_token_enc);
  let tokenUrl = '';
  const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken });

  if (provider === 'microsoft') {
    tokenUrl = `https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/token`;
    form.set('client_id', MS_CLIENT_ID);
    if (MS_CLIENT_SECRET) form.set('client_secret', MS_CLIENT_SECRET);
  } else if (provider === 'google') {
    tokenUrl = 'https://oauth2.googleapis.com/token';
    form.set('client_id', GOOGLE_CLIENT_ID);
    form.set('client_secret', GOOGLE_CLIENT_SECRET);
  } else {
    throw new Error(`Refresh não suportado para ${provider}.`);
  }

  const res = await fetch(tokenUrl, { method: 'POST', body: form });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    await supa.from('oauth_connections').update({ status: 'expired', last_error: 'Falha ao renovar token OAuth.' }).eq('id', tok.connection_id);
    throw new Error('Não foi possível renovar a autorização. Reconecte no painel Conexões.');
  }

  const newExpiresAt = new Date(Date.now() + (Number(body.expires_in) || 3600) * 1000).toISOString();
  await supa.from('oauth_tokens').update({
    access_token_enc: await encryptSecret(body.access_token),
    refresh_token_enc: body.refresh_token ? await encryptSecret(body.refresh_token) : tok.refresh_token_enc,
    expires_at: newExpiresAt,
    updated_at: new Date().toISOString()
  }).eq('connection_id', tok.connection_id);

  await supa.from('oauth_connections').update({
    status: 'active',
    expires_at: newExpiresAt,
    last_health_check_at: new Date().toISOString(),
    last_error: null
  }).eq('id', tok.connection_id);

  return String(body.access_token);
}

async function runProviderTool(provider: string, toolName: string, accessToken: string, params: Record<string, unknown>) {
  if (provider === 'microsoft') {
    const graphHeaders = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
    if (toolName === 'outlook.list_events') {
      const start = String(params.startIso || new Date().toISOString());
      const end = String(params.endIso || new Date(Date.now() + 7 * 86400_000).toISOString());
      const url = `https://graph.microsoft.com/v1.0/me/calendarView?startDateTime=${encodeURIComponent(start)}&endDateTime=${encodeURIComponent(end)}&$top=20&$select=id,subject,start,end,location,organizer`;
      const r = await fetch(url, { headers: graphHeaders });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || 'Erro ao ler agenda Outlook 365.');
      return d.value || [];
    }
    if (toolName === 'outlook.list_inbox') {
      const top = Math.min(20, Math.max(1, Number(params.limit) || 10));
      const url = `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=${top}&$select=id,subject,from,receivedDateTime,isRead,bodyPreview`;
      const r = await fetch(url, { headers: graphHeaders });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || 'Erro ao ler caixa de entrada.');
      return d.value || [];
    }
    if (toolName === 'outlook.create_draft') {
      const r = await fetch('https://graph.microsoft.com/v1.0/me/messages', {
        method: 'POST',
        headers: graphHeaders,
        body: JSON.stringify({
          subject: String(params.subject || ''),
          body: { contentType: 'Text', content: String(params.body || '') },
          toRecipients: params.toEmail ? [{ emailAddress: { address: String(params.toEmail) } }] : []
        })
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || 'Erro ao criar rascunho no Outlook 365.');
      return { id: d.id, webLink: d.webLink };
    }
    if (toolName === 'outlook.create_event') {
      const r = await fetch('https://graph.microsoft.com/v1.0/me/events', {
        method: 'POST',
        headers: graphHeaders,
        body: JSON.stringify({
          subject: String(params.subject || 'Compromisso'),
          start: { dateTime: String(params.startIso), timeZone: String(params.timeZone || 'America/Sao_Paulo') },
          end: { dateTime: String(params.endIso), timeZone: String(params.timeZone || 'America/Sao_Paulo') }
        })
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || 'Erro ao criar evento no Outlook 365.');
      return { id: d.id, webLink: d.webLink };
    }
  }

  if (provider === 'google') {
    const gHeaders = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
    const encodeRfc2822 = (to: string, subject: string, body: string) => {
      const cleanTo = String(to || '').replace(/[\r\n]+/g, ' ').trim();
      const cleanSubj = String(subject || '').replace(/[\r\n]+/g, ' ').trim();
      const encodedSubj = `=?UTF-8?B?${btoa(unescape(encodeURIComponent(cleanSubj)))}?=`;
      const raw = [
        `To: ${cleanTo}`,
        `Subject: ${encodedSubj}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=UTF-8',
        '',
        String(body || '')
      ].join('\r\n');
      return b64url(new TextEncoder().encode(raw));
    };

    if (toolName === 'gcal.list_events') {
      const timeMin = String(params.startIso || new Date().toISOString());
      const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents=true&orderBy=startTime&maxResults=20&timeMin=${encodeURIComponent(timeMin)}`;
      const r = await fetch(url, { headers: gHeaders });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || 'Erro ao ler Google Calendar.');
      return d.items || [];
    }
    if (toolName === 'gcal.create_event') {
      const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
        method: 'POST',
        headers: gHeaders,
        body: JSON.stringify({
          summary: String(params.subject || 'Compromisso'),
          start: { dateTime: String(params.startIso) },
          end: { dateTime: String(params.endIso) }
        })
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || 'Erro ao criar evento no Google Calendar.');
      return { id: d.id, htmlLink: d.htmlLink };
    }
    if (toolName === 'gmail.list_inbox') {
      const maxResults = Math.min(15, Math.max(1, Number(params.limit) || 10));
      const listRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?labelIds=INBOX&maxResults=${maxResults}`, { headers: gHeaders });
      const listData = await listRes.json();
      if (!listRes.ok) throw new Error(listData?.error?.message || 'Erro ao listar Gmail.');
      const ids = Array.isArray(listData.messages) ? listData.messages.slice(0, maxResults) : [];
      const items = [];
      for (const m of ids) {
        const msgRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`, { headers: gHeaders });
        const msg = await msgRes.json().catch(() => ({}));
        if (!msgRes.ok) continue;
        const headers = Array.isArray(msg?.payload?.headers) ? msg.payload.headers : [];
        const getH = (n: string) => (headers.find((h: { name?: string; value?: string }) => String(h.name || '').toLowerCase() === n)?.value) || '';
        items.push({
          id: msg.id,
          subject: getH('subject'),
          from: getH('from'),
          date: getH('date'),
          snippet: msg.snippet || ''
        });
      }
      return items;
    }
    if (toolName === 'gmail.create_draft') {
      const raw = encodeRfc2822(String(params.toEmail || ''), String(params.subject || ''), String(params.body || ''));
      const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
        method: 'POST',
        headers: gHeaders,
        body: JSON.stringify({ message: { raw } })
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || 'Erro ao criar rascunho no Gmail.');
      return { id: d.id };
    }
    if (toolName === 'gmail.send_mail') {
      const raw = encodeRfc2822(String(params.toEmail || ''), String(params.subject || ''), String(params.body || ''));
      const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST',
        headers: gHeaders,
        body: JSON.stringify({ raw })
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error?.message || 'Erro ao enviar e-mail pelo Gmail.');
      return { id: d.id, sent: true };
    }
  }

  throw new Error(`Ferramenta não suportada: ${provider}/${toolName}`);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });

  const url = new URL(req.url);
  const path = url.pathname.replace(/^.*\/oauth-broker/, '') || '/';
  const supa = adminClient();

  try {
    // 1. Iniciar OAuth2 + PKCE
    const startMatch = path.match(/^\/oauth\/(microsoft|google)\/start$/);
    if (req.method === 'POST' && startMatch) {
      const user = await getAuthenticatedUser(req);
      if (!user) return jsonRes({ ok: false, error: 'Não autenticado.' }, 401);
      const provider = startMatch[1];
      const body = await req.json().catch(() => ({}));
      const { data: existingConn } = await supa
        .from('oauth_connections')
        .select('status')
        .eq('user_id', user.id)
        .eq('provider', provider)
        .maybeSingle();
      const hasActiveConnection = Boolean(existingConn && existingConn.status === 'active');
      const consentMode = body && body.consentMode === 'incremental' ? 'incremental' : 'initial';
      const scopeRes = resolveAllowedOAuthScopes(provider, body.scopes, { consentMode, hasActiveConnection });
      if (!scopeRes.ok) return jsonRes({ ok: false, error: scopeRes.error }, scopeRes.status);
      const scopes = scopeRes.scopes;

      const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
      const codeVerifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
      const codeChallenge = await sha256B64Url(codeVerifier);
      const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();

      const { error: stInsErr } = await supa.from('oauth_states').insert({
        state,
        user_id: user.id,
        provider,
        code_verifier_enc: await encryptSecret(codeVerifier),
        expires_at: expiresAt
      });
      if (stInsErr) return jsonRes({ ok: false, error: 'Não foi possível iniciar o estado OAuth.' }, 500);

      const redirectUri = getCallbackUrl(provider);
      let authorizeUrl = '';

      if (provider === 'microsoft') {
        if (!MS_CLIENT_ID) return jsonRes({ ok: false, error: 'MICROSOFT_CLIENT_ID não configurado nos secrets do Supabase.' }, 500);
        const q = new URLSearchParams({
          client_id: MS_CLIENT_ID,
          response_type: 'code',
          redirect_uri: redirectUri,
          response_mode: 'query',
          scope: scopes.join(' '),
          state,
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          prompt: 'select_account'
        });
        authorizeUrl = `https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/authorize?${q.toString()}`;
      } else {
        if (!GOOGLE_CLIENT_ID) return jsonRes({ ok: false, error: 'GOOGLE_CLIENT_ID não configurado nos secrets do Supabase.' }, 500);
        const q = new URLSearchParams({
          client_id: GOOGLE_CLIENT_ID,
          response_type: 'code',
          redirect_uri: redirectUri,
          scope: scopes.join(' '),
          state,
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          access_type: 'offline',
          prompt: 'consent'
        });
        authorizeUrl = `https://accounts.google.com/o/oauth2/v2/auth?${q.toString()}`;
      }

      return jsonRes({ ok: true, authorizeUrl });
    }

    // 2. Callback OAuth2
    const cbMatch = path.match(/^\/oauth\/(microsoft|google)\/callback$/);
    if (req.method === 'GET' && cbMatch) {
      const provider = cbMatch[1];
      const errParam = url.searchParams.get('error');
      if (errParam) {
        return htmlRes('Autorização cancelada', `O provedor retornou: ${errParam}. Você pode fechar esta aba.`, 400);
      }
      const code = url.searchParams.get('code') || '';
      const state = url.searchParams.get('state') || '';
      if (!code || !state) return htmlRes('Parâmetros inválidos', 'Código ou estado ausente.', 400);

      const { data: stRow } = await supa.from('oauth_states').select('*').eq('state', state).eq('provider', provider).maybeSingle();
      if (!stRow || stRow.used_at || Date.parse(stRow.expires_at) <= Date.now()) {
        return htmlRes('Link expirado', 'Esta solicitação OAuth expirou ou já foi usada. Tente conectar novamente pelo Muse.', 400);
      }

      const { error: stUpdErr } = await supa.from('oauth_states').update({ used_at: new Date().toISOString() }).eq('state', state).is('used_at', null);
      if (stUpdErr) return htmlRes('Erro interno', 'Não foi possível validar o estado OAuth.', 500);
      const codeVerifier = await decryptSecret(stRow.code_verifier_enc);
      const redirectUri = getCallbackUrl(provider);

      let tokenUrl = '';
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier
      });

      if (provider === 'microsoft') {
        tokenUrl = `https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/token`;
        form.set('client_id', MS_CLIENT_ID);
        if (MS_CLIENT_SECRET) form.set('client_secret', MS_CLIENT_SECRET);
      } else {
        tokenUrl = 'https://oauth2.googleapis.com/token';
        form.set('client_id', GOOGLE_CLIENT_ID);
        form.set('client_secret', GOOGLE_CLIENT_SECRET);
      }

      const tokRes = await fetch(tokenUrl, { method: 'POST', body: form });
      const tokBody = await tokRes.json().catch(() => ({}));
      if (!tokRes.ok || !tokBody.access_token) {
        return htmlRes('Falha na conexão', 'Não foi possível concluir a troca do token OAuth. Feche esta aba e tente novamente.', 400);
      }

      let accountEmail = '';
      let accountLabel = '';
      if (provider === 'microsoft') {
        const me = await fetch('https://graph.microsoft.com/v1.0/me?$select=displayName,mail,userPrincipalName', {
          headers: { Authorization: `Bearer ${tokBody.access_token}` }
        }).then((r) => r.json()).catch(() => ({}));
        accountEmail = String(me.mail || me.userPrincipalName || '');
        accountLabel = String(me.displayName || accountEmail);
      } else {
        const me = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
          headers: { Authorization: `Bearer ${tokBody.access_token}` }
        }).then((r) => r.json()).catch(() => ({}));
        accountEmail = String(me.email || '');
        accountLabel = String(me.name || accountEmail);
      }

      const expiresAt = new Date(Date.now() + (Number(tokBody.expires_in) || 3600) * 1000).toISOString();
      const grantedScopes = String(tokBody.scope || '').split(/\s+/).filter(Boolean);

      // Confere escopos concedidos contra a allowlist oficial do servidor (Google pode incluir aliases userinfo.*)
      const providerAllowed = new Set([
        ...(PROVIDER_ALLOWED_SCOPES[provider] || []),
        ...(provider === 'google'
          ? ['https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile', 'profile']
          : [])
      ]);
      const unexpectedScopes = grantedScopes.filter((s) => !providerAllowed.has(s));
      if (grantedScopes.length === 0 || unexpectedScopes.length > 0) {
        return htmlRes(
          'Escopos fora da política',
          'Os escopos concedidos pelo provedor não correspondem à allowlist de segurança do servidor. Conexão cancelada.',
          403
        );
      }

      const { data: connRow, error: connErr } = await supa
        .from('oauth_connections')
        .upsert({
          user_id: stRow.user_id,
          provider,
          account_email: accountEmail,
          account_label: accountLabel,
          scopes: grantedScopes,
          status: 'active',
          expires_at: expiresAt,
          last_health_check_at: new Date().toISOString(),
          last_error: null
        }, { onConflict: 'user_id,provider' })
        .select('id')
        .single();

      if (connErr || !connRow) return htmlRes('Erro interno', 'Não foi possível salvar os metadados da conexão.', 500);

      const { error: tokUpsertErr } = await supa.from('oauth_tokens').upsert({
        connection_id: connRow.id,
        user_id: stRow.user_id,
        provider,
        access_token_enc: await encryptSecret(tokBody.access_token),
        refresh_token_enc: tokBody.refresh_token ? await encryptSecret(tokBody.refresh_token) : null,
        expires_at: expiresAt,
        updated_at: new Date().toISOString()
      }, { onConflict: 'connection_id' });
      if (tokUpsertErr) {
        await supa.from('oauth_connections').update({ status: 'error', last_error: 'Falha ao persistir token cifrado.' }).eq('id', connRow.id);
        return htmlRes('Erro interno', 'Não foi possível armazenar o token cifrado com segurança.', 500);
      }

      const { error: audErr } = await supa.from('audit_log').insert({
        user_id: stRow.user_id,
        event_type: 'oauth.connected',
        channel: 'desktop',
        metadata: { provider, scopeCount: grantedScopes.length }
      });
      if (audErr) {
        return htmlRes('Erro de auditoria', 'Conexão salva, mas falhou ao registrar auditoria obrigatória.', 500);
      }

      return htmlRes('Conectado com sucesso!', `${accountLabel || provider} foi conectado ao seu Hub do Muse. Você já pode fechar esta aba e voltar ao app.`);
    }

    // 3. Revogar conexão (exige aprovação de uso único registrada no servidor)
    const revMatch = path.match(/^\/oauth\/(microsoft|google|github|meta)\/revoke$/);
    if (req.method === 'POST' && revMatch) {
      const user = await getAuthenticatedUser(req);
      if (!user) return jsonRes({ ok: false, error: 'Não autenticado.' }, 401);
      const provider = revMatch[1];
      const body = await req.json().catch(() => ({}));
      const approvalId = String((body && body.approvalId) || '').trim();
      if (!approvalId || !UUID_RE.test(approvalId)) {
        return jsonRes({ ok: false, error: 'Aprovação válida e não utilizada é obrigatória para revogar a conexão.' }, 403);
      }
      const paramsHash = await canonicalBrokerParamsHash(provider, 'oauth.revoke', { provider });
      const { data: consumed, error: consumeErr } = await supa.rpc('hub_consume_broker_approval', {
        p_user_id: user.id,
        p_approval_id: approvalId,
        p_provider: provider,
        p_tool: 'oauth.revoke',
        p_params_hash: paramsHash
      });
      if (consumeErr || !consumed || !consumed.ok) {
        return jsonRes({ ok: false, error: 'Aprovação inválida, expirada ou já utilizada.' }, 403);
      }

      let providerRevoked = false;
      try {
        if (provider === 'google') {
          const { data: tok, error: tokErr } = await supa
            .from('oauth_tokens')
            .select('refresh_token_enc, access_token_enc')
            .eq('user_id', user.id)
            .eq('provider', provider)
            .maybeSingle();
          if (tokErr) throw new Error('Falha ao consultar token para revogação.');
          if (tok?.refresh_token_enc || tok?.access_token_enc) {
            const raw = await decryptSecret(tok.refresh_token_enc || tok.access_token_enc);
            const revRes = await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(raw)}`, { method: 'POST' });
            if (!revRes.ok && revRes.status !== 400) {
              throw new Error(`Provedor Google recusou revogação (HTTP ${revRes.status}).`);
            }
            providerRevoked = true;
          }
        }

        const { error: delErr } = await supa.from('oauth_tokens').delete().eq('user_id', user.id).eq('provider', provider);
        if (delErr) throw new Error('Falha ao remover tokens locais no servidor.');

        const { error: updErr } = await supa.from('oauth_connections').update({
          status: 'revoked',
          scopes: [],
          last_error: null
        }).eq('user_id', user.id).eq('provider', provider);
        if (updErr) throw new Error('Falha ao atualizar status da conexão para revogada.');

        const { data: finData, error: finErr } = await supa.rpc('hub_finalize_broker_command', {
          p_user_id: user.id,
          p_command_id: consumed.commandId,
          p_lease: consumed.lease,
          p_outcome: 'completed'
        });
        if (finErr || !finData || !finData.ok) {
          return jsonRes({
            ok: false,
            outcome: 'unknown',
            reconciliationRequired: true,
            finalizeFailed: true,
            providerSucceeded: true,
            error: 'Revogação executada, mas falhou ao finalizar o registro de auditoria no servidor.'
          }, 502);
        }

        return jsonRes({ ok: true, outcome: 'completed', finalizeFailed: false });
      } catch (revErr) {
        // Se o provedor já revogou mas a persistência local falhou, estado local está divergente -> unknown + reconciliação
        const outcome = (providerRevoked || isUnknownOutcomeError(revErr)) ? 'unknown' : 'failed';
        const reconciliationRequired = providerRevoked;
        let finalizeFailed = false;
        try {
          const { data: finData, error: finErr } = await supa.rpc('hub_finalize_broker_command', {
            p_user_id: user.id,
            p_command_id: consumed.commandId,
            p_lease: consumed.lease,
            p_outcome: outcome,
            p_error_message: reconciliationRequired
              ? 'Revogação aplicada no provedor, mas estado local divergiu (reconciliação necessária).'
              : 'Falha ao revogar conexão OAuth.'
          });
          if (finErr || !finData || !finData.ok) finalizeFailed = true;
        } catch {
          finalizeFailed = true;
        }
        return jsonRes({
          ok: false,
          outcome: (finalizeFailed || reconciliationRequired) ? 'unknown' : outcome,
          reconciliationRequired,
          finalizeFailed,
          error: reconciliationRequired
            ? 'Revogação aplicada no provedor, mas estado local divergiu e requer reconciliação.'
            : 'Não foi possível concluir a revogação.'
        }, (outcome === 'unknown' || finalizeFailed) ? 504 : 502);
      }
    }

    // 4. Executar ferramenta do conector (com aprovação atômica server-side e desfecho real)
    const toolMatch = path.match(/^\/tools\/(microsoft|google)\/([^/]+)$/);
    if (req.method === 'POST' && toolMatch) {
      const user = await getAuthenticatedUser(req);
      if (!user) return jsonRes({ ok: false, error: 'Não autenticado.' }, 401);
      const provider = toolMatch[1];
      const toolName = decodeURIComponent(toolMatch[2]);
      const toolKey = `${provider}:${toolName}`;

      if (DISABLED_BROKER_TOOLS.has(toolKey)) {
        return jsonRes({ ok: false, error: 'Ação desabilitada no servidor. Use rascunho e confirmação manual.' }, 403);
      }

      const body = await req.json().catch(() => ({}));
      const params = (body && typeof body.params === 'object' && body.params !== null) ? body.params : {};
      let brokerLease: { commandId: string; lease: string } | null = null;

      if (SENSITIVE_BROKER_TOOLS.has(toolKey)) {
        // Nunca confia em approved/status/paramsHash vindos do cliente.
        const approvalId = String((body && body.approvalId) || '').trim();
        if (!approvalId || !UUID_RE.test(approvalId)) {
          return jsonRes({ ok: false, error: 'Aprovação válida e não utilizada é obrigatória para esta ação.' }, 403);
        }
        const paramsHash = await canonicalBrokerParamsHash(provider, toolName, params);
        const { data: consumed, error: consumeErr } = await supa.rpc('hub_consume_broker_approval', {
          p_user_id: user.id,
          p_approval_id: approvalId,
          p_provider: provider,
          p_tool: toolName,
          p_params_hash: paramsHash
        });
        if (consumeErr || !consumed || !consumed.ok) {
          return jsonRes({ ok: false, error: 'Aprovação inválida, expirada, já utilizada ou incompatível com os parâmetros.' }, 403);
        }
        brokerLease = { commandId: consumed.commandId, lease: consumed.lease };
      }

      try {
        const accessToken = await ensureValidAccessToken(supa, user.id, provider);
        const result = await runProviderTool(provider, toolName, accessToken, params);
        let finalizeFailed = false;
        if (brokerLease) {
          const { data: finData, error: finErr } = await supa.rpc('hub_finalize_broker_command', {
            p_user_id: user.id,
            p_command_id: brokerLease.commandId,
            p_lease: brokerLease.lease,
            p_outcome: 'completed'
          });
          if (finErr || !finData || !finData.ok) finalizeFailed = true;
        }
        if (finalizeFailed) {
          return jsonRes({
            ok: false,
            outcome: 'unknown',
            finalizeFailed: true,
            providerSucceeded: true,
            error: 'Ação executada no provedor, mas falhou ao finalizar o registro de auditoria no servidor.',
            data: result
          }, 502);
        }
        return jsonRes({ ok: true, outcome: 'completed', finalizeFailed: false, data: result });
      } catch (provErr) {
        const unknown = isUnknownOutcomeError(provErr);
        const outcome = unknown ? 'unknown' : 'failed';
        const safeMsg = unknown
          ? 'Resultado desconhecido (timeout ou falha de comunicação com o provedor).'
          : 'O provedor recusou ou falhou ao processar a solicitação.';
        let finalizeFailed = false;
        if (brokerLease) {
          const { data: finData, error: finErr } = await supa.rpc('hub_finalize_broker_command', {
            p_user_id: user.id,
            p_command_id: brokerLease.commandId,
            p_lease: brokerLease.lease,
            p_outcome: outcome,
            p_error_message: safeMsg
          });
          if (finErr || !finData || !finData.ok) finalizeFailed = true;
        }
        return jsonRes({
          ok: false,
          outcome: finalizeFailed ? 'unknown' : outcome,
          finalizeFailed,
          error: safeMsg
        }, (unknown || finalizeFailed) ? 504 : 502);
      }
    }

    return jsonRes({ ok: false, error: 'Rota não encontrada.' }, 404);
  } catch {
    return jsonRes({ ok: false, error: 'Não foi possível processar a solicitação no momento.' }, 500);
  }
});
