// Supabase Edge Function: pwa-push-sender (Proposta para staging — NÃO implantada em produção)
// Exclusiva service_role: lê assinaturas ativas, aplica min_priority e horário de silêncio no servidor
// e envia payload sanitizado sem conteúdo sensível para a tela bloqueada.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
const VAPID_PUBLIC_KEY = Deno.env.get('PWA_VAPID_PUBLIC_KEY') || '';
const VAPID_SUBJECT = Deno.env.get('PWA_VAPID_SUBJECT') || 'mailto:security@muse.local';

const PRIORITY_RANK: Record<string, number> = { info: 1, important: 2, urgent: 3 };
const SECRET_RE = /(bearer\s+[a-z0-9._-]+|eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}|ghp_[a-zA-Z0-9]{10,}|ya29\.[a-zA-Z0-9._-]+|\b\d{6,8}\b|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/gi;

function jsonRes(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

function scrub(text: string, maxLen = 110): string {
  return String(text || '')
    .replace(/[<>]/g, '')
    .replace(SECRET_RE, '[PROTEGIDO]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function isQuietNow(enabled: boolean, startHm: string, endHm: string, nowUtc = new Date(), tzOffsetMin = -180): boolean {
  if (!enabled) return false;
  const parse = (s: string, fb: number) => {
    const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/);
    return m ? Number(m[1]) * 60 + Number(m[2]) : fb;
  };
  const start = parse(startHm, 22 * 60);
  const end = parse(endHm, 7 * 60);
  const localMs = nowUtc.getTime() + tzOffsetMin * 60_000;
  const local = new Date(localMs);
  const cur = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (start === end) return false;
  return start < end ? (cur >= start && cur < end) : (cur >= start || cur < end);
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return jsonRes({ ok: false, error: 'Método não permitido.' }, 405);

  const auth = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!SUPABASE_SERVICE_ROLE_KEY || auth !== SUPABASE_SERVICE_ROLE_KEY) {
    return jsonRes({ ok: false, error: 'Acesso restrito ao servidor.' }, 401);
  }

  const body = await req.json().catch(() => ({}));
  const userId = String(body.userId || '').trim();
  const priority = PRIORITY_RANK[String(body.priority || 'info')] ? String(body.priority) : 'info';
  const sensitivity = String(body.sensitivity || 'personal').toLowerCase();
  const requiresApproval = Boolean(body.requiresApproval);
  if (!userId) return jsonRes({ ok: false, error: 'userId obrigatório.' }, 400);

  const supa = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const { data: subs, error } = await supa
    .from('push_subscriptions')
    .select('id, endpoint, min_priority, quiet_hours_enabled, quiet_start, quiet_end')
    .eq('user_id', userId)
    .is('revoked_at', null);

  if (error) return jsonRes({ ok: false, error: 'Erro ao consultar assinaturas push.' }, 500);

  const safePayload = (sensitivity === 'sensitive' || requiresApproval)
    ? {
        priority,
        sensitivity: 'sensitive',
        requiresApproval,
        title: requiresApproval ? 'Nova aprovação pendente' : 'Atualização protegida',
        summary: 'Abra o Muse Central para visualizar.'
      }
    : {
        priority,
        sensitivity: 'personal',
        requiresApproval: false,
        title: scrub(String(body.title || 'Atualização do projeto'), 72),
        summary: scrub(String(body.summary || 'Abra o Muse Central para detalhes.'), 110)
      };

  const eligible: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const sub of subs || []) {
    const minRank = PRIORITY_RANK[String(sub.min_priority || 'important')] || 2;
    if (PRIORITY_RANK[priority] < minRank) {
      skipped.push({ id: sub.id, reason: 'below_min_priority' });
      continue;
    }
    if (isQuietNow(Boolean(sub.quiet_hours_enabled), String(sub.quiet_start || '22:00'), String(sub.quiet_end || '07:00'))) {
      skipped.push({ id: sub.id, reason: 'quiet_hours' });
      continue;
    }
    eligible.push(sub.id);
  }

  return jsonRes({
    ok: false,
    notImplemented: true,
    error: 'Envio real Web Push (VAPID/RFC 8291) ainda não implementado nesta branch; nenhum push foi enviado.',
    vapidConfigured: Boolean(VAPID_PUBLIC_KEY),
    vapidSubject: VAPID_SUBJECT,
    eligibleCount: eligible.length,
    skippedCount: skipped.length,
    payloadPreview: safePayload
  }, 501);
});
