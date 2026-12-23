const { safeStorage } = require('electron');
const { createClient } = require('@supabase/supabase-js');
const QRCode = require('qrcode');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Projeto Supabase oficial do Muse Assistente (Publishable Key e publica + protegida por RLS + E2EE AES-256-GCM)
const DEFAULT_SUPABASE_URL = 'https://uvhcjjyphvcnprxxvwih.supabase.co';
const DEFAULT_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_JlAn6kubRrfBzOykQXfsCQ_weiAeNgD';

function isSafeSupabaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
    // Bloqueia IPs literais (IPv4 e IPv6) para evitar SSRF em redes internas / metadata
    if (host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return false;
    return true;
  } catch {
    return false;
  }
}

const MAX_CLOUD_FILE_BYTES = 25 * 1024 * 1024; // 25 MB
const BLOCKED_UPLOAD_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.pif', '.ps1', '.psm1', '.psd1',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.hta', '.lnk',
  '.msc', '.msi', '.msp', '.scr', '.cpl', '.reg', '.jar', '.dll', '.sys'
]);
const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.zip': 'application/zip'
};

function guessMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function deriveLegacyE2eeKey(token) {
  if (!token) return null;
  return crypto.createHash('sha256').update(`muse-e2ee-v1:${token}`, 'utf8').digest();
}

function deriveE2eeKeyV2(secret) {
  if (!secret) return null;
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(String(secret), 'utf8'),
      Buffer.from('muse-e2ee-salt-v2', 'utf8'),
      Buffer.from('muse-e2ee-aes256gcm', 'utf8'),
      32
    )
  );
}

const {
  FILE_MAGIC_V1,
  deriveFileKeyV1,
  encryptFileBuffer,
  decryptFileBuffer
} = require('./lib/e2ee-files.js');

class MuseSupabaseSync {
  constructor(userDataDir, { onTasksSynced, onContactsSynced, onDraftsSynced, onRemindersSynced, onDelegatedSynced, onRemoteMessage, defaultUrl, defaultPublishableKey, allowedProjectRef } = {}) {
    this.dir = path.join(userDataDir, 'assistant-data');
    fs.mkdirSync(this.dir, { recursive: true });
    this.sessionPath = path.join(this.dir, 'supabase-session.enc');
    this.configPath = path.join(this.dir, 'supabase-config.json');
    this.tokenPath = path.join(this.dir, 'sync-token.enc');
    this.allowedProjectRef = allowedProjectRef ? String(allowedProjectRef).trim().toLowerCase() : '';

    if (this.allowedProjectRef) {
      // Fail-closed: quando o perfil exige um projeto específico (ex.: staging), NUNCA faz fallback para produção
      const cleanDefaultUrl = String(defaultUrl || '').trim();
      if (!this._isAllowedProfileUrl(cleanDefaultUrl)) {
        throw new Error(`Configuração inválida para perfil restrito (${this.allowedProjectRef}): defaultUrl ausente ou fora da origem exata permitida.`);
      }
      if (!this._isAllowedProfileKey(defaultPublishableKey)) {
        throw new Error(`Configuração inválida para perfil restrito (${this.allowedProjectRef}): chave privilegiada/inválida recusada.`);
      }
      this.defaultUrl = cleanDefaultUrl;
      this.defaultPublishableKey = String(defaultPublishableKey).trim();
    } else {
      this.defaultUrl = (defaultUrl && isSafeSupabaseUrl(defaultUrl)) ? String(defaultUrl).trim().replace(/\/+$/, '') : DEFAULT_SUPABASE_URL;
      this.defaultPublishableKey = defaultPublishableKey ? String(defaultPublishableKey).trim() : DEFAULT_SUPABASE_PUBLISHABLE_KEY;
    }
    this.onTasksSynced = onTasksSynced || (() => {});
    this.onContactsSynced = onContactsSynced || (() => {});
    this.onDraftsSynced = onDraftsSynced || (() => {});
    this.onRemindersSynced = onRemindersSynced || (() => {});
    this.onDelegatedSynced = onDelegatedSynced || (() => {});
    this.onRemoteMessage = onRemoteMessage || (() => {});

    this.config = this._loadConfig();
    this.whatsappPaired = Boolean(this.config.whatsappPaired);
    this.supabase = null;
    this.user = null;
    this.syncToken = '';
    this.e2eeSecret = '';
    this.e2eeKey = null;
    this.fileKey = null;
    this.legacyE2eeKey = null;
    this.channel = null;
    this._authSub = null;
    this._pullTimers = new Map();

    this._initClient(this.config.url, this.config.publishableKey);
  }

  _isAllowedProfileUrl(rawUrl) {
    const raw = String(rawUrl || '');
    if (!raw || raw !== raw.trim()) return false;
    if (!isSafeSupabaseUrl(raw)) return false;
    if (!this.allowedProjectRef) return true;
    try {
      const parsed = new URL(raw);
      if (parsed.username || parsed.password || parsed.port || /:\d+/.test(raw.slice('https://'.length))) return false;
      if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) return false;
      return parsed.hostname.toLowerCase() === `${this.allowedProjectRef}.supabase.co`;
    } catch {
      return false;
    }
  }

  _isAllowedProfileKey(rawKey) {
    const key = String(rawKey || '').trim();
    if (!key || key.length < 16) return false;
    if (!this.allowedProjectRef) return true;
    if (/^sb_secret_/i.test(key) || /service_role/i.test(key) || /^(ghp_|github_pat_)/i.test(key)) return false;
    const parts = key.split('.');
    if (parts.length === 3) {
      try {
        const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
        const payload = JSON.parse(Buffer.from(b64 + pad, 'base64').toString('utf8'));
        if (payload && typeof payload.role === 'string' && payload.role.toLowerCase() !== 'anon') return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  _loadConfig() {
    try {
      const raw = fs.readFileSync(this.configPath, 'utf8');
      const parsed = JSON.parse(raw);
      const url = String(parsed.url || '').trim().replace(/\/+$/, '');
      const publishableKey = String(parsed.publishableKey || '').trim();
      if (url && publishableKey && this._isAllowedProfileUrl(url) && this._isAllowedProfileKey(publishableKey)) {
        return { url, publishableKey, whatsappPaired: Boolean(parsed.whatsappPaired) };
      }
      if (parsed.whatsappPaired && !this.allowedProjectRef) {
        return {
          url: this.defaultUrl,
          publishableKey: this.defaultPublishableKey,
          whatsappPaired: true
        };
      }
    } catch {}
    return {
      url: this.defaultUrl,
      publishableKey: this.defaultPublishableKey,
      whatsappPaired: false
    };
  }

  _saveConfig(url, publishableKey, whatsappPaired = this.whatsappPaired) {
    const cleanUrl = String(url || this.defaultUrl).trim().replace(/\/+$/, '');
    const cleanKey = String(publishableKey || this.defaultPublishableKey).trim();
    if (!this._isAllowedProfileUrl(cleanUrl)) {
      throw new Error(`URL bloqueada para este perfil (permitido apenas origem exata https://${this.allowedProjectRef}.supabase.co).`);
    }
    if (!this._isAllowedProfileKey(cleanKey)) {
      throw new Error('Chave privilegiada ou inválida bloqueada para este perfil.');
    }
    this.whatsappPaired = Boolean(whatsappPaired);
    this.config = {
      url: cleanUrl,
      publishableKey: cleanKey,
      whatsappPaired: this.whatsappPaired
    };
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), 'utf8');
    } catch {}
  }

  setWhatsAppPaired(paired) {
    this._saveConfig(this.config.url, this.config.publishableKey, Boolean(paired));
    return this.getStatus();
  }

  _initClient(url, publishableKey) {
    this._unsubscribeRealtime();
    if (this._authSub && typeof this._authSub.unsubscribe === 'function') {
      try { this._authSub.unsubscribe(); } catch {}
      this._authSub = null;
    }
    if (!url || !publishableKey) {
      this.supabase = null;
      return;
    }
    this.supabase = createClient(url, publishableKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: true
      }
    });
    try {
      const { data } = this.supabase.auth.onAuthStateChange((event, session) => {
        if ((event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN') && session && session.access_token && session.refresh_token) {
          this._saveSession(session);
        } else if (event === 'SIGNED_OUT') {
          this._clearSession();
        }
      });
      this._authSub = data && data.subscription ? data.subscription : null;
    } catch {}
  }

  _encryptWithKey(value, key) {
    if (value === null || value === undefined || value === '') return value;
    const str = String(value);
    if (!key) {
      throw new Error('Chave E2EE indisponível; envio abortado para evitar texto puro.');
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const combined = Buffer.concat([enc, tag]);
    return `e2ee:v2:${iv.toString('base64')}:${combined.toString('base64')}`;
  }

  _encrypt(value) {
    if (value === null || value === undefined || value === '') return value;
    const str = String(value);
    if (str.startsWith('e2ee:v2:') || str.startsWith('e2ee:v1:')) return str;
    return this._encryptWithKey(str, this.e2eeKey);
  }

  _decryptDetailed(value, { v2Key = this.e2eeKey, v1Key = this.legacyE2eeKey } = {}) {
    if (typeof value !== 'string') {
      return { text: value === null || value === undefined ? '' : String(value), failed: false };
    }
    const isV2 = value.startsWith('e2ee:v2:');
    const isV1 = value.startsWith('e2ee:v1:');
    if (!isV2 && !isV1) return { text: value, failed: false };
    const key = isV2 ? v2Key : (v1Key || v2Key);
    if (!key) return { text: '[Conteúdo criptografado]', failed: true };
    const parts = value.split(':');
    if (parts.length !== 4) return { text: '[Conteúdo criptografado inválido]', failed: true };
    try {
      const iv = Buffer.from(parts[2], 'base64');
      const combined = Buffer.from(parts[3], 'base64');
      if (iv.length !== 12 || combined.length < 16) {
        return { text: '[Conteúdo criptografado inválido]', failed: true };
      }
      const tag = combined.subarray(combined.length - 16);
      const ciphertext = combined.subarray(0, combined.length - 16);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const text = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      return { text, failed: false };
    } catch {
      return { text: '[Conteúdo criptografado indisponível]', failed: true };
    }
  }

  _decrypt(value) {
    return this._decryptDetailed(value).text;
  }

  _writeFileAtomic(filePath, buf) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (fs.existsSync(filePath)) {
      try { fs.copyFileSync(filePath, `${filePath}.bak`); } catch {}
    }
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, filePath);
  }

  _saveLocalCredentials(userId, { authToken, e2eeSecret, legacyToken = '' }) {
    if (!safeStorage.isEncryptionAvailable()) return;
    try {
      const json = JSON.stringify({ userId, authToken, e2eeSecret, legacyToken });
      this._writeFileAtomic(this.tokenPath, safeStorage.encryptString(json));
    } catch {}
  }

  _loadLocalCredentials(expectedUserId) {
    if (!fs.existsSync(this.tokenPath) || !safeStorage.isEncryptionAvailable()) return null;
    try {
      const raw = fs.readFileSync(this.tokenPath);
      const json = safeStorage.decryptString(raw);
      const parsed = JSON.parse(json);
      if (!parsed || parsed.userId !== expectedUserId) return null;
      if (typeof parsed.authToken === 'string' && parsed.authToken.length >= 20) {
        return {
          authToken: parsed.authToken,
          e2eeSecret: typeof parsed.e2eeSecret === 'string' ? parsed.e2eeSecret : '',
          legacyToken: typeof parsed.legacyToken === 'string' ? parsed.legacyToken : ''
        };
      }
      // Compatibilidade com formato V1 ({ userId, token })
      if (typeof parsed.token === 'string' && parsed.token.length >= 20) {
        return {
          authToken: parsed.token,
          e2eeSecret: '',
          legacyToken: parsed.token
        };
      }
    } catch {}
    return null;
  }

  async _fetchAllPages(table, { orderCol = 'created_at', ascending = false, pageSize = 200, maxRows = 5000 } = {}) {
    if (!this.user || !this.supabase) return { ok: false, rows: [], error: 'Não conectado.' };
    const all = [];
    let offset = 0;
    try {
      while (all.length < maxRows) {
        const baseQuery = this.supabase
          .from(table)
          .select('*')
          .eq('owner_id', this.user.id)
          .order(orderCol, { ascending });

        let res;
        if (typeof baseQuery.range === 'function') {
          res = await baseQuery.range(offset, offset + pageSize - 1);
        } else {
          res = await baseQuery.limit(pageSize);
        }
        if (res.error || !Array.isArray(res.data)) {
          return { ok: false, rows: [], error: (res.error && res.error.message) || `Erro ao ler ${table}.` };
        }
        all.push(...res.data);
        if (res.data.length < pageSize || typeof baseQuery.range !== 'function') break;
        offset += pageSize;
      }
      return { ok: true, rows: all };
    } catch (err) {
      return { ok: false, rows: [], error: (err && err.message) || `Falha ao paginar ${table}.` };
    }
  }

  async rotateCredentialsSafely() {
    if (!this.user || !this.supabase || !this.e2eeKey || !this.syncToken) {
      return { ok: false, error: 'Conecte sua conta na nuvem antes de rotacionar as chaves.' };
    }

    const tablesSpec = [
      { table: 'tasks', orderCol: 'created_at', fields: ['title', 'notes'] },
      { table: 'contacts', orderCol: 'created_at', fields: ['name', 'email', 'role_note'] },
      { table: 'email_drafts', orderCol: 'created_at', fields: ['to_email', 'to_name', 'subject', 'body'] },
      { table: 'reminders', orderCol: 'remind_at', fields: ['title'] },
      { table: 'user_files', orderCol: 'created_at', fields: ['name'] }
    ];

    const oldKey = this.e2eeKey;
    const oldLegacyKey = this.legacyE2eeKey;
    const oldAuthToken = this.syncToken;
    const snapshots = [];

    // 1) Baixar e decifrar tudo com a chave antiga
    for (const spec of tablesSpec) {
      const fetched = await this._fetchAllPages(spec.table, { orderCol: spec.orderCol, ascending: true });
      if (!fetched.ok) {
        return { ok: false, error: `Rotação cancelada: falha ao ler ${spec.table}. Nenhuma chave foi alterada.` };
      }
      const decryptedRows = [];
      for (const row of fetched.rows) {
        const plainFields = {};
        for (const f of spec.fields) {
          if (row[f] !== null && row[f] !== undefined && row[f] !== '') {
            const dec = this._decryptDetailed(row[f], { v2Key: oldKey, v1Key: oldLegacyKey });
            if (dec.failed) {
              return {
                ok: false,
                error: `Rotação cancelada: há registro ilegível em ${spec.table}. Chave antiga preservada para evitar perda de dados.`
              };
            }
            plainFields[f] = dec.text;
          } else {
            plainFields[f] = row[f];
          }
        }
        decryptedRows.push({ original: row, plainFields });
      }
      snapshots.push({ spec, rows: decryptedRows });
    }

    // 2) Gerar novo par Auth + E2EE apenas em memória
    const newAuthToken = `muse_auth_${crypto.randomBytes(24).toString('hex')}`;
    const newE2eeSecret = `muse_key_${crypto.randomBytes(32).toString('hex')}`;
    const newKey = deriveE2eeKeyV2(newE2eeSecret);

    const updatedTables = [];
    const rollbackAll = async () => {
      for (const entry of updatedTables) {
        if (entry.originals.length === 0) continue;
        try {
          await this.supabase.from(entry.table).upsert(entry.originals);
        } catch {}
      }
      try { newKey.fill(0); } catch {}
    };

    // 3) Recifrar e enviar para a nuvem
    try {
      for (const snap of snapshots) {
        if (snap.rows.length === 0) continue;
        const reencrypted = snap.rows.map(({ original, plainFields }) => {
          const nextRow = { ...original };
          for (const f of snap.spec.fields) {
            const val = plainFields[f];
            nextRow[f] = val !== null && val !== undefined && val !== ''
              ? this._encryptWithKey(val, newKey)
              : val;
          }
          return nextRow;
        });

        const { error } = await this.supabase.from(snap.spec.table).upsert(reencrypted);
        if (error) {
          await rollbackAll();
          return { ok: false, error: `Falha ao regravar ${snap.spec.table}. Rollback aplicado e chave antiga mantida.` };
        }
        updatedTables.push({
          table: snap.spec.table,
          originals: snap.rows.map((r) => r.original),
          expectedById: new Map(snap.rows.map((r) => [r.original.id, r.plainFields])),
          fields: snap.spec.fields,
          orderCol: snap.spec.orderCol
        });
      }

      // 4) Verificar leitura de volta com a nova chave antes de aposentar a antiga
      for (const entry of updatedTables) {
        const verify = await this._fetchAllPages(entry.table, { orderCol: entry.orderCol, ascending: true });
        if (!verify.ok) {
          await rollbackAll();
          return { ok: false, error: `Falha na verificação de ${entry.table}. Rollback aplicado e chave antiga mantida.` };
        }
        const verifiedMap = new Map(verify.rows.map((r) => [r.id, r]));
        for (const [id, expectedFields] of entry.expectedById.entries()) {
          const row = verifiedMap.get(id);
          if (!row) {
            await rollbackAll();
            return { ok: false, error: `Registro ausente na verificação de ${entry.table}. Rollback aplicado.` };
          }
          for (const f of entry.fields) {
            const exp = expectedFields[f];
            if (exp !== null && exp !== undefined && exp !== '') {
              const dec = this._decryptDetailed(row[f], { v2Key: newKey, v1Key: null });
              if (dec.failed || dec.text !== exp) {
                await rollbackAll();
                return { ok: false, error: `Falha de integridade na verificação de ${entry.table}. Rollback aplicado.` };
              }
            }
          }
        }
      }

      // 5) Só agora registrar o novo token_hash e persistir localmente
      const tokenHash = sha256Hex(newAuthToken);
      const { error: tokErr } = await this.supabase.from('user_sync_tokens').upsert({
        owner_id: this.user.id,
        token_hash: tokenHash,
        e2ee_enabled: true,
        updated_at: new Date().toISOString()
      });
      if (tokErr) {
        await rollbackAll();
        return { ok: false, error: 'Falha ao atualizar hash de autenticação. Rollback aplicado.' };
      }

      this._saveLocalCredentials(this.user.id, {
        authToken: newAuthToken,
        e2eeSecret: newE2eeSecret,
        legacyToken: oldAuthToken
      });
      this.syncToken = newAuthToken;
      this.e2eeSecret = newE2eeSecret;
      this.e2eeKey = newKey;
      if (this.fileKey) { try { this.fileKey.fill(0); } catch {} }
      this.fileKey = deriveFileKeyV1(newE2eeSecret);
      try { oldKey.fill(0); } catch {}
      return { ok: true, authToken: newAuthToken, e2eeSecret: newE2eeSecret };
    } catch {
      await rollbackAll();
      return { ok: false, error: 'Erro inesperado na rotação de chaves. Rollback aplicado e chave antiga mantida.' };
    }
  }

  async ensureSyncToken(forceRotate = false) {
    if (!this.user || !this.supabase) return '';
    if (forceRotate && this.e2eeKey && this.syncToken) {
      const rot = await this.rotateCredentialsSafely();
      if (!rot.ok) {
        throw new Error(rot.error || 'Falha na rotação segura de chaves.');
      }
      return rot.authToken;
    }

    const stored = this._loadLocalCredentials(this.user.id);
    let authToken = (stored && stored.authToken) ? stored.authToken : '';
    let e2eeSecret = (stored && stored.e2eeSecret) ? stored.e2eeSecret : '';
    const legacyToken = (stored && stored.legacyToken) ? stored.legacyToken : '';
    let dirty = false;

    if (!e2eeSecret) {
      e2eeSecret = `muse_key_${crypto.randomBytes(32).toString('hex')}`;
      dirty = true;
    }

    if (!authToken) {
      authToken = `muse_auth_${crypto.randomBytes(24).toString('hex')}`;
      const tokenHash = sha256Hex(authToken);
      const { error } = await this.supabase.from('user_sync_tokens').upsert({
        owner_id: this.user.id,
        token_hash: tokenHash,
        e2ee_enabled: true,
        updated_at: new Date().toISOString()
      });
      if (error) {
        throw new Error(`Erro ao registrar token de sincronização: ${error.message}`);
      }
      dirty = true;
    } else {
      try {
        const tokenHash = sha256Hex(authToken);
        await this.supabase.from('user_sync_tokens').upsert({
          owner_id: this.user.id,
          token_hash: tokenHash,
          e2ee_enabled: true,
          updated_at: new Date().toISOString()
        });
      } catch {}
    }

    if (dirty) {
      this._saveLocalCredentials(this.user.id, { authToken, e2eeSecret, legacyToken });
    }

    this.syncToken = authToken;
    this.e2eeSecret = e2eeSecret;
    this.e2eeKey = deriveE2eeKeyV2(e2eeSecret);
    this.fileKey = deriveFileKeyV1(e2eeSecret);
    this.legacyE2eeKey = legacyToken ? deriveLegacyE2eeKey(legacyToken) : null;
    return authToken;
  }

  getCombinedCredential() {
    if (!this.syncToken || !this.e2eeSecret) return '';
    return `${this.syncToken}.${this.e2eeSecret}`;
  }

  getMaskedCredential() {
    const full = this.getCombinedCredential();
    if (!full) return '';
    return `${full.slice(0, 14)}••••••••${full.slice(-6)}`;
  }

  async getWhatsAppPairing(forceRotate = false) {
    if (!this.user || !this.supabase) {
      return { ok: false, error: 'Conecte sua conta na nuvem primeiro.' };
    }
    try {
      await this.ensureSyncToken(forceRotate);
      const endpoint = `${this.config.url}/functions/v1/muse-sync`;
      const promptText =
        `Muse, o servidor muse-sync agora aceita uma credencial única combinada no header x-muse-sync-token (E2EE v2 com Auth + Chave E2EE separadas internamente no servidor):\n\n` +
        `URL: ${endpoint}\n` +
        `Header único: x-muse-sync-token\n` +
        `Rotas: GET/POST/PATCH/DELETE /tasks, /contacts, /email-drafts, /reminders, /messages, /delegated-tasks, /files.\n` +
        `Quando eu pedir para passar/delegar uma tarefa para um colega (ex: @Jean), use POST /delegated-tasks com to_name (ou to_email), title, priority e due.\n` +
        `Quando eu pedir um arquivo que salvei no PC (PDF, Word, Excel), use GET /files para listar e GET /files/:id/link para gerar o link temporário de download.\n\n` +
        `Me mande o link seguro do cofre para eu cadastrar essa credencial única sem colar aqui no chat!`;
      const waLink = `https://wa.me/?text=${encodeURIComponent(promptText)}`;
      const qrDataUrl = await QRCode.toDataURL(waLink, {
        width: 210,
        margin: 1,
        errorCorrectionLevel: 'M',
        color: { dark: '#0f172a', light: '#ffffff' }
      });
      // Nunca devolve o segredo E2EE em claro para o renderer
      return {
        ok: true,
        qrDataUrl,
        promptText,
        maskedCredential: this.getMaskedCredential(),
        endpoint,
        e2ee: true
      };
    } catch (err) {
      return { ok: false, error: err.message || 'Erro ao gerar QR Code.' };
    }
  }

  _schedulePull(key, fn) {
    const prev = this._pullTimers.get(key);
    if (prev) clearTimeout(prev);
    this._pullTimers.set(
      key,
      setTimeout(() => {
        this._pullTimers.delete(key);
        fn();
      }, 350)
    );
  }

  destroy() {
    for (const t of this._pullTimers.values()) clearTimeout(t);
    this._pullTimers.clear();
    this._unsubscribeRealtime();
    if (this._authSub && typeof this._authSub.unsubscribe === 'function') {
      try { this._authSub.unsubscribe(); } catch {}
      this._authSub = null;
    }
  }

  getStatus() {
    return {
      url: this.config.url || DEFAULT_SUPABASE_URL,
      publishableKey: this.config.publishableKey || DEFAULT_SUPABASE_PUBLISHABLE_KEY,
      isCustomServer: this.config.url !== DEFAULT_SUPABASE_URL,
      connected: Boolean(this.user && this.supabase),
      e2ee: Boolean(this.e2eeKey),
      whatsappPaired: Boolean(this.whatsappPaired),
      email: this.user ? this.user.email : '',
      userId: this.user ? this.user.id : ''
    };
  }

  _saveSession(session) {
    if (!session || !session.access_token || !session.refresh_token) return;
    try {
      const json = JSON.stringify({
        access_token: session.access_token,
        refresh_token: session.refresh_token
      });
      fs.mkdirSync(this.dir, { recursive: true });
      if (!safeStorage.isEncryptionAvailable()) return;
      fs.writeFileSync(this.sessionPath, safeStorage.encryptString(json));
    } catch {}
  }

  _loadSession() {
    if (!fs.existsSync(this.sessionPath) || !safeStorage.isEncryptionAvailable()) return null;
    try {
      const raw = fs.readFileSync(this.sessionPath);
      const json = safeStorage.decryptString(raw);
      return JSON.parse(json);
    } catch {
      return null;
    }
  }

  _clearSession() {
    try { fs.unlinkSync(this.sessionPath); } catch {}
    try { fs.unlinkSync(`${this.sessionPath}.bak`); } catch {}
  }

  _clearLocalCredentials() {
    try { fs.unlinkSync(this.tokenPath); } catch {}
    try { fs.unlinkSync(`${this.tokenPath}.bak`); } catch {}
  }

  async restoreSession() {
    if (!this.supabase) return this.getStatus();
    const saved = this._loadSession();
    if (!saved || !saved.access_token || !saved.refresh_token) return this.getStatus();
    try {
      const { data, error } = await this.supabase.auth.setSession({
        access_token: saved.access_token,
        refresh_token: saved.refresh_token
      });
      if (error || !data || !data.user) {
        this._clearSession();
        return this.getStatus();
      }
      this.user = data.user;
      if (data.session) this._saveSession(data.session);
      await this.ensureSyncToken(false).catch(() => {});
      this._subscribeRealtime();
      await this.pullAll();
    } catch {}
    return this.getStatus();
  }

  async signUp({ url, publishableKey, email, password } = {}) {
    const targetUrl = String(url || this.config.url || DEFAULT_SUPABASE_URL).trim().replace(/\/+$/, '');
    const targetKey = String(publishableKey || this.config.publishableKey || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
    const cleanEmail = String(email || '').trim();
    const cleanPassword = String(password || '');

    if (!isSafeSupabaseUrl(targetUrl)) {
      return { ok: false, error: 'URL do Supabase inválida (exige HTTPS público).' };
    }
    if (!targetKey) {
      return { ok: false, error: 'Publishable Key do Supabase inválida.' };
    }
    if (!cleanEmail || !cleanPassword) {
      return { ok: false, error: 'Informe seu e-mail e crie uma senha (mín. 6 caracteres).' };
    }
    if (cleanPassword.length < 6) {
      return { ok: false, error: 'A senha precisa ter pelo menos 6 caracteres.' };
    }

    try {
      if (targetUrl !== this.config.url || targetKey !== this.config.publishableKey) {
        this._saveConfig(targetUrl, targetKey);
        this._initClient(targetUrl, targetKey);
      }
      const { data, error } = await this.supabase.auth.signUp({
        email: cleanEmail,
        password: cleanPassword
      });
      if (error) return { ok: false, error: error.message };
      if (!data.session) {
        return {
          ok: true,
          needsConfirmation: true,
          message: 'Conta criada! Confirme o link no seu e-mail e depois clique em Entrar.'
        };
      }
      this.user = data.user;
      this._saveSession(data.session);
      await this.ensureSyncToken(false);
      this._subscribeRealtime();
      const all = await this.pullAll();
      return { ok: true, status: this.getStatus(), ...all };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async signIn({ url, publishableKey, email, password } = {}) {
    const targetUrl = String(url || this.config.url || DEFAULT_SUPABASE_URL).trim().replace(/\/+$/, '');
    const targetKey = String(publishableKey || this.config.publishableKey || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim();
    const cleanEmail = String(email || '').trim();
    const cleanPassword = String(password || '');

    if (!isSafeSupabaseUrl(targetUrl)) {
      return { ok: false, error: 'URL do Supabase inválida (exige HTTPS público).' };
    }
    if (!targetKey) {
      return { ok: false, error: 'Publishable Key do Supabase inválida.' };
    }
    if (!cleanEmail || !cleanPassword) {
      return { ok: false, error: 'Informe e-mail e senha.' };
    }

    try {
      if (targetUrl !== this.config.url || targetKey !== this.config.publishableKey) {
        this._saveConfig(targetUrl, targetKey);
        this._initClient(targetUrl, targetKey);
      }
      const { data, error } = await this.supabase.auth.signInWithPassword({
        email: cleanEmail,
        password: cleanPassword
      });
      if (error) return { ok: false, error: error.message };
      this.user = data.user;
      if (data.session) this._saveSession(data.session);
      await this.ensureSyncToken(false);
      this._subscribeRealtime();
      const all = await this.pullAll();
      return { ok: true, status: this.getStatus(), ...all };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  async signOut() {
    this._unsubscribeRealtime();
    try { if (this.supabase) await this.supabase.auth.signOut(); } catch {}
    this.user = null;
    this.syncToken = '';
    this.e2eeSecret = '';
    if (this.e2eeKey) { try { this.e2eeKey.fill(0); } catch {} }
    if (this.fileKey) { try { this.fileKey.fill(0); } catch {} }
    if (this.legacyE2eeKey) { try { this.legacyE2eeKey.fill(0); } catch {} }
    this.e2eeKey = null;
    this.fileKey = null;
    this.legacyE2eeKey = null;
    this._clearSession();
    this._clearLocalCredentials();
    return this.getStatus();
  }

  _unsubscribeRealtime() {
    if (this.channel && this.supabase) {
      try { this.supabase.removeChannel(this.channel); } catch {}
      this.channel = null;
    }
  }

  _subscribeRealtime() {
    this._unsubscribeRealtime();
    if (!this.user || !this.supabase) return;
    this.channel = this.supabase
      .channel('muse-sync-rt')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tasks' }, () =>
        this._schedulePull('tasks', () => this.pullTasks())
      )
      .on('postgres_changes', { event: '*', schema: 'public', table: 'contacts' }, () =>
        this._schedulePull('contacts', () => this.pullContacts())
      )
      .on('postgres_changes', { event: '*', schema: 'public', table: 'email_drafts' }, () =>
        this._schedulePull('drafts', () => this.pullEmailDrafts())
      )
      .on('postgres_changes', { event: '*', schema: 'public', table: 'reminders' }, () =>
        this._schedulePull('reminders', () => this.pullReminders())
      )
      .on('postgres_changes', { event: '*', schema: 'public', table: 'delegated_tasks' }, () =>
        this._schedulePull('delegated', () => this.pullDelegatedTasks())
      )
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, (payload) => {
        if (payload && payload.new && payload.new.source !== 'electron') {
          if (!this.whatsappPaired) this.setWhatsAppPaired(true);
          this.onRemoteMessage({
            ...payload.new,
            content: this._decrypt(payload.new.content)
          });
        }
      })
      .subscribe();
  }

  _mapRemoteTask(row) {
    const titleDec = this._decryptDetailed(row.title);
    const notesDec = row.notes ? this._decryptDetailed(row.notes) : { text: '', failed: false };
    return {
      id: row.id,
      title: titleDec.text,
      priority: ['high', 'medium', 'low'].includes(row.priority) ? row.priority : 'medium',
      due: notesDec.text || (row.due_at ? new Date(row.due_at).toLocaleDateString('pt-BR') : ''),
      done: row.status === 'done',
      source: row.source || 'electron',
      createdAt: new Date(row.created_at).getTime() || Date.now(),
      updatedAt: new Date(row.updated_at).getTime() || Date.now(),
      _decryptFailed: Boolean(titleDec.failed || notesDec.failed)
    };
  }

  async pullTasks() {
    if (!this.user || !this.supabase) return null;
    try {
      const fetched = await this._fetchAllPages('tasks', { orderCol: 'created_at', ascending: false });
      if (!fetched.ok) return null;
      const mapped = fetched.rows.map((row) => this._mapRemoteTask(row));
      this.onTasksSynced(mapped);
      return mapped;
    } catch {
      return null;
    }
  }

  async upsertTask(task) {
    if (!this.user || !this.supabase || !task) return;
    try {
      await this.supabase.from('tasks').upsert({
        id: task.id,
        owner_id: this.user.id,
        title: this._encrypt(task.title),
        notes: task.due ? this._encrypt(task.due) : null,
        priority: task.priority || 'medium',
        status: task.done ? 'done' : 'todo',
        source: task.source || 'electron'
      });
    } catch {}
  }

  async deleteTask(id) {
    if (!this.user || !this.supabase || !id) return;
    try { await this.supabase.from('tasks').delete().eq('id', id).eq('owner_id', this.user.id); } catch {}
  }

  async clearDoneTasks() {
    if (!this.user || !this.supabase) return;
    try { await this.supabase.from('tasks').delete().eq('status', 'done').eq('owner_id', this.user.id); } catch {}
  }

  async syncUserProfile(displayName = '') {
    if (!this.user || !this.supabase) return;
    const email = String(this.user.email || '').trim().toLowerCase();
    if (!email) return;
    const cleanName = String(displayName || '').trim().slice(0, 80) || email.split('@')[0];
    try {
      await this.supabase.from('user_profiles').upsert({
        user_id: this.user.id,
        email,
        display_name: cleanName,
        updated_at: new Date().toISOString()
      });
    } catch {}
  }

  async pullDelegatedTasks() {
    if (!this.user || !this.supabase) return null;
    try {
      const [inRes, outRes] = await Promise.all([
        this.supabase
          .from('delegated_tasks')
          .select('*')
          .eq('to_owner_id', this.user.id)
          .order('created_at', { ascending: false })
          .limit(50),
        this.supabase
          .from('delegated_tasks')
          .select('*')
          .eq('from_owner_id', this.user.id)
          .order('created_at', { ascending: false })
          .limit(50)
      ]);
      const mapRow = (r) => ({
        id: r.id,
        fromOwnerId: r.from_owner_id,
        fromName: String(r.from_name || r.from_email || 'Colega').slice(0, 120),
        fromEmail: String(r.from_email || '').slice(0, 240),
        toOwnerId: r.to_owner_id,
        toName: String(r.to_name || r.to_email || 'Colega').slice(0, 120),
        toEmail: String(r.to_email || '').slice(0, 240),
        title: String(r.title || '').slice(0, 300),
        notes: r.notes ? String(r.notes).slice(0, 1000) : '',
        priority: ['high', 'medium', 'low'].includes(r.priority) ? r.priority : 'medium',
        due: r.due ? String(r.due).slice(0, 64) : '',
        status: ['pending', 'accepted', 'declined', 'done'].includes(r.status) ? r.status : 'pending',
        source: String(r.source || 'muse').slice(0, 32),
        createdAt: new Date(r.created_at).getTime() || Date.now(),
        updatedAt: new Date(r.updated_at).getTime() || Date.now()
      });
      const incoming = Array.isArray(inRes.data) ? inRes.data.map(mapRow) : [];
      const outgoing = Array.isArray(outRes.data) ? outRes.data.map(mapRow) : [];
      const result = { incoming, outgoing };
      this.onDelegatedSynced(result);
      return result;
    } catch {
      return null;
    }
  }

  async respondDelegatedTask(id, status) {
    if (!this.user || !this.supabase || !id) return { ok: false, error: 'Não conectado à nuvem.' };
    if (!['accepted', 'declined', 'done'].includes(status)) {
      return { ok: false, error: 'Status inválido.' };
    }
    try {
      const { data, error } = await this.supabase
        .from('delegated_tasks')
        .update({ status, updated_at: new Date().toISOString() })
        .eq('id', id)
        .eq('to_owner_id', this.user.id)
        .select('*')
        .maybeSingle();
      if (error || !data) return { ok: false, error: 'Tarefa delegada não encontrada.' };
      const all = await this.pullDelegatedTasks();
      return { ok: true, item: data, delegated: all };
    } catch {
      return { ok: false, error: 'Erro ao responder tarefa delegada.' };
    }
  }

  async delegateTask({ toEmail = '', toName = '', title = '', priority = 'medium', due = '', notes = '' } = {}) {
    if (!this.user || !this.supabase || !this.syncToken || !this.e2eeSecret) {
      return { ok: false, error: 'Conecte sua conta na nuvem primeiro.' };
    }
    const cleanTitle = String(title || '').trim().slice(0, 300);
    if (!cleanTitle) return { ok: false, error: 'Informe o título da tarefa.' };
    try {
      const endpoint = `${this.config.url}/functions/v1/muse-sync/delegated-tasks`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-muse-sync-token': `${this.syncToken}.${this.e2eeSecret}`
        },
        body: JSON.stringify({
          to_email: String(toEmail || '').trim(),
          to_name: String(toName || '').trim(),
          title: cleanTitle,
          priority: ['high', 'medium', 'low'].includes(priority) ? priority : 'medium',
          due: String(due || '').trim(),
          notes: String(notes || '').trim(),
          source: 'electron'
        })
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { ok: false, error: json.message || json.error || 'Erro ao enviar tarefa.' };
      }
      const all = await this.pullDelegatedTasks();
      return { ok: true, delegated_task: json.delegated_task, delegated: all };
    } catch {
      return { ok: false, error: 'Erro de conexão ao delegar tarefa.' };
    }
  }

  async pullAll() {
    const [tasks, contacts, drafts, reminders, delegated] = await Promise.all([
      this.pullTasks(),
      this.pullContacts(),
      this.pullEmailDrafts(),
      this.pullReminders(),
      this.pullDelegatedTasks()
    ]);
    if (!this.whatsappPaired) {
      const hasRemote = [tasks, drafts, reminders].some(
        (arr) => Array.isArray(arr) && arr.some((item) => item && (item.source === 'muse' || item.source === 'whatsapp'))
      );
      if (hasRemote) this.setWhatsAppPaired(true);
    }
    return { tasks, contacts, drafts, reminders, delegated };
  }

  async pullReminders() {
    if (!this.user || !this.supabase) return null;
    try {
      const fetched = await this._fetchAllPages('reminders', { orderCol: 'remind_at', ascending: true });
      if (!fetched.ok) return null;
      const mapped = fetched.rows.map((row) => {
        const titleDec = this._decryptDetailed(row.title);
        return {
          id: row.id,
          title: titleDec.text,
          remindAt: new Date(row.remind_at).getTime() || Date.now(),
          fired: Boolean(row.fired),
          source: row.source || 'electron',
          createdAt: new Date(row.created_at).getTime() || Date.now(),
          updatedAt: new Date(row.updated_at || row.created_at).getTime() || Date.now(),
          _decryptFailed: Boolean(titleDec.failed)
        };
      });
      this.onRemindersSynced(mapped);
      return mapped;
    } catch {
      return null;
    }
  }

  async upsertReminder(reminder) {
    if (!this.user || !this.supabase || !reminder) return;
    try {
      await this.supabase.from('reminders').upsert({
        id: reminder.id,
        owner_id: this.user.id,
        title: this._encrypt(reminder.title),
        remind_at: new Date(reminder.remindAt).toISOString(),
        fired: Boolean(reminder.fired),
        source: reminder.source || 'electron'
      });
    } catch {}
  }

  async deleteReminder(id) {
    if (!this.user || !this.supabase || !id) return;
    try { await this.supabase.from('reminders').delete().eq('id', id).eq('owner_id', this.user.id); } catch {}
  }

  async clearFiredReminders() {
    if (!this.user || !this.supabase) return;
    try { await this.supabase.from('reminders').delete().eq('fired', true).eq('owner_id', this.user.id); } catch {}
  }

  async pullContacts() {
    if (!this.user || !this.supabase) return null;
    try {
      const fetched = await this._fetchAllPages('contacts', { orderCol: 'created_at', ascending: true });
      if (!fetched.ok) return null;
      const mapped = fetched.rows
        .map((row) => {
          const nameDec = this._decryptDetailed(row.name);
          const emailDec = this._decryptDetailed(row.email);
          const roleDec = row.role_note ? this._decryptDetailed(row.role_note) : { text: '', failed: false };
          return {
            id: row.id,
            name: nameDec.text,
            email: emailDec.text,
            roleNote: roleDec.text,
            createdAt: new Date(row.created_at).getTime() || Date.now(),
            updatedAt: new Date(row.updated_at).getTime() || Date.now(),
            _decryptFailed: Boolean(nameDec.failed || emailDec.failed || roleDec.failed)
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
      this.onContactsSynced(mapped);
      return mapped;
    } catch {
      return null;
    }
  }

  async upsertContact(contact) {
    if (!this.user || !this.supabase || !contact) return;
    try {
      await this.supabase.from('contacts').upsert({
        id: contact.id,
        owner_id: this.user.id,
        name: this._encrypt(contact.name),
        email: this._encrypt(contact.email),
        role_note: contact.roleNote ? this._encrypt(contact.roleNote) : null
      });
    } catch {}
  }

  async deleteContact(id) {
    if (!this.user || !this.supabase || !id) return;
    try { await this.supabase.from('contacts').delete().eq('id', id).eq('owner_id', this.user.id); } catch {}
  }

  async pullEmailDrafts() {
    if (!this.user || !this.supabase) return null;
    try {
      const fetched = await this._fetchAllPages('email_drafts', { orderCol: 'created_at', ascending: false });
      if (!fetched.ok) return null;
      const mapped = fetched.rows.map((row) => {
        const toEmailDec = row.to_email ? this._decryptDetailed(row.to_email) : { text: '', failed: false };
        const toNameDec = row.to_name ? this._decryptDetailed(row.to_name) : { text: '', failed: false };
        const subjDec = this._decryptDetailed(row.subject);
        const bodyDec = this._decryptDetailed(row.body);
        return {
          id: row.id,
          toEmail: toEmailDec.text,
          toName: toNameDec.text,
          subject: subjDec.text,
          body: bodyDec.text,
          status: row.status || 'draft',
          source: row.source || 'electron',
          createdAt: new Date(row.created_at).getTime() || Date.now(),
          updatedAt: new Date(row.updated_at).getTime() || Date.now(),
          _decryptFailed: Boolean(toEmailDec.failed || toNameDec.failed || subjDec.failed || bodyDec.failed)
        };
      });
      this.onDraftsSynced(mapped);
      return mapped;
    } catch {
      return null;
    }
  }

  async upsertEmailDraft(draft) {
    if (!this.user || !this.supabase || !draft) return;
    try {
      await this.supabase.from('email_drafts').upsert({
        id: draft.id,
        owner_id: this.user.id,
        to_email: draft.toEmail ? this._encrypt(draft.toEmail) : '',
        to_name: draft.toName ? this._encrypt(draft.toName) : null,
        subject: this._encrypt(draft.subject),
        body: this._encrypt(draft.body),
        status: draft.status || 'draft',
        source: draft.source || 'electron',
        sent_at: draft.status === 'sent' ? new Date().toISOString() : null
      });
    } catch {}
  }

  async deleteEmailDraft(id) {
    if (!this.user || !this.supabase || !id) return;
    try { await this.supabase.from('email_drafts').delete().eq('id', id).eq('owner_id', this.user.id); } catch {}
  }

  async uploadUserFile(localFilePath, displayName = '') {
    if (!this.user || !this.supabase || !this.e2eeKey) {
      return { ok: false, error: 'Conecte sua conta na nuvem primeiro.' };
    }
    if (typeof localFilePath !== 'string' || !localFilePath.trim()) {
      return { ok: false, error: 'Arquivo inválido.' };
    }
    const resolved = path.resolve(localFilePath.trim());
    let stat;
    try {
      stat = fs.lstatSync(resolved);
    } catch {
      return { ok: false, error: 'Arquivo não encontrado.' };
    }
    if (!stat.isFile()) return { ok: false, error: 'Apenas arquivos (não pastas) podem ser enviados.' };
    if (stat.size <= 0) return { ok: false, error: 'Arquivo vazio.' };
    if (stat.size > MAX_CLOUD_FILE_BYTES) {
      return { ok: false, error: 'Arquivo excede o limite de 25 MB para envio ao WhatsApp.' };
    }
    const ext = path.extname(resolved).toLowerCase();
    if (BLOCKED_UPLOAD_EXTS.has(ext)) {
      return { ok: false, error: `Tipo de arquivo bloqueado por segurança (${ext}).` };
    }

    const fileId = crypto.randomUUID();
    const storagePath = `${this.user.id}/${fileId}.enc`;
    const mimeType = guessMimeType(resolved);
    const cleanName = String(displayName || path.basename(resolved)).trim().slice(0, 220) || 'arquivo';
    const activeFileKey = this.fileKey || deriveFileKeyV1(this.e2eeSecret);
    if (!activeFileKey) {
      return { ok: false, error: 'Chave E2EE indisponível; upload abortado para evitar envio em texto puro.' };
    }

    try {
      const plainBuffer = fs.readFileSync(resolved);
      const encryptedBuffer = encryptFileBuffer(plainBuffer, activeFileKey);
      const { error: uploadErr } = await this.supabase.storage
        .from('user-files')
        .upload(storagePath, encryptedBuffer, {
          contentType: 'application/octet-stream',
          upsert: false
        });
      if (uploadErr) {
        return { ok: false, error: `Erro no upload: ${uploadErr.message}` };
      }

      const { error: dbErr } = await this.supabase.from('user_files').insert({
        id: fileId,
        owner_id: this.user.id,
        name: this._encrypt(cleanName),
        storage_path: storagePath,
        mime_type: mimeType,
        size_bytes: stat.size,
        source: 'electron'
      });
      if (dbErr) {
        await this.supabase.storage.from('user-files').remove([storagePath]).catch(() => {});
        return { ok: false, error: `Erro ao registrar arquivo: ${dbErr.message}` };
      }
      return { ok: true, id: fileId, storagePath, name: cleanName, sizeBytes: stat.size, encrypted: true };
    } catch {
      return { ok: false, error: 'Falha ao cifrar ou enviar arquivo para a nuvem.' };
    }
  }

  async deleteUserFile(cloudFileId) {
    if (!this.user || !this.supabase || !cloudFileId) return;
    try {
      const { data } = await this.supabase
        .from('user_files')
        .delete()
        .eq('id', cloudFileId)
        .eq('owner_id', this.user.id)
        .select('storage_path')
        .maybeSingle();
      if (data && data.storage_path) {
        await this.supabase.storage.from('user-files').remove([data.storage_path]).catch(() => {});
      }
    } catch {}
  }

  async logMessage(role, content) {
    if (!this.user || !this.supabase || !content) return;
    try {
      await this.supabase.from('messages').insert({
        owner_id: this.user.id,
        role: role === 'model' ? 'assistant' : role,
        content: this._encrypt(String(content).slice(0, 20000)),
        source: 'electron'
      });
    } catch {}
  }
}

module.exports = {
  MuseSupabaseSync,
  deriveFileKeyV1,
  encryptFileBuffer,
  decryptFileBuffer
};
