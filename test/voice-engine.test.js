const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_VOICE_CONFIG,
  cleanTextForSpeech,
  shouldSpeakEvent,
  synthesizeGeminiTts
} = require('../lib/voice-engine.js');

test('VoiceEngine: cleanTextForSpeech limpa markdown, código e URLs para fala natural', () => {
  const cleaned = cleanTextForSpeech('**Bom dia, Lucas!**\n- Reunião às 14h: [Link](https://meet.google.com/abc)\n```js\nconsole.log(1)\n```');
  assert.equal(cleaned.includes('**'), false);
  assert.equal(cleaned.includes('https://'), false);
  assert.equal(cleaned.includes('console.log'), false);
  assert.match(cleaned, /Bom dia, Lucas!/);
  assert.match(cleaned, /Reunião às 14h/);
});

test('VoiceEngine: respeita mudo e horário silencioso em avisos automáticos, mas responde quando chamado', () => {
  const night = new Date(2026, 11, 15, 22, 30);
  const day = new Date(2026, 11, 15, 10, 0);

  // Mudo bloqueia tudo
  assert.equal(shouldSpeakEvent({ config: { ...DEFAULT_VOICE_CONFIG, enabled: false }, reason: 'manual', nowDate: day }), false);
  assert.equal(shouldSpeakEvent({ config: { ...DEFAULT_VOICE_CONFIG, enabled: false }, reason: 'reminder', nowDate: day }), false);

  // De noite: avisos automáticos ficam quietos, mas chamada direta/briefing fala
  assert.equal(shouldSpeakEvent({ config: DEFAULT_VOICE_CONFIG, reason: 'water', nowDate: night }), false);
  assert.equal(shouldSpeakEvent({ config: DEFAULT_VOICE_CONFIG, reason: 'reminder', nowDate: night }), false);
  assert.equal(shouldSpeakEvent({ config: DEFAULT_VOICE_CONFIG, reason: 'manual', nowDate: night }), true);
  assert.equal(shouldSpeakEvent({ config: DEFAULT_VOICE_CONFIG, reason: 'voice_reply', nowDate: night }), true);
  assert.equal(shouldSpeakEvent({ config: DEFAULT_VOICE_CONFIG, reason: 'briefing', nowDate: night }), true);

  // De dia: tudo habilitado fala
  assert.equal(shouldSpeakEvent({ config: DEFAULT_VOICE_CONFIG, reason: 'water', nowDate: day }), true);
  assert.equal(shouldSpeakEvent({ config: DEFAULT_VOICE_CONFIG, reason: 'reminder', nowDate: day }), true);
});

test('VoiceEngine: synthesizeGeminiTts usa Gemini 3.8 TTS com voz Charon e faz fallback offline', async () => {
  let capturedBody = null;
  const fakeFetch = async (_url, opts) => {
    capturedBody = JSON.parse(opts.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'audio', mime_type: 'audio/wav', data: 'UklGRg==' }]
          }
        ]
      })
    };
  };

  const ok = await synthesizeGeminiTts({
    apiKey: 'AIzaSyFakeKeyForUnitTestOnly12345',
    text: 'Lucas, hora de beber água.',
    fetchImpl: fakeFetch
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.audioBase64, 'UklGRg==');
  assert.equal(ok.mimeType, 'audio/wav');
  assert.equal(capturedBody.model, 'gemini-3.8-flash-lite-tts');
  assert.equal(capturedBody.generation_config.speech_config[0].voice, 'Charon');

  // Sem chave -> fallback limpo para voz nativa do Windows
  const fallback = await synthesizeGeminiTts({ apiKey: '', text: 'Teste offline' });
  assert.equal(fallback.ok, false);
  assert.equal(fallback.fallback, 'webspeech');
  assert.equal(fallback.text, 'Teste offline');
});
