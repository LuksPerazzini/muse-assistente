'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  validatePwaConfig,
  isWithinQuietHours,
  sanitizeLockScreenNotification,
  buildApprovalDecisionRequest,
  buildPwaInstructionCommand,
  formatProjectStatusSummary,
  filterTimelineEvents
} = require('../lib/pwa-central.js');

function makeFakeJwt(payloadObj) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  return `${h}.${p}.fakesig123456`;
}

test('PWA 1: validatePwaConfig exige HTTPS e recusa service_role, sb_secret e tokens GitHub/OAuth', () => {
  const ok = validatePwaConfig({
    supabaseUrl: 'https://demo-project.supabase.co/extra/path',
    publishableKey: 'sb_publishable_fake_public_key_123'
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.supabaseUrl, 'https://demo-project.supabase.co');

  const httpFail = validatePwaConfig({
    supabaseUrl: 'http://demo-project.supabase.co',
    publishableKey: 'sb_publishable_fake_public_key_123'
  });
  assert.equal(httpFail.ok, false);

  const serviceRoleJwt = makeFakeJwt({ role: 'service_role', iss: 'supabase' });
  const srFail = validatePwaConfig({
    supabaseUrl: 'https://demo-project.supabase.co',
    publishableKey: serviceRoleJwt
  });
  assert.equal(srFail.ok, false);
  assert.match(srFail.error, /service_role/i);

  for (const badKey of ['sb_secret_abc123', 'ghp_1234567890abcdef', 'ya29.fake_oauth_token']) {
    const res = validatePwaConfig({
      supabaseUrl: 'https://demo-project.supabase.co',
      publishableKey: badKey
    });
    assert.equal(res.ok, false);
  }
});

test('PWA 2: notificações na tela bloqueada respeitam silêncio, prioridade e nunca expõem conteúdo sensível/OTP', () => {
  const prefs = {
    enabled: true,
    minPriority: 'important',
    quietHoursEnabled: true,
    quietStart: '22:00',
    quietEnd: '07:00',
    allowUrgentInQuietHours: false
  };

  // Dentro do horário de silêncio (23:30 e 06:15)
  assert.equal(isWithinQuietHours(prefs, new Date('2026-12-21T23:30:00')), true);
  assert.equal(isWithinQuietHours(prefs, new Date('2026-12-21T06:15:00')), true);
  assert.equal(isWithinQuietHours(prefs, new Date('2026-12-21T14:00:00')), false);

  const quietBlocked = sanitizeLockScreenNotification(
    { priority: 'urgent', source: 'hub', title: 'Alerta urgente' },
    prefs,
    new Date('2026-12-21T23:30:00')
  );
  assert.equal(quietBlocked.deliver, false);
  assert.equal(quietBlocked.reason, 'quiet_hours');

  // Abaixo da prioridade mínima
  const lowBlocked = sanitizeLockScreenNotification(
    { priority: 'info', source: 'github', title: 'CI ok' },
    prefs,
    new Date('2026-12-21T14:00:00')
  );
  assert.equal(lowBlocked.deliver, false);
  assert.equal(lowBlocked.reason, 'below_min_priority');

  // Sensível ou aprovação: texto genérico, sem vazar OTP ou e-mail
  const sensitive = sanitizeLockScreenNotification(
    {
      priority: 'urgent',
      sensitivity: 'sensitive',
      requiresApproval: true,
      source: 'hub',
      title: 'Código 849201 para lucas@example.com',
      summary: 'Token ghp_secrettoken123456'
    },
    prefs,
    new Date('2026-12-21T14:00:00')
  );
  assert.equal(sensitive.deliver, true);
  assert.equal(sensitive.notification.body.includes('849201'), false);
  assert.equal(sensitive.notification.body.includes('lucas@example.com'), false);
  assert.equal(sensitive.notification.body.includes('ghp_'), false);
  assert.match(sensitive.notification.body, /aprovação/i);
});

test('PWA 3: aprovar, recusar e pedir correção geram RPCs seguras no servidor com hash canônico', () => {
  const validId = '11111111-1111-4111-8111-111111111111';
  assert.equal(buildApprovalDecisionRequest({ approvalId: 'invalido', action: 'approve' }).ok, false);

  const app = buildApprovalDecisionRequest({ approvalId: validId, action: 'approve' });
  assert.equal(app.ok, true);
  assert.equal(app.rpc, 'hub_decide_approval');
  assert.equal(app.args.p_decision, 'approved');
  assert.equal(app.args.p_channel, 'pwa');

  const fixMissingNote = buildApprovalDecisionRequest({ approvalId: validId, action: 'request_correction', correctionNote: '' });
  assert.equal(fixMissingNote.ok, false);

  const fix = buildApprovalDecisionRequest({
    approvalId: validId,
    action: 'request_correction',
    correctionNote: 'Trocar data da reunião para sexta-feira'
  });
  assert.equal(fix.ok, true);
  assert.equal(fix.args.p_decision, 'rejected');
  assert.equal(fix.followUpCommand.rpc, 'hub_submit_command');
  assert.equal(fix.followUpCommand.args.p_tool, 'pwa.request_revision');
  assert.equal(fix.followUpCommand.args.p_params_hash.length, 64);
});

test('PWA 4: comando texto/voz usa pwa.instruction e bloqueia voz sem confiança STT suficiente', () => {
  const txt = buildPwaInstructionCommand({ text: 'Gerar resumo do CI de hoje', inputMode: 'text', bucketKey: 'b1' });
  assert.equal(txt.ok, true);
  assert.equal(txt.rpc, 'hub_submit_command');
  assert.equal(txt.args.p_tool, 'pwa.instruction');
  assert.equal(txt.args.p_source_channel, 'pwa');

  const voiceNoConf = buildPwaInstructionCommand({ text: 'Aprovar tudo', inputMode: 'voice', sttConfidence: null });
  assert.equal(voiceNoConf.ok, false);
  assert.equal(voiceNoConf.needsVisualConfirmation, true);

  const voiceLowConf = buildPwaInstructionCommand({ text: 'Rodar teste', inputMode: 'voice', sttConfidence: 0.62 });
  assert.equal(voiceLowConf.ok, false);
  assert.equal(voiceLowConf.needsVisualConfirmation, true);

  const voiceOk = buildPwaInstructionCommand({ text: 'Atualizar status do projeto', inputMode: 'voice', sttConfidence: 0.92, bucketKey: 'b2' });
  assert.equal(voiceOk.ok, true);
});

test('PWA 5: status resumido e linha do tempo filtram fontes e mascaram eventos sensíveis', () => {
  const status = formatProjectStatusSummary({
    branch: 'main',
    head: 'd1f84ff',
    ci_status: 'verde',
    staging_status: 'OK',
    prod_status: 'oauth-broker v6',
    blockers: ['<script>x</script> Pendência X'],
    next_step: 'Validar PWA em staging'
  });
  assert.equal(status.branch, 'main');
  assert.equal(status.blockers[0].includes('<'), false);

  const filtered = filterTimelineEvents([
    { id: '1', source: 'github-actions', priority: 'info', title: 'CI OK', summary: '95/95' },
    { id: '2', source: 'antigravity', priority: 'important', sensitivity: 'sensitive', title: 'Segredo 123456', summary: 'Corpo privado' },
    { id: '3', source: 'codex', priority: 'info', title: 'Review OK', summary: 'Sem bloqueios' }
  ], { source: 'antigravity' });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].title, 'Evento protegido');
  assert.equal(filtered[0].summary.includes('Corpo privado'), false);
});

test('PWA 6 (estático + contrato SQL): manifest válido, CSP restritiva, sem innerHTML e migration segura sem tocar muse-sync', () => {
  const root = path.join(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'pwa', 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0);

  const html = fs.readFileSync(path.join(root, 'pwa', 'index.html'), 'utf8');
  assert.match(html, /Content-Security-Policy/i);
  assert.match(html, /manifest\.webmanifest/);

  const appJs = fs.readFileSync(path.join(root, 'pwa', 'app.js'), 'utf8');
  assert.equal(appJs.includes('innerHTML'), false, 'pwa/app.js não deve usar innerHTML');

  const sql = fs.readFileSync(path.join(root, 'supabase', 'migrations', '20261221_mobile_pwa_central.sql'), 'utf8');
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.project_status_snapshots FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.push_subscriptions FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.hub_publish_project_status[\s\S]*TO service_role/);
  assert.equal(/ALTER TABLE\s+public\.(tasks|reminders|messages|user_files|user_profiles|user_sync_tokens)/i.test(sql), false);
});
