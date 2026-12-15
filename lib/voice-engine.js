'use strict';

const { isWithinQuietHours } = require('./automation-engine.js');

const TTS_MODELS = [
  'gemini-3.8-flash-lite-tts',
  'gemini-3.8-flash-tts'
];

const DEFAULT_VOICE_CONFIG = {
  enabled: true,
  voice: 'Charon',
  style: 'calm, tranquil, direct and reassuring Brazilian Portuguese male voice',
  quietStartHour: 21,
  quietEndHour: 7,
  autoSpeakReminders: true,
  autoSpeakWater: true,
  autoSpeakBriefing: true,
  autoSpeakVoiceReplies: true
};

/**
 * Remove markdown, URLs e símbolos para que a fala soe natural em português.
 */
function cleanTextForSpeech(rawText, maxChars = 650) {
  let s = String(rawText || '');
  // Remove blocos de código e links markdown
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1');
  s = s.replace(/https?:\/\/\S+/g, ' ');
  // Remove marcações markdown comuns
  s = s.replace(/[*_`#~>|]/g, ' ');
  // Substitui bullets/quebras por pausas naturais
  s = s.replace(/^\s*[-•·]\s+/gm, '');
  s = s.replace(/\r?\n+/g, '. ');
  s = s.replace(/\.\s*\./g, '.');
  s = s.replace(/\s{2,}/g, ' ').trim();
  if (s.length > maxChars) {
    const cut = s.slice(0, maxChars);
    const lastPunct = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('!'), cut.lastIndexOf('?'));
    s = (lastPunct > maxChars * 0.5 ? cut.slice(0, lastPunct + 1) : cut.trim() + '...');
  }
  return s;
}

/**
 * Decide se o Muse deve falar para o evento atual.
 * Chamadas diretas do usuário (manual, voice_reply, briefing) sempre falam quando voz está ON;
 * avisos automáticos (reminder, water) respeitam horário silencioso.
 */
function shouldSpeakEvent({ config = DEFAULT_VOICE_CONFIG, reason = 'manual', nowDate = new Date() } = {}) {
  const cfg = { ...DEFAULT_VOICE_CONFIG, ...(config || {}) };
  if (!cfg.enabled) return false;

  if (reason === 'manual') return true;
  if (reason === 'voice_reply') return Boolean(cfg.autoSpeakVoiceReplies);
  if (reason === 'briefing') return Boolean(cfg.autoSpeakBriefing);

  const quiet = isWithinQuietHours(nowDate, cfg.quietStartHour, cfg.quietEndHour);
  if (quiet) return false;

  if (reason === 'reminder') return Boolean(cfg.autoSpeakReminders);
  if (reason === 'water') return Boolean(cfg.autoSpeakWater);
  return false;
}

function extractAudioFromInteraction(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.output_audio && typeof data.output_audio.data === 'string' && data.output_audio.data) {
    return {
      audioBase64: data.output_audio.data,
      mimeType: String(data.output_audio.mime_type || 'audio/wav')
    };
  }
  const steps = Array.isArray(data.steps) ? data.steps : (Array.isArray(data.outputs) ? data.outputs : []);
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step) continue;
    if (step.type === 'audio' && typeof step.data === 'string' && step.data) {
      return { audioBase64: step.data, mimeType: String(step.mime_type || 'audio/wav') };
    }
    const content = Array.isArray(step.content) ? step.content : [];
    for (let j = content.length - 1; j >= 0; j--) {
      const item = content[j];
      if (item && item.type === 'audio' && typeof item.data === 'string' && item.data) {
        return { audioBase64: item.data, mimeType: String(item.mime_type || 'audio/wav') };
      }
    }
  }
  return null;
}

/**
 * Sintetiza fala natural usando Gemini 3.8 TTS (endpoint /v1beta/interactions).
 * Se offline, sem chave ou erro de cota, retorna fallback='webspeech' para voz nativa do Windows.
 */
async function synthesizeGeminiTts({
  apiKey,
  text,
  voice = DEFAULT_VOICE_CONFIG.voice,
  style = DEFAULT_VOICE_CONFIG.style,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000
} = {}) {
  const clean = cleanTextForSpeech(text);
  if (!clean) return { ok: false, error: 'Texto vazio para fala.' };
  if (!apiKey || typeof apiKey !== 'string' || apiKey.trim().length < 10) {
    return { ok: false, fallback: 'webspeech', text: clean, error: 'Chave Gemini ausente.' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, fallback: 'webspeech', text: clean, error: 'Fetch indisponível.' };
  }

  for (const model of TTS_MODELS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/interactions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey.trim()
        },
        body: JSON.stringify({
          model,
          input: [{
            type: 'user_input',
            content: [{
              type: 'text',
              text: clean,
              annotations: [{
                type: 'speech_metadata',
                style
              }]
            }]
          }],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [{ voice }]
          }
        }),
        signal: controller.signal
      });
      clearTimeout(timer);

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          return { ok: false, fallback: 'webspeech', text: clean, error: 'Chave Gemini sem permissão para TTS.' };
        }
        continue;
      }

      const data = await res.json().catch(() => null);
      const audio = extractAudioFromInteraction(data);
      if (audio && audio.audioBase64) {
        return {
          ok: true,
          audioBase64: audio.audioBase64,
          mimeType: audio.mimeType,
          model,
          text: clean
        };
      }
    } catch {
      clearTimeout(timer);
    }
  }

  return { ok: false, fallback: 'webspeech', text: clean, error: 'TTS indisponível no momento; usando voz do Windows.' };
}

module.exports = {
  TTS_MODELS,
  DEFAULT_VOICE_CONFIG,
  cleanTextForSpeech,
  shouldSpeakEvent,
  extractAudioFromInteraction,
  synthesizeGeminiTts
};
