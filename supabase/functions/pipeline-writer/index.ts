// Supabase Edge Function: pipeline-writer (Fatia 1B — Escritor da Esteira dos Canais)
// Autenticação por header x-pipeline-token (comparação em tempo constante).
// Dono fixo por ambiente via PIPELINE_OWNER_USER_ID; payload com user_id divergente é recusado (403).
// service_role usado exclusivamente aqui no servidor via RPCs SECURITY DEFINER da Fatia 1A.
// Nenhum token ou segredo é impresso em logs ou respostas.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const SERVICE_NAME = 'pipeline-writer';
const SERVICE_VERSION = '1b.1';

const VALID_CHANNELS = new Set([
  'tiktok_dentroem3d',
  'instagram_futureaihub1',
  'youtube_horizonte_codigo'
]);

const VALID_STAGES = new Set([
  'ideia',
  'roteiro',
  'audio',
  'montagem',
  'revisao',
  'aprovacao_lucas',
  'agendado',
  'publicado'
]);

const VALID_PRIORITIES = new Set(['alta', 'media', 'baixa']);

const ITEM_ALLOWED_KEYS = new Set([
  'user_id',
  'id',
  'canal',
  'tema',
  'formato',
  'etapa',
  'agente_responsavel',
  'fonte',
  'prioridade',
  'arquivos',
  'agendado_para',
  'publicado_em',
  'em_curso'
]);

const TRANSITION_ALLOWED_KEYS = new Set([
  'user_id',
  'item_id',
  'dedup_key',
  'para_etapa',
  'ator',
  'fonte',
  'agente_responsavel',
  'em_curso',
  'agendado_para',
  'publicado_em',
  'detalhes',
  'ocorreu_em'
]);

const RESERVE_ALLOWED_KEYS = new Set([
  'user_id',
  'canal',
  'posts_agendados',
  'garantido_ate',
  'fonte',
  'observacao_agenda',
  'atualizado_em'
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, x-pipeline-token',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
};

function jsonRes(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isNonEmptyString(v: unknown, maxLen: number): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.trim().length <= maxLen;
}

function isOptionalString(v: unknown, maxLen: number): v is string | null | undefined {
  if (v === undefined || v === null) return true;
  return typeof v === 'string' && v.trim().length <= maxLen;
}

function isOptionalIsoTimestamp(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > 64) return false;
  return Number.isFinite(Date.parse(v));
}

function isOptionalIsoDate(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v !== 'string' || !ISO_DATE_RE.test(v.trim())) return false;
  const [y, m, d] = v.trim().split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return new Uint8Array(digest);
}

async function timingSafeTokenEqual(provided: string, expected: string): Promise<boolean> {
  if (!provided || !expected) return false;
  const a = await sha256Bytes(provided);
  const b = await sha256Bytes(expected);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function findUnknownKeys(obj: Record<string, unknown>, allowed: Set<string>): string[] {
  return Object.keys(obj).filter((k) => !allowed.has(k));
}

function checkOwnerUserId(obj: Record<string, unknown>, ownerUserId: string): Response | null {
  if (obj.user_id === undefined || obj.user_id === null) return null;
  if (typeof obj.user_id !== 'string' || obj.user_id.trim().toLowerCase() !== ownerUserId.toLowerCase()) {
    return jsonRes({ ok: false, error: 'user_id não autorizado para este token.' }, 403);
  }
  return null;
}

function mapRpcError(err: { code?: string; message?: string } | null): Response {
  const code = String(err?.code || '');
  if (code === '22023' || code === '23514' || code === '22P02') {
    return jsonRes({ ok: false, error: 'Parâmetros inválidos recusados pela validação do banco.' }, 400);
  }
  if (code === 'P0002') {
    return jsonRes({ ok: false, error: 'Item não encontrado para o usuário dono.' }, 404);
  }
  return jsonRes({ ok: false, error: 'Falha ao persistir operação na esteira.' }, 500);
}

async function readJsonBody(req: Request): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; res: Response }> {
  const contentLength = Number(req.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > 32_768) {
    return { ok: false, res: jsonRes({ ok: false, error: 'Payload excede o limite máximo (32 KB).' }, 413) };
  }
  let text = '';
  try {
    text = await req.text();
  } catch {
    return { ok: false, res: jsonRes({ ok: false, error: 'Não foi possível ler o corpo da requisição.' }, 400) };
  }
  if (text.length > 32_768) {
    return { ok: false, res: jsonRes({ ok: false, error: 'Payload excede o limite máximo (32 KB).' }, 413) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, res: jsonRes({ ok: false, error: 'JSON inválido.' }, 400) };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, res: jsonRes({ ok: false, error: 'Payload deve ser um objeto JSON.' }, 400) };
  }
  return { ok: true, data: parsed };
}

function normalizePath(urlStr: string): string {
  const pathname = new URL(urlStr).pathname;
  const stripped = pathname.replace(/^\/functions\/v1/, '').replace(/^\/pipeline-writer(?=\/|$)/, '');
  return stripped.replace(/\/+$/, '') || '/';
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const expectedToken = (Deno.env.get('PIPELINE_WRITER_TOKEN') || '').trim();
  const ownerUserId = (Deno.env.get('PIPELINE_OWNER_USER_ID') || '').trim();
  const isConfigured = Boolean(
    supabaseUrl &&
    serviceRoleKey &&
    expectedToken.length >= 16 &&
    UUID_RE.test(ownerUserId)
  );

  const route = normalizePath(req.url);

  if (route === '/pipeline/health') {
    if (req.method !== 'GET') {
      return jsonRes({ ok: false, error: 'Method not allowed.' }, 405);
    }
    return jsonRes({
      ok: true,
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      configured: isConfigured,
      routes: [
        'GET /pipeline/health',
        'POST /pipeline/items',
        'POST /pipeline/transition',
        'POST /pipeline/reserve'
      ]
    }, 200);
  }

  const isWriteRoute =
    route === '/pipeline/items' ||
    route === '/pipeline/transition' ||
    route === '/pipeline/reserve';

  if (!isWriteRoute) {
    return jsonRes({ ok: false, error: 'Not found.' }, 404);
  }

  if (req.method !== 'POST') {
    return jsonRes({ ok: false, error: 'Method not allowed.' }, 405);
  }

  // Fail-closed: exige token válido e ambiente configurado
  const providedToken = (req.headers.get('x-pipeline-token') || '').trim();
  if (!providedToken) {
    return jsonRes({ ok: false, error: 'Unauthorized.' }, 401);
  }
  if (!isConfigured) {
    return jsonRes({ ok: false, error: 'Serviço não configurado no ambiente.' }, 503);
  }
  const tokenOk = await timingSafeTokenEqual(providedToken, expectedToken);
  if (!tokenOk) {
    return jsonRes({ ok: false, error: 'Unauthorized.' }, 401);
  }

  const bodyResult = await readJsonBody(req);
  if (!bodyResult.ok) return bodyResult.res;
  const body = bodyResult.data;

  const ownerErr = checkOwnerUserId(body, ownerUserId);
  if (ownerErr) return ownerErr;

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  if (route === '/pipeline/items') {
    const unknown = findUnknownKeys(body, ITEM_ALLOWED_KEYS);
    if (unknown.length > 0) {
      return jsonRes({ ok: false, error: `Campos não permitidos: ${unknown.join(', ')}` }, 400);
    }
    if (!isNonEmptyString(body.id, 80)) {
      return jsonRes({ ok: false, error: 'Campo id obrigatório (1..80 chars).' }, 400);
    }
    if (typeof body.canal !== 'string' || !VALID_CHANNELS.has(body.canal)) {
      return jsonRes({ ok: false, error: 'Campo canal inválido.' }, 400);
    }
    if (!isNonEmptyString(body.tema, 240)) {
      return jsonRes({ ok: false, error: 'Campo tema obrigatório (1..240 chars).' }, 400);
    }
    if (!isNonEmptyString(body.formato, 100)) {
      return jsonRes({ ok: false, error: 'Campo formato obrigatório (1..100 chars).' }, 400);
    }
    if (typeof body.etapa !== 'string' || !VALID_STAGES.has(body.etapa)) {
      return jsonRes({ ok: false, error: 'Campo etapa inválido.' }, 400);
    }
    if (!isNonEmptyString(body.agente_responsavel, 100)) {
      return jsonRes({ ok: false, error: 'Campo agente_responsavel obrigatório (1..100 chars).' }, 400);
    }
    if (!isNonEmptyString(body.fonte, 100)) {
      return jsonRes({ ok: false, error: 'Campo fonte obrigatório (1..100 chars).' }, 400);
    }
    const prioridade = body.prioridade === undefined ? 'media' : body.prioridade;
    if (typeof prioridade !== 'string' || !VALID_PRIORITIES.has(prioridade)) {
      return jsonRes({ ok: false, error: 'Campo prioridade inválido.' }, 400);
    }
    const arquivos = body.arquivos === undefined ? [] : body.arquivos;
    if (
      !Array.isArray(arquivos) ||
      arquivos.length > 20 ||
      arquivos.some((a) => typeof a !== 'string' || a.length > 260)
    ) {
      return jsonRes({ ok: false, error: 'Campo arquivos deve ser lista de até 20 strings (<= 260 chars).' }, 400);
    }
    if (!isOptionalIsoTimestamp(body.agendado_para) || !isOptionalIsoTimestamp(body.publicado_em)) {
      return jsonRes({ ok: false, error: 'Campos agendado_para e publicado_em devem ser ISO-8601 ou null.' }, 400);
    }
    if (body.em_curso !== undefined && typeof body.em_curso !== 'boolean') {
      return jsonRes({ ok: false, error: 'Campo em_curso deve ser booleano.' }, 400);
    }

    const { data, error } = await admin.rpc('pipeline_upsert_item', {
      p_user_id: ownerUserId,
      p_id: body.id.trim(),
      p_canal: body.canal,
      p_tema: body.tema.trim(),
      p_formato: body.formato.trim(),
      p_etapa: body.etapa,
      p_agente_responsavel: body.agente_responsavel.trim(),
      p_fonte: body.fonte.trim(),
      p_prioridade: prioridade,
      p_arquivos: arquivos,
      p_agendado_para: body.agendado_para ?? null,
      p_publicado_em: body.publicado_em ?? null,
      p_em_curso: body.em_curso ?? false
    });

    if (error) return mapRpcError(error);
    return jsonRes({ ok: true, result: data }, 200);
  }

  if (route === '/pipeline/transition') {
    const unknown = findUnknownKeys(body, TRANSITION_ALLOWED_KEYS);
    if (unknown.length > 0) {
      return jsonRes({ ok: false, error: `Campos não permitidos: ${unknown.join(', ')}` }, 400);
    }
    if (!isNonEmptyString(body.item_id, 80)) {
      return jsonRes({ ok: false, error: 'Campo item_id obrigatório (1..80 chars).' }, 400);
    }
    if (!isNonEmptyString(body.dedup_key, 160) || body.dedup_key.trim().length < 4) {
      return jsonRes({ ok: false, error: 'Campo dedup_key obrigatório (4..160 chars).' }, 400);
    }
    if (typeof body.para_etapa !== 'string' || !VALID_STAGES.has(body.para_etapa)) {
      return jsonRes({ ok: false, error: 'Campo para_etapa inválido.' }, 400);
    }
    if (!isNonEmptyString(body.ator, 100)) {
      return jsonRes({ ok: false, error: 'Campo ator obrigatório (1..100 chars).' }, 400);
    }
    if (!isNonEmptyString(body.fonte, 100)) {
      return jsonRes({ ok: false, error: 'Campo fonte obrigatório (1..100 chars).' }, 400);
    }
    if (!isOptionalString(body.agente_responsavel, 100)) {
      return jsonRes({ ok: false, error: 'Campo agente_responsavel inválido.' }, 400);
    }
    if (body.em_curso !== undefined && body.em_curso !== null && typeof body.em_curso !== 'boolean') {
      return jsonRes({ ok: false, error: 'Campo em_curso deve ser booleano ou null.' }, 400);
    }
    if (
      !isOptionalIsoTimestamp(body.agendado_para) ||
      !isOptionalIsoTimestamp(body.publicado_em) ||
      !isOptionalIsoTimestamp(body.ocorreu_em)
    ) {
      return jsonRes({ ok: false, error: 'Timestamps devem ser ISO-8601 válidos ou null.' }, 400);
    }
    const detalhes = body.detalhes === undefined ? {} : body.detalhes;
    if (!isPlainObject(detalhes) || JSON.stringify(detalhes).length > 4096) {
      return jsonRes({ ok: false, error: 'Campo detalhes deve ser objeto JSON (<= 4 KB).' }, 400);
    }

    const { data, error } = await admin.rpc('pipeline_transition', {
      p_user_id: ownerUserId,
      p_item_id: body.item_id.trim(),
      p_dedup_key: body.dedup_key.trim(),
      p_para_etapa: body.para_etapa,
      p_ator: body.ator.trim(),
      p_fonte: body.fonte.trim(),
      p_agente_responsavel: typeof body.agente_responsavel === 'string' ? body.agente_responsavel.trim() : null,
      p_em_curso: body.em_curso ?? null,
      p_agendado_para: body.agendado_para ?? null,
      p_publicado_em: body.publicado_em ?? null,
      p_detalhes: detalhes,
      p_ocorreu_em: body.ocorreu_em ?? null
    });

    if (error) return mapRpcError(error);
    return jsonRes({ ok: true, result: data }, 200);
  }

  // POST /pipeline/reserve
  const unknown = findUnknownKeys(body, RESERVE_ALLOWED_KEYS);
  if (unknown.length > 0) {
    return jsonRes({ ok: false, error: `Campos não permitidos: ${unknown.join(', ')}` }, 400);
  }
  if (typeof body.canal !== 'string' || !VALID_CHANNELS.has(body.canal)) {
    return jsonRes({ ok: false, error: 'Campo canal inválido.' }, 400);
  }
  if (
    body.posts_agendados !== null &&
    body.posts_agendados !== undefined &&
    (!Number.isInteger(body.posts_agendados) || Number(body.posts_agendados) < 0 || Number(body.posts_agendados) > 10_000)
  ) {
    return jsonRes({ ok: false, error: 'Campo posts_agendados deve ser inteiro 0..10000 ou null.' }, 400);
  }
  if (!isOptionalIsoDate(body.garantido_ate)) {
    return jsonRes({ ok: false, error: 'Campo garantido_ate deve ser YYYY-MM-DD válido ou null.' }, 400);
  }
  if (!isNonEmptyString(body.fonte, 100)) {
    return jsonRes({ ok: false, error: 'Campo fonte obrigatório (1..100 chars).' }, 400);
  }
  if (!isOptionalString(body.observacao_agenda, 240)) {
    return jsonRes({ ok: false, error: 'Campo observacao_agenda inválido (<= 240 chars).' }, 400);
  }
  if (!isOptionalIsoTimestamp(body.atualizado_em)) {
    return jsonRes({ ok: false, error: 'Campo atualizado_em deve ser ISO-8601 válido ou null.' }, 400);
  }

  const { data, error } = await admin.rpc('pipeline_upsert_reserve', {
    p_user_id: ownerUserId,
    p_canal: body.canal,
    p_posts_agendados: body.posts_agendados ?? null,
    p_garantido_ate: typeof body.garantido_ate === 'string' ? body.garantido_ate.trim() : null,
    p_fonte: body.fonte.trim(),
    p_observacao_agenda: typeof body.observacao_agenda === 'string' ? body.observacao_agenda.trim() : null,
    p_atualizado_em: body.atualizado_em ?? null
  });

  if (error) return mapRpcError(error);
  return jsonRes({ ok: true, result: data }, 200);
});
