'use strict';

/**
 * Cliente mínimo de escrita em sombra para a Edge Function pipeline-writer (Fatia 1D).
 * - URL base e token lidos exclusivamente por env (MUSE_PIPELINE_WRITER_URL, MUSE_PIPELINE_WRITER_TOKEN)
 *   ou injetados em memória para testes; nunca impressos em erro ou log.
 * - Timeout curto (5s padrão), no máximo 1 retry em erro de rede/timeout, NUNCA retry em 4xx.
 * - NUNCA lança exceção para o chamador: sempre retorna { ok: true|false, ... }.
 */

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_NETWORK_RETRIES = 1;

function compactDateYmd(dateInput) {
  if (dateInput instanceof Date && Number.isFinite(dateInput.getTime())) {
    return dateInput.toISOString().slice(0, 10).replace(/-/g, '');
  }
  const s = String(dateInput || '').trim();
  const m = s.match(/^(\d{4})-?(\d{2})-?(\d{2})/);
  if (!m) return null;
  return `${m[1]}${m[2]}${m[3]}`;
}

function slugifyShort(raw, maxLen = 32) {
  return String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
}

function buildTikTokItemId(dateInput, numero) {
  const ymd = compactDateYmd(dateInput);
  const num = String(numero ?? '').trim().replace(/^#/, '');
  if (!ymd || !/^[a-z0-9_-]{1,16}$/i.test(num)) return null;
  return `tt-${ymd}-${num.toLowerCase()}`;
}

function buildInstagramItemId(dateInput, slug) {
  const ymd = compactDateYmd(dateInput);
  const clean = slugifyShort(slug, 32);
  if (!ymd || !clean) return null;
  return `ig-${ymd}-${clean}`;
}

function buildDedupKey(itemId, paraEtapa, dateInput) {
  const ymd = compactDateYmd(dateInput);
  const id = String(itemId || '').trim();
  const etapa = String(paraEtapa || '').trim();
  if (!ymd || !id || !etapa) return null;
  return `${id}:${etapa}:${ymd}`;
}

function normalizeWriterBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

class PipelineReporter {
  constructor({
    baseUrl = process.env.MUSE_PIPELINE_WRITER_URL || '',
    writerToken = process.env.MUSE_PIPELINE_WRITER_TOKEN || '',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxNetworkRetries = MAX_NETWORK_RETRIES,
    fetchImpl = globalThis.fetch
  } = {}) {
    this._baseUrl = normalizeWriterBaseUrl(baseUrl);
    this._token = typeof writerToken === 'string' ? writerToken.trim() : '';
    this.timeoutMs = Math.max(200, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.maxNetworkRetries = Math.min(1, Math.max(0, Number(maxNetworkRetries ?? MAX_NETWORK_RETRIES)));
    this._fetch = fetchImpl;
  }

  async _post(routePath, payload, { dryRun = false } = {}) {
    const startedAt = Date.now();
    try {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { ok: false, status: 0, erro: 'Payload inválido (esperado objeto JSON).', attempts: 0, durationMs: Date.now() - startedAt };
      }

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          route: `POST ${routePath}`,
          payload,
          attempts: 0,
          durationMs: Date.now() - startedAt
        };
      }

      if (!this._baseUrl || !this._token) {
        return {
          ok: false,
          status: 0,
          erro: 'Configuração ausente (defina MUSE_PIPELINE_WRITER_URL HTTPS e MUSE_PIPELINE_WRITER_TOKEN).',
          attempts: 0,
          durationMs: Date.now() - startedAt
        };
      }
      if (typeof this._fetch !== 'function') {
        return { ok: false, status: 0, erro: 'Cliente HTTP indisponível.', attempts: 0, durationMs: Date.now() - startedAt };
      }

      const targetUrl = `${this._baseUrl}${routePath}`;
      const bodyStr = JSON.stringify(payload);
      let attempts = 0;
      let lastErr = 'Erro de rede ao contatar pipeline-writer.';

      while (attempts <= this.maxNetworkRetries) {
        attempts += 1;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller
          ? setTimeout(() => { try { controller.abort(); } catch {} }, this.timeoutMs)
          : null;

        try {
          const res = await this._fetch(targetUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Accept': 'application/json',
              'x-pipeline-token': this._token
            },
            body: bodyStr,
            signal: controller ? controller.signal : undefined
          });

          const status = res ? Number(res.status || 0) : 0;
          let parsed = null;
          try {
            parsed = res && typeof res.json === 'function' ? await res.json() : null;
          } catch {
            parsed = null;
          }

          if (res && res.ok) {
            return {
              ok: true,
              status,
              result: parsed && parsed.result !== undefined ? parsed.result : parsed,
              attempts,
              durationMs: Date.now() - startedAt
            };
          }

          // Nunca faz retry em 4xx (erro de cliente/auth/validação)
          if (status >= 400 && status < 500) {
            const errMsg = (parsed && typeof parsed.error === 'string' && parsed.error) || `HTTP ${status}`;
            return {
              ok: false,
              status,
              erro: errMsg,
              attempts,
              durationMs: Date.now() - startedAt
            };
          }

          lastErr = (parsed && typeof parsed.error === 'string' && parsed.error) || `HTTP ${status || 'erro'}`;
        } catch (err) {
          lastErr = err && err.name === 'AbortError'
            ? `Timeout após ${this.timeoutMs}ms.`
            : 'Erro de rede ao contatar pipeline-writer.';
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      return {
        ok: false,
        status: 0,
        erro: lastErr,
        attempts,
        durationMs: Date.now() - startedAt
      };
    } catch {
      return {
        ok: false,
        status: 0,
        erro: 'Falha interna inesperada no reporter.',
        attempts: 0,
        durationMs: Date.now() - startedAt
      };
    }
  }

  async upsertItem(payload, opts) {
    return this._post('/pipeline/items', payload, opts);
  }

  async transition(payload, opts) {
    return this._post('/pipeline/transition', payload, opts);
  }

  async upsertReserve(payload, opts) {
    return this._post('/pipeline/reserve', payload, opts);
  }
}

module.exports = {
  PipelineReporter,
  DEFAULT_TIMEOUT_MS,
  MAX_NETWORK_RETRIES,
  compactDateYmd,
  slugifyShort,
  buildTikTokItemId,
  buildInstagramItemId,
  buildDedupKey
};
