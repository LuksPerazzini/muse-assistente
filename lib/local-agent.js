'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { BLOCKED_OPEN_EXTS, MAX_DROPPED_FILE_BYTES } = require('./constants.js');
const { sanitizeAuditMetadata } = require('./command-engine.js');

const DEVICE_OFFLINE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutos sem heartbeat = offline

// Lista fechada de ações que o agente local do PC aceita executar vindas do Hub.
// NENHUM comando arbitrário de shell ou caminho fora de Docs/Inbox é permitido.
const LOCAL_AGENT_ALLOWLIST = new Set([
  'device.get_status',
  'device.search_docs',
  'device.request_file',
  'device.open_outlook_draft',
  'pwa.instruction',
  'pwa.request_revision'
]);

function isDeviceOnline(device, nowMs = Date.now(), thresholdMs = DEVICE_OFFLINE_THRESHOLD_MS) {
  if (!device || device.status === 'offline') return false;
  const lastSeen = device.lastSeenAt || device.last_seen_at;
  if (!lastSeen) return false;
  const ts = Date.parse(lastSeen);
  if (!Number.isFinite(ts)) return false;
  return (nowMs - ts) <= thresholdMs;
}

/**
 * Despacha um comando remoto direcionado a um PC específico.
 * Se o PC estiver offline, registra notificação clara e devolve `deviceOffline: true`
 * em vez de falhar silenciosamente.
 */
async function dispatchToDevice(engine, provider, {
  tool,
  params = {},
  targetDevice,
  sourceChannel = 'whatsapp',
  idempotencyKey = '',
  nowMs = Date.now()
}) {
  if (!LOCAL_AGENT_ALLOWLIST.has(tool)) {
    return { ok: false, error: `Ação local não permitida pela allowlist: ${tool}` };
  }
  const online = isDeviceOnline(targetDevice, nowMs);
  const sub = await engine.submitCommand({
    tool,
    params,
    sourceChannel,
    targetDeviceId: targetDevice ? targetDevice.id : null,
    idempotencyKey
  });
  if (!sub || !sub.ok) return sub;

  if (!online) {
    const deviceLabel = (targetDevice && targetDevice.name) || 'seu PC';
    await provider.createNotification({
      kind: 'device_offline',
      title: 'PC offline',
      body: `O comando "${sub.command.summary}" ficou na fila com validade curta porque ${deviceLabel} está offline.`,
      relatedCommandId: sub.command.id
    }).catch(() => {});

    return {
      ok: true,
      deviceOffline: true,
      queued: true,
      command: sub.command,
      approval: sub.approval || null,
      warning: `${deviceLabel} está offline no momento. O comando ficará aguardando até expirar.`
    };
  }

  return {
    ok: true,
    deviceOffline: false,
    command: sub.command,
    approval: sub.approval || null
  };
}

/**
 * Agente local comandável que roda no processo main do Electron.
 */
class LocalDeviceAgent {
  constructor({
    deviceKey,
    deviceName,
    platform = process.platform,
    provider,
    engine,
    getDocs,
    isAllowedDocPath,
    uploadDocById,
    openOutlookDraft,
    onRemoteInstruction,
    now = () => Date.now(),
    onAuditError = () => {}
  }) {
    this.deviceKey = deviceKey;
    this.deviceName = deviceName || 'PC Windows';
    this.platform = platform;
    this.provider = provider;
    this.engine = engine;
    this.getDocs = getDocs || (() => []);
    this.isAllowedDocPath = isAllowedDocPath || (() => null);
    this.uploadDocById = uploadDocById || (async () => ({ ok: false, error: 'Upload indisponível.' }));
    this.openOutlookDraft = openOutlookDraft || (async () => ({ ok: false, error: 'Outlook indisponível.' }));
    this.onRemoteInstruction = onRemoteInstruction || (async () => ({
      ok: false,
      error: 'Handler onRemoteInstruction não configurado neste dispositivo desktop.'
    }));
    this.now = now;
    this.onAuditError = onAuditError;

    this.deviceId = null;
    this.lastHeartbeatAt = null;
    this._polling = false;

    this._registerLocalHandlers();
  }

  getCapabilities() {
    return Array.from(LOCAL_AGENT_ALLOWLIST);
  }

  _registerLocalHandlers() {
    this.engine.registerHandler('device.get_status', async () => {
      const docs = this.getDocs() || [];
      return {
        ok: true,
        deviceName: this.deviceName,
        platform: this.platform,
        online: true,
        docsCount: docs.length,
        timestamp: new Date(this.now()).toISOString()
      };
    });

    this.engine.registerHandler('device.search_docs', async (params) => {
      const q = String((params && params.query) || '').trim().toLowerCase();
      const docs = this.getDocs() || [];
      const matches = docs
        .filter((d) => d && !d.isDir && (
          String(d.name || '').toLowerCase().includes(q) ||
          String(d.tag || '').toLowerCase().includes(q)
        ))
        .slice(0, 10)
        .map((d) => ({
          id: d.id,
          name: d.name,
          tag: d.tag || '',
          cloudFileId: d.cloudFileId || null
        }));
      return { ok: true, count: matches.length, matches };
    });

    this.engine.registerHandler('pwa.instruction', async (params, cmd) => {
      const instruction = String((params && params.instruction) || '').trim();
      if (instruction.length < 2) return { ok: false, error: 'Instrução remota vazia.' };
      return this.onRemoteInstruction({
        kind: 'instruction',
        commandId: (cmd && cmd.id) || '',
        instruction,
        inputMode: (params && params.inputMode) || 'text'
      });
    });

    this.engine.registerHandler('pwa.request_revision', async (params, cmd) => {
      const note = String((params && params.note) || '').trim();
      const approvalId = String((params && params.approvalId) || '').trim();
      if (!approvalId || note.length < 3) return { ok: false, error: 'Revisão inválida.' };
      return this.onRemoteInstruction({
        kind: 'revision',
        commandId: (cmd && cmd.id) || '',
        approvalId,
        note
      });
    });

    this.engine.registerHandler('device.request_file', async (params) => {
      const docs = this.getDocs() || [];
      const wantedId = String((params && params.docId) || '').trim();
      const wantedName = String((params && params.docName) || '').trim().toLowerCase();

      const doc = wantedId
        ? docs.find((d) => d && !d.isDir && d.id === wantedId)
        : docs.find((d) => d && !d.isDir && String(d.name || '').toLowerCase() === wantedName);

      if (!doc) {
        throw new Error('Documento não encontrado na lista de Docs registrados no Muse.');
      }
      if (wantedId && wantedName && String(doc.name || '').trim().toLowerCase() !== wantedName) {
        throw new Error('Divergência entre docId e docName: operação recusada por segurança.');
      }

      const resolved = this.isAllowedDocPath(doc.path);
      if (!resolved || !fs.existsSync(resolved)) {
        throw new Error('Caminho do documento não autorizado ou arquivo ausente no PC.');
      }

      const ext = path.extname(resolved).toLowerCase();
      if (BLOCKED_OPEN_EXTS.has(ext)) {
        throw new Error(`Tipo de arquivo bloqueado por segurança (${ext}).`);
      }

      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size > MAX_DROPPED_FILE_BYTES) {
        throw new Error('Arquivo inválido ou excede o limite de 100 MB.');
      }

      if (doc.cloudFileId) {
        return { ok: true, docId: doc.id, name: doc.name, cloudFileId: doc.cloudFileId, alreadyUploaded: true };
      }

      const up = await this.uploadDocById(doc.id);
      if (!up || !up.ok) {
        throw new Error((up && up.error) || 'Falha ao enviar documento cifrado para a nuvem.');
      }
      return { ok: true, docId: doc.id, name: doc.name, cloudFileId: up.cloudFileId || null, encrypted: true };
    });

    this.engine.registerHandler('device.open_outlook_draft', async (params) => {
      const res = await this.openOutlookDraft(params.draftId);
      if (!res || !res.ok) throw new Error((res && res.error) || 'Não foi possível abrir rascunho no Outlook.');
      return { ok: true, draftId: params.draftId, openedInOutlook: true };
    });
  }

  async register() {
    if (!this.provider || !this.provider.isReady()) return { ok: false, error: 'Provedor offline.' };
    const res = await this.provider.registerDevice({
      deviceKey: this.deviceKey,
      name: this.deviceName,
      platform: this.platform,
      capabilities: this.getCapabilities()
    });
    if (res && res.ok && res.device) {
      this.deviceId = res.device.id;
      this.lastHeartbeatAt = res.device.lastSeenAt || res.device.last_seen_at || new Date(this.now()).toISOString();
    }
    return res;
  }

  async heartbeat() {
    if (!this.provider || !this.provider.isReady()) return { ok: false };
    if (!this.deviceId) return this.register();
    const res = await this.provider.heartbeat(this.deviceKey);
    if (res && res.ok) {
      this.lastHeartbeatAt = new Date(this.now()).toISOString();
    }
    return res;
  }

  async markOffline() {
    if (!this.provider || !this.provider.isReady() || !this.deviceId) return;
    if (typeof this.provider.markDeviceOffline === 'function') {
      await this.provider.markDeviceOffline(this.deviceKey).catch(() => {});
    }
  }

  async pollAndExecute() {
    if (this._polling || !this.provider || !this.provider.isReady() || !this.deviceId) {
      return { processed: 0, results: [] };
    }
    this._polling = true;
    const results = [];
    try {
      const nowMs = this.now();
      const [pending, approved, running] = await Promise.all([
        this.provider.listCommands({ status: 'pending', limit: 20 }),
        this.provider.listCommands({ status: 'approved', limit: 20 }),
        this.provider.listCommands({ status: 'running', limit: 20 })
      ]);
      const expiredRunning = running.filter((c) => {
        if (!c) return false;
        const belongsOrOrphan =
          c.targetDeviceId === this.deviceId ||
          c.claimedByDeviceId === this.deviceId ||
          (!c.targetDeviceId && !c.claimedByDeviceId);
        if (!belongsOrOrphan) return false;
        const exp = c.leaseExpiresAt ? Date.parse(c.leaseExpiresAt) : NaN;
        return Number.isFinite(exp) && exp <= nowMs;
      });
      const queue = [
        ...[...pending, ...approved].filter((c) => c && c.targetDeviceId === this.deviceId),
        ...expiredRunning
      ];

      for (const cmd of queue) {
        if (!LOCAL_AGENT_ALLOWLIST.has(cmd.tool)) {
          if (cmd.status === 'running') {
            // Reconcilia lease expirado no servidor (transita sensíveis/email.confirm_sent para 'unknown')
            const rec = await this.provider.claimCommand(cmd.id, { channel: 'desktop', deviceId: this.deviceId });
            results.push({ id: cmd.id, ok: false, unknown: Boolean(rec && rec.unknown) });
            continue;
          }
          await this.provider.updateCommand(cmd.id, {
            status: 'failed',
            errorMessage: 'Ação bloqueada: fora da allowlist do agente local.'
          });
          await this.provider.appendAudit({
            commandId: cmd.id,
            eventType: 'agent.blocked_tool',
            channel: 'desktop',
            actorDeviceId: this.deviceId,
            metadata: sanitizeAuditMetadata({ tool: cmd.tool })
          }).catch(() => {});
          results.push({ id: cmd.id, ok: false, blocked: true });
          continue;
        }

        const exec = await this.engine.executeCommand(cmd.id, { channel: 'desktop', deviceId: this.deviceId });
        if (exec && exec.ok) {
          await this.provider.createNotification({
            kind: 'command_done',
            title: 'Ação concluída no PC',
            body: cmd.summary || cmd.tool,
            relatedCommandId: cmd.id
          }).catch(() => {});
        } else if (exec && exec.unknown) {
          await this.provider.createNotification({
            kind: 'command_unknown',
            title: 'Desfecho desconhecido (lease expirado)',
            body: (exec && exec.error) || 'Comando sensível ou não-reclaimável marcado como unknown.',
            relatedCommandId: cmd.id
          }).catch(() => {});
        } else if (exec && !exec.expired) {
          await this.provider.createNotification({
            kind: 'command_failed',
            title: 'Falha no agente local',
            body: (exec && exec.error) || 'Não foi possível concluir o comando.',
            relatedCommandId: cmd.id
          }).catch(() => {});
        }
        results.push({
          id: cmd.id,
          ok: Boolean(exec && exec.ok),
          expired: Boolean(exec && exec.expired),
          unknown: Boolean(exec && exec.unknown),
          result: exec && exec.result
        });
      }
      return { processed: results.length, results };
    } catch (err) {
      this.onAuditError(err);
      return { processed: results.length, results, error: String((err && err.message) || err) };
    } finally {
      this._polling = false;
    }
  }
}

module.exports = {
  DEVICE_OFFLINE_THRESHOLD_MS,
  LOCAL_AGENT_ALLOWLIST,
  isDeviceOnline,
  dispatchToDevice,
  LocalDeviceAgent
};
