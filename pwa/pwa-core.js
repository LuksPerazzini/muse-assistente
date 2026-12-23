/* Dual-environment (Node + Browser UMD) core for Muse Central Mobile/PWA.
 * Zero external dependencies; usa WebCrypto nativo compatível byte-a-byte com o E2EE v2 do desktop.
 */
(function initMusePwaCore(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MusePwaCore = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';

  const TIMELINE_SOURCES = new Set(['all', 'github', 'antigravity', 'muse', 'codex', 'hub']);
  const NOTIFICATION_PRIORITIES = new Set(['urgent', 'important', 'info']);
  const APPROVAL_ACTIONS = new Set(['approve', 'reject', 'request_correction']);
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const SECRET_TOKEN_RE = /(bearer\s+[a-z0-9._-]+|eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}|ghp_[a-zA-Z0-9]{10,}|github_pat_[a-zA-Z0-9_]{10,}|ya29\.[a-zA-Z0-9._-]+|GOCSPX-[a-zA-Z0-9_-]+|sb_secret_[a-zA-Z0-9_-]+)/gi;
  const SECRET_SCRUB_RE = /(bearer\s+[a-z0-9._-]+|eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}|ghp_[a-zA-Z0-9]{10,}|github_pat_[a-zA-Z0-9_]{10,}|ya29\.[a-zA-Z0-9._-]+|GOCSPX-[a-zA-Z0-9_-]+|sb_secret_[a-zA-Z0-9_-]+|\b\d{6,8}\b|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/gi;

  const ENCODER = new TextEncoder();
  const DECODER = new TextDecoder();

  function getSubtleCrypto() {
    const c = (typeof globalThis !== 'undefined' && globalThis.crypto) || null;
    if (!c || !c.subtle) throw new Error('WebCrypto indisponível neste ambiente.');
    return c;
  }

  function bytesToBase64(bytes) {
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(bytes).toString('base64');
    }
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(String(b64), 'base64'));
    }
    const bin = atob(String(b64));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function base64UrlToUtf8(b64url) {
    const pad = b64url.length % 4 === 0 ? '' : '='.repeat(4 - (b64url.length % 4));
    const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + pad;
    return DECODER.decode(base64ToBytes(b64));
  }

  function scrubSensitiveText(text, maxLen = 140) {
    const cleaned = String(text || '')
      .replace(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u061C\uFEFF]/g, '')
      .replace(/[\x00-\x1F\x7F-\x9F]+/g, ' ')
      .replace(/[<>]/g, '')
      .replace(SECRET_SCRUB_RE, '[PROTEGIDO]')
      .replace(/\s+/g, ' ')
      .trim();
    return Number.isFinite(maxLen) ? cleaned.slice(0, maxLen) : cleaned;
  }

  // Sanitiza texto decisório de aprovação SEM alterar destinatários/e-mails/números e SEM truncar;
  // remove apenas controles/bidi e sinaliza se algum token técnico precisou ser ocultado.
  function sanitizeApprovalText(text) {
    const raw = String(text || '')
      .replace(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u061C\uFEFF]/g, '')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]+/g, ' ')
      .trim();
    const hadToken = SECRET_TOKEN_RE.test(raw);
    SECRET_TOKEN_RE.lastIndex = 0;
    const clean = raw.replace(SECRET_TOKEN_RE, '[TOKEN_OCULTO]');
    return { text: clean, redacted: hadToken };
  }

  function verifyApprovalSummaryMatchesParams(tool, summaryText, parsedParams) {
    const cleanTool = String(tool || '').trim();
    const sumLower = String(summaryText || '').toLowerCase();
    if (!cleanTool) {
      return { ok: false, error: 'Ferramenta ausente na aprovação.' };
    }
    if (!parsedParams || typeof parsedParams !== 'object' || Array.isArray(parsedParams)) {
      return { ok: false, error: 'Parâmetros decifrados inválidos.' };
    }
    const requireField = (val, label) => {
      const s = String(val || '').replace(/\s+/g, ' ').trim();
      if (!s) return `Parâmetro decisório obrigatório "${label}" está ausente ou vazio.`;
      if (!sumLower.includes(s.toLowerCase())) {
        return `Resumo diverge do parâmetro real "${label}".`;
      }
      return null;
    };
    const optionalField = (val, label) => {
      const s = String(val || '').replace(/\s+/g, ' ').trim();
      if (!s) return null;
      if (!sumLower.includes(s.toLowerCase())) {
        return `Resumo diverge do parâmetro real "${label}".`;
      }
      return null;
    };

    // T8.3.1: allowlist fechada de campos por ferramenta aprovável na PWA (sem campos decorativos
    // em email.send_draft e device.open_outlook_draft; tipos escalares validados; subject×title sem divergência).
    const PWA_APPROVABLE_SCHEMAS = {
      'gmail.send_mail': ['toEmail', 'subject', 'body'],
      'gmail.create_draft': ['toEmail', 'subject', 'body'],
      'outlook.create_draft': ['toEmail', 'subject', 'body'],
      'email.send_draft': ['draftId'],
      'gcal.create_event': ['subject', 'title', 'startIso', 'endIso', 'location', 'description'],
      'outlook.create_event': ['subject', 'title', 'startIso', 'endIso', 'location', 'description'],
      'oauth.revoke': ['provider'],
      'tasks.delegate': ['toEmail', 'title', 'dueDate', 'notes'],
      'device.request_file': ['docId', 'docName'],
      'device.open_outlook_draft': ['draftId']
    };

    if (cleanTool === 'tasks.bulk_apply' || cleanTool === 'connector.execute_write') {
      return { ok: false, error: `Ferramenta "${cleanTool}" bloqueada para aprovação pela PWA até regra decisória completa (use o desktop).` };
    }
    const allowedKeys = PWA_APPROVABLE_SCHEMAS[cleanTool];
    if (!allowedKeys) {
      return { ok: false, error: `Ferramenta "${cleanTool}" sem regra de aprovação informada na PWA (default-deny; use o desktop).` };
    }
    const allowedSet = new Set(allowedKeys);
    const extraKeys = Object.keys(parsedParams).filter((k) => !allowedSet.has(k));
    if (extraKeys.length > 0) {
      return { ok: false, error: `Parâmetro(s) extra(s) desconhecido(s) recusado(s) na aprovação: ${extraKeys.join(', ')}.` };
    }
    for (const [k, v] of Object.entries(parsedParams)) {
      if (typeof v !== 'string') {
        return { ok: false, error: `Parâmetro "${k}" deve ser texto (string); objeto/array/tipo inválido recusado.` };
      }
    }
    if ((cleanTool === 'gcal.create_event' || cleanTool === 'outlook.create_event') &&
        parsedParams.subject && parsedParams.title &&
        parsedParams.subject.trim() !== parsedParams.title.trim()) {
      return { ok: false, error: 'Não informe "subject" e "title" divergentes no mesmo evento.' };
    }

    let checks = null;
    if (cleanTool === 'gmail.send_mail') {
      checks = [
        requireField(parsedParams.toEmail, 'toEmail'),
        optionalField(parsedParams.subject, 'subject'),
        optionalField(parsedParams.body, 'body')
      ];
    } else if (['gmail.create_draft', 'outlook.create_draft'].includes(cleanTool)) {
      checks = [
        optionalField(parsedParams.toEmail, 'toEmail'),
        requireField(parsedParams.subject || parsedParams.toEmail, 'subject/toEmail'),
        optionalField(parsedParams.body, 'body')
      ];
    } else if (cleanTool === 'email.send_draft') {
      checks = [requireField(parsedParams.draftId, 'draftId')];
    } else if (['gcal.create_event', 'outlook.create_event'].includes(cleanTool)) {
      checks = [
        requireField(parsedParams.startIso, 'startIso'),
        optionalField(parsedParams.subject, 'subject'),
        optionalField(parsedParams.title, 'title'),
        optionalField(parsedParams.endIso, 'endIso'),
        optionalField(parsedParams.location, 'location'),
        optionalField(parsedParams.description, 'description')
      ];
    } else if (cleanTool === 'oauth.revoke') {
      checks = [requireField(parsedParams.provider, 'provider')];
    } else if (cleanTool === 'tasks.delegate') {
      checks = [
        requireField(parsedParams.toEmail, 'toEmail'),
        requireField(parsedParams.title, 'title'),
        optionalField(parsedParams.dueDate, 'dueDate'),
        optionalField(parsedParams.notes, 'notes')
      ];
    } else if (cleanTool === 'device.request_file') {
      checks = [
        requireField(parsedParams.docName || parsedParams.docId, 'doc'),
        optionalField(parsedParams.docId, 'docId'),
        optionalField(parsedParams.docName, 'docName')
      ];
    } else if (cleanTool === 'device.open_outlook_draft') {
      checks = [requireField(parsedParams.draftId, 'draftId')];
    }

    const failed = checks.find(Boolean);
    if (failed) return { ok: false, error: failed };
    return { ok: true };
  }

  function validateUserInputStrict(rawText, { maxLen = 600, minLen = 2, fieldLabel = 'Texto' } = {}) {
    const clean = String(rawText || '')
      .replace(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u061C\uFEFF]/g, '')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]+/g, ' ')
      .trim();
    if (clean.length < minLen) {
      return { ok: false, error: `${fieldLabel} muito curto (mínimo ${minLen} caracteres).` };
    }
    if (clean.length > maxLen) {
      return { ok: false, error: `${fieldLabel} excede o limite de ${maxLen} caracteres; reduza antes de enviar (sem truncamento silencioso).` };
    }
    const hasSecret = SECRET_TOKEN_RE.test(clean);
    SECRET_TOKEN_RE.lastIndex = 0;
    if (hasSecret) {
      return { ok: false, error: `${fieldLabel} contém padrão de token/segredo e foi bloqueado por segurança.` };
    }
    return { ok: true, text: clean };
  }
  // RFC 4648 canônico: IV 12B = 16 chars sem '='; ct+tag >=16B = múltiplo de 4 com padding apenas no fim
  const E2EE_V2_RE = /^e2ee:v2:[A-Za-z0-9+/]{16}:(?:[A-Za-z0-9+/]{4}){5,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;

  function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }

  function isEncryptedEnvelope(value) {
    return typeof value === 'string' && (value.startsWith('e2ee:v2:') || value.startsWith('e2ee:v1:'));
  }

  function isValidE2eeV2Format(value) {
    return typeof value === 'string' && E2EE_V2_RE.test(value);
  }

  async function sha256Hex(input) {
    const c = getSubtleCrypto();
    const digest = await c.subtle.digest('SHA-256', ENCODER.encode(String(input)));
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function computeCommandParamsHash(tool, params) {
    const cleanTool = String(tool || '').trim();
    const payload = cleanTool
      ? stableStringify({ tool: cleanTool, params: params || {} })
      : stableStringify(params || {});
    return sha256Hex(payload);
  }

  async function deriveAesKeyV2(secret) {
    const clean = String(secret || '');
    if (!clean) return null;
    const c = getSubtleCrypto();
    const baseKey = await c.subtle.importKey('raw', ENCODER.encode(clean), 'HKDF', false, ['deriveKey']);
    return c.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: ENCODER.encode('muse-e2ee-salt-v2'),
        info: ENCODER.encode('muse-e2ee-aes256gcm')
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  /**
   * Cifra string no formato exato do desktop (`e2ee:v2:<iv_b64>:<ct+tag_b64>`).
   * Falha fechado se a chave E2EE não estiver disponível (nunca devolve texto puro em campo `*_enc`).
   */
  async function encryptE2eeV2(plaintext, secret) {
    const key = await deriveAesKeyV2(secret);
    if (!key) {
      throw new Error('Chave E2EE ausente; envio bloqueado para não gravar texto puro em campo *_enc.');
    }
    const c = getSubtleCrypto();
    const iv = c.getRandomValues(new Uint8Array(12));
    const ct = await c.subtle.encrypt({ name: 'AES-GCM', iv }, key, ENCODER.encode(String(plaintext)));
    return `e2ee:v2:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ct))}`;
  }

  /**
   * Decifra envelope `e2ee:v2:` compatível com desktop.
   * Nunca retorna ciphertext cru como texto legível.
   */
  async function decryptE2eeV2(value, secret) {
    if (typeof value !== 'string') return { ok: true, text: '', encrypted: false };
    if (!isEncryptedEnvelope(value)) return { ok: true, text: value, encrypted: false };
    if (!value.startsWith('e2ee:v2:')) {
      return { ok: false, text: '🔒 Conteúdo cifrado (formato legado — abra no desktop).', encrypted: true };
    }
    const key = await deriveAesKeyV2(secret);
    if (!key) {
      return { ok: false, text: '🔒 Conteúdo cifrado (desbloqueie sua chave E2EE para ler).', encrypted: true };
    }
    const parts = value.split(':');
    if (parts.length !== 4) {
      return { ok: false, text: '🔒 Conteúdo cifrado inválido.', encrypted: true };
    }
    try {
      const iv = base64ToBytes(parts[2]);
      const combined = base64ToBytes(parts[3]);
      if (iv.length !== 12 || combined.length < 16) {
        return { ok: false, text: '🔒 Conteúdo cifrado inválido.', encrypted: true };
      }
      const c = getSubtleCrypto();
      const plain = await c.subtle.decrypt({ name: 'AES-GCM', iv }, key, combined);
      return { ok: true, text: DECODER.decode(plain), encrypted: true };
    } catch {
      return { ok: false, text: '🔒 Não foi possível decifrar (verifique sua chave E2EE).', encrypted: true };
    }
  }

  async function verifyE2eeSecretAgainstSamples(secret, samples = []) {
    const clean = String(secret || '').trim();
    if (!clean) return { ok: false, verifiedByRecord: false, error: 'Informe a chave E2EE.' };
    const validSamples = (Array.isArray(samples) ? samples : []).filter((s) => isValidE2eeV2Format(s));
    if (validSamples.length === 0) {
      return {
        ok: false,
        verifiedByRecord: false,
        unverifiedNoSamples: true,
        error: 'Sem registros cifrados (e2ee:v2) disponíveis no hub para comprovar que a chave corresponde ao desktop.'
      };
    }
    for (const sample of validSamples.slice(0, 5)) {
      const dec = await decryptE2eeV2(sample, clean);
      if (dec.ok) return { ok: true, verifiedByRecord: true };
    }
    return { ok: false, verifiedByRecord: false, error: 'Chave E2EE incorreta: não foi possível decifrar os registros existentes.' };
  }

  async function formatDisplayField(value, secret, maxLen = 160) {
    if (!value) return '';
    if (isEncryptedEnvelope(value)) {
      const dec = await decryptE2eeV2(value, secret);
      return dec.ok ? scrubSensitiveText(dec.text, maxLen) : dec.text;
    }
    return scrubSensitiveText(value, maxLen);
  }

  function inspectJwtRole(token) {
    const parts = String(token || '').trim().split('.');
    if (parts.length !== 3) return null;
    try {
      const payload = JSON.parse(base64UrlToUtf8(parts[1]));
      return typeof payload.role === 'string' ? payload.role : null;
    } catch {
      return null;
    }
  }

  /**
   * Valida URL/chave pública do Supabase no PWA:
   * - Exige HTTPS (exceto localhost/127.0.0.1 em dev).
   * - Se expectedProjectRef for definido (ex.: ref do projeto oficial/staging), recusa outro host.
   * - Recusa categoricamente `service_role`, `sb_secret_*`, tokens GitHub e OAuth.
   */
  function validatePwaConfig({ supabaseUrl = '', publishableKey = '', expectedProjectRef = '', allowedProjectRefs = null, requireExplicitPin = false } = {}) {
    const cleanUrl = String(supabaseUrl || '').trim();
    const cleanKey = String(publishableKey || '').trim();
    const hasExplicitArray = Array.isArray(allowedProjectRefs);
    const refs = hasExplicitArray
      ? allowedProjectRefs.map((r) => String(r || '').trim().toLowerCase()).filter(Boolean)
      : (String(expectedProjectRef || '').trim() ? [String(expectedProjectRef).trim().toLowerCase()] : []);

    if ((requireExplicitPin || hasExplicitArray) && refs.length === 0) {
      return { ok: false, error: 'Configuração de ambiente inválida ou host não autorizado (env-config.js ausente/vazio).' };
    }

    if (!cleanUrl || !cleanKey) {
      return { ok: false, error: 'Informe a URL do Supabase e a chave pública (publishable/anon).' };
    }

    let parsed;
    try {
      parsed = new URL(cleanUrl);
    } catch {
      return { ok: false, error: 'URL do Supabase inválida.' };
    }

    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) {
      return { ok: false, error: 'A URL do Supabase deve usar HTTPS.' };
    }

    if (refs.length > 0 && !isLocal) {
      const allowedHosts = refs.map((r) => `${r}.supabase.co`);
      if (!allowedHosts.includes(parsed.hostname.toLowerCase())) {
        return { ok: false, error: `Projeto Supabase fora da allowlist do ambiente (${allowedHosts.join(', ')}).` };
      }
    }

    if (/^sb_secret_/i.test(cleanKey) || /^ghp_|^github_pat_|^ya29\.|^GOCSPX-/i.test(cleanKey)) {
      return { ok: false, error: 'Chave secreta/privada recusada. O PWA aceita apenas chave pública (publishable/anon).' };
    }

    const role = inspectJwtRole(cleanKey);
    if (role && role !== 'anon') {
      return { ok: false, error: `Chave com role "${role}" recusada no PWA. Use somente a chave pública anon/publishable.` };
    }

    return {
      ok: true,
      supabaseUrl: parsed.origin,
      publishableKey: cleanKey
    };
  }

  function isWithinQuietHours(prefs = {}, now = new Date()) {
    if (!prefs || !prefs.quietHoursEnabled) return false;
    const parseHm = (str, fallbackMin) => {
      const m = String(str || '').match(/^(\d{1,2}):(\d{2})$/);
      if (!m) return fallbackMin;
      const h = Number(m[1]);
      const min = Number(m[2]);
      if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackMin;
      return h * 60 + min;
    };
    const startMin = parseHm(prefs.quietStart || '22:00', 22 * 60);
    const endMin = parseHm(prefs.quietEnd || '07:00', 7 * 60);
    const dt = now instanceof Date ? now : new Date(now);
    const currentMin = dt.getHours() * 60 + dt.getMinutes();

    if (startMin === endMin) return false;
    if (startMin < endMin) return currentMin >= startMin && currentMin < endMin;
    return currentMin >= startMin || currentMin < endMin;
  }

  function sanitizeLockScreenNotification(event = {}, prefs = {}, now = new Date()) {
    const priority = NOTIFICATION_PRIORITIES.has(event.priority) ? event.priority : 'info';
    const sensitivity = String(event.sensitivity || 'personal').toLowerCase();
    const minPriority = NOTIFICATION_PRIORITIES.has(prefs.minPriority) ? prefs.minPriority : 'important';
    const rank = { info: 1, important: 2, urgent: 3 };

    if (prefs && prefs.enabled === false) return { deliver: false, reason: 'notifications_disabled' };
    if (rank[priority] < rank[minPriority]) return { deliver: false, reason: 'below_min_priority' };
    if (isWithinQuietHours(prefs, now)) {
      const allowUrgent = Boolean(prefs && prefs.allowUrgentInQuietHours && priority === 'urgent');
      if (!allowUrgent) return { deliver: false, reason: 'quiet_hours' };
    }

    const sourceLabel = scrubSensitiveText(event.source || 'hub', 24) || 'hub';
    const badge = priority === 'urgent' ? 'Urgente' : priority === 'important' ? 'Importante' : 'Atualização';

    if (sensitivity === 'sensitive' || event.requiresApproval) {
      return {
        deliver: true,
        notification: {
          title: `Muse · ${badge}`,
          body: event.requiresApproval
            ? 'Nova solicitação aguardando sua aprovação no Muse Central.'
            : 'Nova atualização protegida disponível. Abra o Muse para ver.',
          tag: `muse-${sourceLabel}-${priority}`,
          priority,
          url: event.requiresApproval ? './index.html#approvals' : './index.html#timeline'
        }
      };
    }

    const rawTitle = isEncryptedEnvelope(event.title) ? 'Atualização protegida' : event.title;
    const rawSummary = isEncryptedEnvelope(event.summary) ? 'Abra o Muse Central para detalhes.' : event.summary;
    const safeTitle = scrubSensitiveText(rawTitle || 'Atualização do projeto', 72);
    const safeBody = scrubSensitiveText(rawSummary || 'Abra o Muse Central para detalhes.', 110);
    return {
      deliver: true,
      notification: {
        title: `Muse · ${badge} (${sourceLabel})`,
        body: safeTitle ? `${safeTitle} — ${safeBody}`.slice(0, 120) : safeBody,
        tag: `muse-${sourceLabel}-${priority}`,
        priority,
        url: './index.html#timeline'
      }
    };
  }

  /**
   * Decisão de aprovação:
   * - `approve`/`reject`: RPC `hub_decide_approval`.
   * - `request_correction`: RPC ATÔMICA `hub_request_approval_revision` (cria revisão + rejeita aprovação na mesma transação),
   *   com `p_params_enc` e `p_summary_enc` cifrados em `e2ee:v2:` (nunca texto puro em campo `*_enc`).
   */
  async function buildApprovalDecisionRequest({ approvalId = '', action = '', correctionNote = '', e2eeSecret = '', targetDeviceId = null } = {}) {
    const cleanId = String(approvalId || '').trim();
    const cleanAction = String(action || '').trim().toLowerCase();
    if (!UUID_RE.test(cleanId)) return { ok: false, error: 'ID de aprovação inválido.' };
    if (!APPROVAL_ACTIONS.has(cleanAction)) return { ok: false, error: 'Ação de aprovação inválida.' };

    if (cleanAction === 'approve') {
      return {
        ok: true,
        rpc: 'hub_decide_approval',
        args: { p_approval_id: cleanId, p_decision: 'approved', p_channel: 'pwa' }
      };
    }
    if (cleanAction === 'reject') {
      return {
        ok: true,
        rpc: 'hub_decide_approval',
        args: { p_approval_id: cleanId, p_decision: 'rejected', p_channel: 'pwa' }
      };
    }

    const noteCheck = validateUserInputStrict(correctionNote, { maxLen: 400, minLen: 3, fieldLabel: 'Nota de correção' });
    if (!noteCheck.ok) {
      return { ok: false, error: noteCheck.error };
    }
    const cleanNote = noteCheck.text;
    if (!String(e2eeSecret || '').trim()) {
      return { ok: false, needsE2eeUnlock: true, error: 'Desbloqueie sua chave E2EE antes de enviar revisão cifrada.' };
    }

    const paramsObj = { approvalId: cleanId, note: cleanNote };
    const paramsJson = stableStringify(paramsObj);
    const paramsHash = await sha256Hex(paramsJson);
    const paramsEnc = await encryptE2eeV2(paramsJson, e2eeSecret);
    const summaryEnc = await encryptE2eeV2(`Solicitação de correção (PWA): ${cleanNote}`, e2eeSecret);

    const args = {
      p_approval_id: cleanId,
      p_params_enc: paramsEnc,
      p_params_hash: paramsHash,
      p_summary_enc: summaryEnc,
      p_idempotency_key: `pwa-rev-${cleanId}-${paramsHash.slice(0, 12)}`,
      p_channel: 'pwa'
    };
    if (targetDeviceId && UUID_RE.test(String(targetDeviceId).trim())) {
      args.p_target_device_id = String(targetDeviceId).trim();
    }

    return {
      ok: true,
      rpc: 'hub_request_approval_revision',
      args
    };
  }

  /**
   * Comando texto/voz:
   * - Se origem for `voice`, exige `sttConfidence >= 0.8` OU `visuallyConfirmed === true`.
   * - `confidence: null` NUNCA é tratado como texto; exige confirmação visual explícita.
   * - Cifra `p_params_enc` e `p_summary_enc` com `e2ee:v2:` (nunca envia texto puro em `*_enc`).
   */
  async function buildPwaInstructionCommand({
    text = '',
    inputMode = 'text',
    sttConfidence = null,
    visuallyConfirmed = false,
    e2eeSecret = '',
    targetDeviceId = null,
    bucketKey = ''
  } = {}) {
    const mode = inputMode === 'voice' ? 'voice' : 'text';
    const textCheck = validateUserInputStrict(text, { maxLen: 600, minLen: 2, fieldLabel: 'Instrução' });
    if (!textCheck.ok) {
      return { ok: false, error: textCheck.error };
    }
    const cleanText = textCheck.text;

    if (mode === 'voice') {
      const conf = typeof sttConfidence === 'number' && Number.isFinite(sttConfidence) ? sttConfidence : null;
      if ((conf === null || conf < 0.8) && !visuallyConfirmed) {
        return {
          ok: false,
          needsVisualConfirmation: true,
          transcribedText: cleanText,
          error: 'Confiança da transcrição de voz ausente ou baixa. Revise e marque a confirmação visual antes de enviar.'
        };
      }
    }

    if (!String(e2eeSecret || '').trim()) {
      return { ok: false, needsE2eeUnlock: true, error: 'Desbloqueie sua chave E2EE antes de enviar comando cifrado.' };
    }

    const paramsObj = {
      instruction: cleanText,
      inputMode: mode,
      visuallyConfirmed: Boolean(visuallyConfirmed)
    };
    const paramsJson = stableStringify(paramsObj);
    const paramsHash = await sha256Hex(paramsJson);
    const paramsEnc = await encryptE2eeV2(paramsJson, e2eeSecret);
    const summaryEnc = await encryptE2eeV2(`Instrução remota (${mode}): ${cleanText}`, e2eeSecret);
    const bucket = String(bucketKey || Math.floor(Date.now() / 15_000));

    const args = {
      p_tool: 'pwa.instruction',
      p_params_enc: paramsEnc,
      p_params_hash: paramsHash,
      p_summary_enc: summaryEnc,
      p_source_channel: 'pwa',
      p_idempotency_key: `pwa-cmd-${bucket}-${paramsHash.slice(0, 12)}`
    };
    if (targetDeviceId && UUID_RE.test(String(targetDeviceId).trim())) {
      args.p_target_device_id = String(targetDeviceId).trim();
    }

    return {
      ok: true,
      rpc: 'hub_submit_command',
      args
    };
  }

  function formatProjectStatusSummary(snapshot = null) {
    if (!snapshot || typeof snapshot !== 'object') {
      return {
        branch: '—',
        head: '—',
        ciStatus: 'desconhecido',
        stagingStatus: '—',
        prodStatus: '—',
        blockers: [],
        nextStep: 'Aguardando publicação de status pelo hub.',
        updatedAt: null
      };
    }
    const blockersRaw = Array.isArray(snapshot.blockers) ? snapshot.blockers : [];
    return {
      branch: scrubSensitiveText(snapshot.branch || 'main', 80) || 'main',
      head: scrubSensitiveText(snapshot.head || '—', 40) || '—',
      ciStatus: scrubSensitiveText(snapshot.ci_status || snapshot.ciStatus || 'desconhecido', 32),
      stagingStatus: scrubSensitiveText(snapshot.staging_status || snapshot.stagingStatus || '—', 80),
      prodStatus: scrubSensitiveText(snapshot.prod_status || snapshot.prodStatus || '—', 80),
      blockers: blockersRaw.slice(0, 10).map((b) => scrubSensitiveText(b, 140)).filter(Boolean),
      nextStep: scrubSensitiveText(snapshot.next_step || snapshot.nextStep || 'Sem próximo passo registrado.', 180),
      updatedAt: snapshot.updated_at || snapshot.updatedAt || null
    };
  }

  function normalizeTimelineSource(source) {
    const s = String(source || '').trim().toLowerCase();
    if (s.includes('github') || s.includes('ci')) return 'github';
    if (s.includes('antigravity') || s.includes('agent') || s.includes('local')) return 'antigravity';
    if (s.includes('codex') || s.includes('astra')) return 'codex';
    if (s.includes('muse') || s.includes('google') || s.includes('microsoft')) return 'muse';
    return 'hub';
  }

  async function filterTimelineEvents(events = [], { source = 'all', limit = 40, e2eeSecret = '' } = {}) {
    const cleanSource = TIMELINE_SOURCES.has(String(source || '').toLowerCase())
      ? String(source).toLowerCase()
      : 'all';
    const list = Array.isArray(events) ? events : [];
    const out = [];
    for (const ev of list) {
      if (!ev || typeof ev !== 'object') continue;
      const normalizedSource = normalizeTimelineSource(ev.source);
      if (cleanSource !== 'all' && normalizedSource !== cleanSource) continue;
      const isSensitive = String(ev.sensitivity || '').toLowerCase() === 'sensitive';
      const title = isSensitive
        ? 'Evento protegido'
        : await formatDisplayField(ev.title || ev.title_enc || 'Atualização', e2eeSecret, 120);
      const summary = isSensitive
        ? 'Conteúdo sensível oculto por segurança.'
        : await formatDisplayField(ev.summary || ev.safe_summary_enc || '', e2eeSecret, 160);
      out.push({
        id: String(ev.id || ''),
        source: normalizedSource,
        rawSource: scrubSensitiveText(ev.source || 'hub', 32),
        type: scrubSensitiveText(ev.type || 'event', 64),
        priority: NOTIFICATION_PRIORITIES.has(ev.priority) ? ev.priority : 'info',
        sensitivity: isSensitive ? 'sensitive' : 'personal',
        title,
        summary,
        occurredAt: ev.occurred_at || ev.occurredAt || ev.received_at || null
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  return {
    TIMELINE_SOURCES,
    NOTIFICATION_PRIORITIES,
    APPROVAL_ACTIONS,
    scrubSensitiveText,
    sanitizeApprovalText,
    verifyApprovalSummaryMatchesParams,
    validateUserInputStrict,
    stableStringify,
    isEncryptedEnvelope,
    isValidE2eeV2Format,
    verifyE2eeSecretAgainstSamples,
    sha256Hex,
    computeCommandParamsHash,
    encryptE2eeV2,
    decryptE2eeV2,
    formatDisplayField,
    inspectJwtRole,
    validatePwaConfig,
    isWithinQuietHours,
    sanitizeLockScreenNotification,
    buildApprovalDecisionRequest,
    buildPwaInstructionCommand,
    formatProjectStatusSummary,
    normalizeTimelineSource,
    filterTimelineEvents
  };
});
