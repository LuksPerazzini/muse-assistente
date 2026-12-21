(() => {
  'use strict';

  const core = (typeof window !== 'undefined' && window.MusePwaCore) || null;
  if (!core) return;

  const STORAGE_CFG_KEY = 'muse_pwa_cfg_v2';
  const STORAGE_PREFS_KEY = 'muse_pwa_notif_prefs_v2';
  const SESSION_AUTH_KEY = 'muse_pwa_session_v2';
  const EXPECTED_PROJECT_REF = 'uvhcjjyphvcnprxxvwih';

  const isLocalhost = typeof location !== 'undefined' &&
    (location.hostname === '127.0.0.1' || location.hostname === 'localhost');

  const state = {
    mode: 'offline', // 'offline' | 'demo' | 'cloud'
    supabaseUrl: '',
    publishableKey: '',
    accessToken: '',
    refreshToken: '',
    e2eeSecret: '', // Mantido SOMENTE em memória (nunca salvo em localStorage/sessionStorage)
    subscriptionId: '',
    activeView: 'status',
    timelineFilter: 'all',
    statusSnapshot: null,
    approvals: [],
    events: [],
    commandOrigin: 'text', // 'text' | 'voice'
    voiceConfidence: null,
    voiceConfirmedVisually: false
  };

  const els = {
    connDot: document.getElementById('connDot'),
    modeBadge: document.getElementById('modeBadge'),
    refreshBtn: document.getElementById('refreshBtn'),
    feedbackBanner: document.getElementById('feedbackBanner'),
    authCard: document.getElementById('authCard'),
    mainArea: document.getElementById('mainArea'),
    bottomNav: document.getElementById('bottomNav'),
    loginForm: document.getElementById('loginForm'),
    cfgUrl: document.getElementById('cfgUrl'),
    cfgKey: document.getElementById('cfgKey'),
    loginEmail: document.getElementById('loginEmail'),
    loginPassword: document.getElementById('loginPassword'),
    e2eePass: document.getElementById('e2eePass'),
    demoModeBtn: document.getElementById('demoModeBtn'),
    stBranch: document.getElementById('stBranch'),
    stHead: document.getElementById('stHead'),
    stCi: document.getElementById('stCi'),
    stEnv: document.getElementById('stEnv'),
    stNext: document.getElementById('stNext'),
    stBlockers: document.getElementById('stBlockers'),
    approvalsList: document.getElementById('approvalsList'),
    timelineFilters: document.getElementById('timelineFilters'),
    timelineList: document.getElementById('timelineList'),
    cmdInput: document.getElementById('cmdInput'),
    voiceConfirmWrap: document.getElementById('voiceConfirmWrap'),
    voiceConfirmChk: document.getElementById('voiceConfirmChk'),
    voiceDictateBtn: document.getElementById('voiceDictateBtn'),
    cmdSendBtn: document.getElementById('cmdSendBtn'),
    voiceHint: document.getElementById('voiceHint'),
    vapidPublicKey: document.getElementById('vapidPublicKey'),
    notifMinPriority: document.getElementById('notifMinPriority'),
    quietStart: document.getElementById('quietStart'),
    quietEnd: document.getElementById('quietEnd'),
    saveNotifBtn: document.getElementById('saveNotifBtn'),
    signOutBtn: document.getElementById('signOutBtn')
  };

  // Demo local permitido SOMENTE em localhost/127.0.0.1
  if (isLocalhost && els.demoModeBtn) {
    els.demoModeBtn.classList.remove('hidden');
  }

  function showBanner(msg, isError = false) {
    if (!els.feedbackBanner) return;
    els.feedbackBanner.textContent = core.scrubSensitiveText(msg, 220);
    if (els.feedbackBanner.style) {
      els.feedbackBanner.style.borderColor = isError ? 'rgba(248,113,113,0.5)' : 'rgba(52,211,153,0.45)';
    }
    els.feedbackBanner.classList.remove('hidden');
  }

  function persistSession() {
    try {
      sessionStorage.setItem(SESSION_AUTH_KEY, JSON.stringify({
        url: state.supabaseUrl,
        key: state.publishableKey,
        refreshToken: state.refreshToken,
        subscriptionId: state.subscriptionId
      }));
    } catch {}
  }

  function clearSessionStorage() {
    try { sessionStorage.removeItem(SESSION_AUTH_KEY); } catch {}
  }

  async function refreshSessionToken() {
    if (!state.refreshToken || !state.supabaseUrl || !state.publishableKey) return false;
    try {
      const res = await fetch(`${state.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: { apikey: state.publishableKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: state.refreshToken })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) return false;
      state.accessToken = data.access_token;
      if (data.refresh_token) state.refreshToken = data.refresh_token;
      persistSession();
      return true;
    } catch {
      return false;
    }
  }

  async function supaFetch(path, { method = 'GET', body = null, _retried = false } = {}) {
    const res = await fetch(`${state.supabaseUrl}${path}`, {
      method,
      headers: {
        apikey: state.publishableKey,
        Authorization: `Bearer ${state.accessToken}`,
        'Content-Type': 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined
    });
    if (res.status === 401 && !_retried) {
      const refreshed = await refreshSessionToken();
      if (refreshed) {
        return supaFetch(path, { method, body, _retried: true });
      }
      await performSignOut({ skipRemote: true, reason: 'Sessão expirada. Faça login novamente.' });
      throw new Error('Sessão expirada.');
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error((data && (data.message || data.error || data.error_description)) || `HTTP ${res.status}`);
    }
    return data;
  }

  function switchView(viewName) {
    state.activeView = viewName;
    document.querySelectorAll('.view').forEach((v) => {
      v.classList.toggle('active', v.id === `view-${viewName}`);
    });
    document.querySelectorAll('.nav-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === viewName);
    });
  }

  function renderStatus() {
    const snap = core.formatProjectStatusSummary(state.statusSnapshot);
    els.stBranch.textContent = snap.branch;
    els.stHead.textContent = snap.head;
    els.stCi.textContent = snap.ciStatus;
    els.stEnv.textContent = `${snap.stagingStatus} / ${snap.prodStatus}`;
    els.stNext.textContent = snap.nextStep;
    els.stBlockers.textContent = '';
    if (snap.blockers.length === 0) {
      const p = document.createElement('div');
      p.className = 'muted';
      p.textContent = 'Nenhum bloqueio ativo registrado.';
      els.stBlockers.appendChild(p);
    } else {
      for (const b of snap.blockers) {
        const p = document.createElement('div');
        p.className = 'pill warn';
        p.textContent = b;
        els.stBlockers.appendChild(p);
      }
    }
  }

  async function renderApprovals() {
    els.approvalsList.textContent = '';
    if (!state.approvals.length) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = 'Nenhuma aprovação pendente no momento.';
      els.approvalsList.appendChild(empty);
      return;
    }

    for (const app of state.approvals) {
      const card = document.createElement('div');
      card.className = 'item-card';

      const head = document.createElement('div');
      head.className = 'row';
      const title = document.createElement('strong');
      title.textContent = core.scrubSensitiveText(app.tool || 'Solicitação', 60);
      const pill = document.createElement('span');
      pill.className = `pill ${app.risk_level === 'high' ? 'urgent' : 'important'}`;
      pill.textContent = `Risco: ${core.scrubSensitiveText(app.risk_level || 'medium', 16)}`;
      head.append(title, pill);

      const summary = document.createElement('div');
      summary.className = 'muted';
      // Contrato *_enc: nunca exibe ciphertext cru; decifra se chave E2EE estiver em memória ou mostra aviso seguro
      summary.textContent = await core.formatDisplayField(
        app.summary_enc || 'Revise os parâmetros no servidor antes de aprovar.',
        state.e2eeSecret,
        180
      );

      const noteInput = document.createElement('input');
      noteInput.type = 'text';
      noteInput.placeholder = 'Nota obrigatória para pedir correção...';

      const actions = document.createElement('div');
      actions.className = 'row';

      const btnApprove = document.createElement('button');
      btnApprove.type = 'button';
      btnApprove.className = 'btn primary';
      btnApprove.textContent = 'Aprovar';
      btnApprove.addEventListener('click', () => handleApprovalDecision(app.id, 'approve', ''));

      const btnReject = document.createElement('button');
      btnReject.type = 'button';
      btnReject.className = 'btn danger';
      btnReject.textContent = 'Recusar';
      btnReject.addEventListener('click', () => handleApprovalDecision(app.id, 'reject', ''));

      const btnFix = document.createElement('button');
      btnFix.type = 'button';
      btnFix.className = 'btn warn';
      btnFix.textContent = 'Pedir correção';
      btnFix.addEventListener('click', () => handleApprovalDecision(app.id, 'request_correction', noteInput.value));

      actions.append(btnApprove, btnReject, btnFix);
      card.append(head, summary, noteInput, actions);
      els.approvalsList.appendChild(card);
    }
  }

  async function renderTimeline() {
    els.timelineList.textContent = '';
    const filtered = await core.filterTimelineEvents(state.events, {
      source: state.timelineFilter,
      limit: 40,
      e2eeSecret: state.e2eeSecret
    });
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = 'Nenhum evento para este filtro.';
      els.timelineList.appendChild(empty);
      return;
    }

    for (const ev of filtered) {
      const card = document.createElement('div');
      card.className = 'item-card';
      const head = document.createElement('div');
      head.className = 'row';
      const badge = document.createElement('span');
      badge.className = `pill ${ev.priority === 'urgent' ? 'urgent' : ev.priority === 'important' ? 'important' : ''}`;
      badge.textContent = ev.rawSource || ev.source;
      const t = document.createElement('strong');
      t.textContent = ev.title;
      head.append(badge, t);

      const body = document.createElement('div');
      body.className = 'muted';
      body.textContent = ev.summary;

      card.append(head, body);
      els.timelineList.appendChild(card);
    }
  }

  async function handleApprovalDecision(approvalId, action, correctionNote) {
    if (state.mode === 'demo') {
      if (action === 'request_correction' && core.scrubSensitiveText(correctionNote, 400).length < 3) {
        showBanner('Escreva brevemente qual correção deseja solicitar.', true);
        return { ok: false };
      }
      state.approvals = state.approvals.filter((a) => a.id !== approvalId);
      state.events.unshift({
        id: `demo-${Date.now()}`,
        source: 'hub',
        priority: 'important',
        sensitivity: 'personal',
        title: action === 'approve' ? 'Aprovação confirmada (Demo)' : action === 'reject' ? 'Aprovação recusada (Demo)' : 'Correção solicitada (Demo)',
        summary: action === 'request_correction' ? core.scrubSensitiveText(correctionNote, 120) : 'Decisão registrada em modo demo.'
      });
      await renderApprovals();
      await renderTimeline();
      showBanner('Decisão aplicada em modo demo local.');
      return { ok: true };
    }

    const req = await core.buildApprovalDecisionRequest({
      approvalId,
      action,
      correctionNote,
      e2eeSecret: state.e2eeSecret
    });
    if (!req.ok) {
      showBanner(req.error, true);
      return { ok: false, error: req.error };
    }

    try {
      // Para request_correction usa RPC ATÔMICA hub_request_approval_revision (nunca rejeita antes de garantir revisão)
      const res = await supaFetch(`/rest/v1/rpc/${req.rpc}`, {
        method: 'POST',
        body: req.args
      });
      if (!res || res.ok !== true) {
        const errMsg = (res && res.error) || 'Operação recusada pelo servidor; a aprovação não foi alterada.';
        showBanner(errMsg, true);
        return { ok: false, error: errMsg };
      }
      showBanner(action === 'request_correction'
        ? 'Pedido de correção registrado atomicamente no servidor.'
        : 'Decisão registrada e auditada no servidor.');
      await refreshAll();
      return { ok: true };
    } catch (err) {
      const msg = `Erro ao processar decisão: ${core.scrubSensitiveText(err.message, 120)}`;
      showBanner(msg, true);
      return { ok: false, error: msg };
    }
  }

  function resetVoiceState() {
    state.commandOrigin = 'text';
    state.voiceConfidence = null;
    state.voiceConfirmedVisually = false;
    if (els.voiceConfirmChk) els.voiceConfirmChk.checked = false;
    if (els.voiceConfirmWrap) els.voiceConfirmWrap.classList.add('hidden');
  }

  async function handleSendCommand() {
    const rawText = els.cmdInput ? els.cmdInput.value : '';
    const visuallyConfirmed = Boolean(state.voiceConfirmedVisually || (els.voiceConfirmChk && els.voiceConfirmChk.checked));

    if (state.mode === 'demo') {
      // Aplica a mesma trava de voz no modo demo
      if (state.commandOrigin === 'voice' && (state.voiceConfidence === null || state.voiceConfidence < 0.8) && !visuallyConfirmed) {
        if (els.voiceConfirmWrap) els.voiceConfirmWrap.classList.remove('hidden');
        showBanner('Confiança de voz ausente ou baixa. Marque a confirmação visual antes de enviar.', true);
        return { ok: false, needsVisualConfirmation: true };
      }
      const clean = core.scrubSensitiveText(rawText, 600);
      if (clean.length < 2) {
        showBanner('Digite uma instrução antes de enviar.', true);
        return { ok: false };
      }
      state.events.unshift({
        id: `demo-cmd-${Date.now()}`,
        source: 'hub',
        priority: 'info',
        sensitivity: 'personal',
        title: `Comando (${state.commandOrigin}) enviado (Demo)`,
        summary: clean.slice(0, 120)
      });
      els.cmdInput.value = '';
      resetVoiceState();
      await renderTimeline();
      showBanner('Comando registrado em modo demo local.');
      return { ok: true };
    }

    const req = await core.buildPwaInstructionCommand({
      text: rawText,
      inputMode: state.commandOrigin,
      sttConfidence: state.voiceConfidence,
      visuallyConfirmed,
      e2eeSecret: state.e2eeSecret
    });
    if (!req.ok) {
      if (req.needsVisualConfirmation && els.voiceConfirmWrap) {
        els.voiceConfirmWrap.classList.remove('hidden');
      }
      showBanner(req.error, true);
      return req;
    }

    try {
      const res = await supaFetch(`/rest/v1/rpc/${req.rpc}`, {
        method: 'POST',
        body: req.args
      });
      if (!res || res.ok !== true) {
        const errMsg = (res && res.error) || 'Comando recusado pelo servidor.';
        showBanner(errMsg, true);
        return { ok: false, error: errMsg };
      }
      els.cmdInput.value = '';
      resetVoiceState();
      showBanner('Comando cifrado enviado à fila segura do hub.');
      await refreshAll();
      return { ok: true };
    } catch (err) {
      const msg = `Falha ao enviar comando: ${core.scrubSensitiveText(err.message, 120)}`;
      showBanner(msg, true);
      return { ok: false, error: msg };
    }
  }

  async function refreshAll() {
    if (state.mode !== 'cloud') {
      renderStatus();
      await renderApprovals();
      await renderTimeline();
      return;
    }
    try {
      const [approvals, events, snapshots] = await Promise.all([
        supaFetch('/rest/v1/approvals?status=eq.pending&order=created_at.desc&limit=20'),
        supaFetch('/rest/v1/hub_events?order=received_at.desc&limit=40'),
        supaFetch('/rest/v1/project_status_snapshots?order=updated_at.desc&limit=1').catch(() => [])
      ]);
      state.approvals = Array.isArray(approvals) ? approvals : [];
      state.events = Array.isArray(events) ? events : [];
      if (Array.isArray(snapshots) && snapshots[0]) {
        state.statusSnapshot = snapshots[0];
      }
      renderStatus();
      await renderApprovals();
      await renderTimeline();
    } catch (err) {
      showBanner(`Erro ao atualizar dados: ${core.scrubSensitiveText(err.message, 120)}`, true);
    }
  }

  function enterApp(mode) {
    state.mode = mode;
    els.authCard.classList.add('hidden');
    els.mainArea.classList.remove('hidden');
    els.bottomNav.classList.remove('hidden');
    els.refreshBtn.classList.remove('hidden');
    els.connDot.classList.add('online');
    els.modeBadge.textContent = mode === 'cloud' ? 'Hub Online' : 'Demo Local';
    els.modeBadge.className = 'pill ok';
  }

  async function performSignOut({ skipRemote = false, reason = 'Sessão e dispositivo revogados com segurança.' } = {}) {
    if (!skipRemote && state.mode === 'cloud' && state.accessToken) {
      if (state.subscriptionId) {
        await supaFetch('/rest/v1/rpc/hub_revoke_push_subscription', {
          method: 'POST',
          body: { p_subscription_id: state.subscriptionId }
        }).catch(() => {});
      }
      await fetch(`${state.supabaseUrl}/auth/v1/logout?scope=local`, {
        method: 'POST',
        headers: { apikey: state.publishableKey, Authorization: `Bearer ${state.accessToken}` }
      }).catch(() => {});
    }
    if (typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.ready) {
      try {
        const reg = await navigator.serviceWorker.ready;
        const sub = reg.pushManager && await reg.pushManager.getSubscription();
        if (sub) await sub.unsubscribe();
      } catch {}
    }
    state.accessToken = '';
    state.refreshToken = '';
    state.e2eeSecret = '';
    state.subscriptionId = '';
    state.mode = 'offline';
    state.approvals = [];
    state.events = [];
    clearSessionStorage();
    els.authCard.classList.remove('hidden');
    els.mainArea.classList.add('hidden');
    els.bottomNav.classList.add('hidden');
    els.refreshBtn.classList.add('hidden');
    els.connDot.classList.remove('online');
    els.modeBadge.textContent = 'Offline';
    els.modeBadge.className = 'pill';
    showBanner(reason);
  }

  function urlBase64ToUint8Array(base64String) {
    const pad = '='.repeat((4 - (base64String.length % 4)) % 4);
    const b64 = (base64String + pad).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(b64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function handleSavePushPrefs() {
    const prefs = {
      enabled: true,
      minPriority: els.notifMinPriority ? els.notifMinPriority.value : 'important',
      quietHoursEnabled: true,
      quietStart: (els.quietStart && els.quietStart.value) || '22:00',
      quietEnd: (els.quietEnd && els.quietEnd.value) || '07:00',
      allowUrgentInQuietHours: false
    };
    try { localStorage.setItem(STORAGE_PREFS_KEY, JSON.stringify(prefs)); } catch {}

    if (typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'SET_NOTIF_PREFS', prefs });
    }

    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      await Notification.requestPermission().catch(() => {});
    }

    const vapidKey = els.vapidPublicKey ? els.vapidPublicKey.value.trim() : '';
    if (state.mode === 'cloud' && vapidKey && typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.ready) {
      try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidKey)
        });
        const json = sub.toJSON ? sub.toJSON() : {};
        const regRes = await supaFetch('/rest/v1/rpc/hub_register_push_subscription', {
          method: 'POST',
          body: {
            p_device_label: 'Celular PWA',
            p_endpoint: sub.endpoint,
            p_p256dh: (json.keys && json.keys.p256dh) || '',
            p_auth_secret_enc: (json.keys && json.keys.auth) || '',
            p_min_priority: prefs.minPriority,
            p_quiet_hours_enabled: prefs.quietHoursEnabled,
            p_quiet_start: prefs.quietStart,
            p_quiet_end: prefs.quietEnd
          }
        });
        if (regRes && regRes.ok && regRes.subscriptionId) {
          state.subscriptionId = regRes.subscriptionId;
          persistSession();
        }
      } catch (err) {
        showBanner(`Preferências salvas, mas Push falhou: ${core.scrubSensitiveText(err.message, 100)}`, true);
        return;
      }
    }
    showBanner('Preferências de Push e horário de silêncio salvas (tela bloqueada sem dados sensíveis).');
  }

  function loadDemoData() {
    if (!isLocalhost) return;
    state.statusSnapshot = {
      branch: 'feat/mobile-pwa-central',
      head: 'd1f84ff',
      ci_status: 'verde (101+)',
      staging_status: 'OK',
      prod_status: 'oauth-broker v6',
      blockers: [],
      next_step: 'Validar migration PWA em staging descartável antes de produção.'
    };
    state.approvals = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        tool: 'gcal.create_event',
        risk_level: 'high',
        summary_enc: 'Exemplo demo: criar evento "Revisão semanal" (somente demonstração local).'
      }
    ];
    state.events = [
      { id: 'e1', source: 'github', priority: 'info', sensitivity: 'personal', title: 'CI verde na main (d1f84ff)', summary: 'Suite completa passando.' },
      { id: 'e2', source: 'antigravity', priority: 'important', sensitivity: 'personal', title: 'PWA Central endurecido (P0)', summary: 'E2EE v2, voz segura e revisão atômica.' },
      { id: 'e3', source: 'muse', priority: 'info', sensitivity: 'personal', title: 'oauth-broker v6 ativo', summary: 'Polling Google somente leitura sem 5xx.' }
    ];
    enterApp('demo');
    refreshAll();
    showBanner('Modo Demo Local ativo (somente localhost, nenhuma conta real conectada).');
  }

  els.loginForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const check = core.validatePwaConfig({
      supabaseUrl: els.cfgUrl.value,
      publishableKey: els.cfgKey.value,
      expectedProjectRef: isLocalhost ? '' : EXPECTED_PROJECT_REF
    });
    if (!check.ok) {
      showBanner(check.error, true);
      return;
    }
    try {
      const res = await fetch(`${check.supabaseUrl}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { apikey: check.publishableKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: els.loginEmail.value.trim(),
          password: els.loginPassword.value
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        showBanner('Falha no login. Confira e-mail, senha e configuração do projeto.', true);
        return;
      }
      state.supabaseUrl = check.supabaseUrl;
      state.publishableKey = check.publishableKey;
      state.accessToken = data.access_token;
      state.refreshToken = data.refresh_token || '';
      state.e2eeSecret = els.e2eePass ? els.e2eePass.value : '';
      els.loginPassword.value = '';
      if (els.e2eePass) els.e2eePass.value = '';
      try { localStorage.setItem(STORAGE_CFG_KEY, JSON.stringify({ url: check.supabaseUrl, key: check.publishableKey })); } catch {}
      persistSession();
      enterApp('cloud');
      await refreshAll();
      showBanner('Conectado ao Hub com segurança (RLS ativa).');
    } catch {
      showBanner('Não foi possível conectar ao Supabase agora.', true);
    }
  });

  // Editar texto após ditado MANTÉM origem 'voice' até o campo ser completamente esvaziado
  if (els.cmdInput) {
    els.cmdInput.addEventListener('input', () => {
      if (!String(els.cmdInput.value || '').trim()) {
        resetVoiceState();
      }
    });
  }
  if (els.voiceConfirmChk) {
    els.voiceConfirmChk.addEventListener('change', () => {
      state.voiceConfirmedVisually = Boolean(els.voiceConfirmChk.checked);
    });
  }

  if (els.demoModeBtn) els.demoModeBtn.addEventListener('click', loadDemoData);
  if (els.refreshBtn) els.refreshBtn.addEventListener('click', refreshAll);
  if (els.cmdSendBtn) els.cmdSendBtn.addEventListener('click', handleSendCommand);
  if (els.saveNotifBtn) els.saveNotifBtn.addEventListener('click', handleSavePushPrefs);
  if (els.signOutBtn) els.signOutBtn.addEventListener('click', () => performSignOut());

  if (els.voiceDictateBtn) {
    els.voiceDictateBtn.addEventListener('click', () => {
      const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SpeechRec) {
        els.voiceHint.textContent = 'Reconhecimento de voz não suportado neste navegador. Use o campo de texto.';
        return;
      }
      const rec = new SpeechRec();
      rec.lang = 'pt-BR';
      rec.interimResults = false;
      els.voiceHint.textContent = 'Ouvindo... fale sua instrução.';
      rec.onresult = (e) => {
        const alt = e.results && e.results[0] && e.results[0][0];
        const transcript = core.scrubSensitiveText((alt && alt.transcript) || '', 400);
        const conf = alt && typeof alt.confidence === 'number' && Number.isFinite(alt.confidence) ? alt.confidence : null;
        state.commandOrigin = 'voice';
        state.voiceConfidence = conf;
        state.voiceConfirmedVisually = false;
        if (els.voiceConfirmChk) els.voiceConfirmChk.checked = false;
        els.cmdInput.value = transcript;
        if (conf === null || conf < 0.8) {
          if (els.voiceConfirmWrap) els.voiceConfirmWrap.classList.remove('hidden');
          els.voiceHint.textContent = 'Confiança de voz ausente ou baixa: revise o texto e marque a confirmação visual antes de enviar.';
        } else {
          if (els.voiceConfirmWrap) els.voiceConfirmWrap.classList.add('hidden');
          els.voiceHint.textContent = 'Transcrição preenchida (confiança alta). Revise e toque em Enviar comando.';
        }
      };
      rec.onerror = () => {
        els.voiceHint.textContent = 'Não foi possível capturar áudio. Digite o comando no campo acima.';
      };
      rec.start();
    });
  }

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  if (els.timelineFilters) {
    els.timelineFilters.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.chip');
      if (!btn) return;
      state.timelineFilter = btn.dataset.source || 'all';
      els.timelineFilters.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
      renderTimeline();
    });
  }

  // Restaura URL/chave pública (nunca senha) e tenta restaurar sessão via refresh_token em sessionStorage
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_CFG_KEY) || 'null');
    if (saved && saved.url) els.cfgUrl.value = saved.url;
    if (saved && saved.key) els.cfgKey.value = saved.key;
  } catch {}

  try {
    const sess = JSON.parse(sessionStorage.getItem(SESSION_AUTH_KEY) || 'null');
    if (sess && sess.url && sess.key && sess.refreshToken) {
      state.supabaseUrl = sess.url;
      state.publishableKey = sess.key;
      state.refreshToken = sess.refreshToken;
      state.subscriptionId = sess.subscriptionId || '';
      refreshSessionToken().then((ok) => {
        if (ok) {
          enterApp('cloud');
          refreshAll();
        } else {
          clearSessionStorage();
        }
      });
    }
  } catch {}

  if (typeof navigator !== 'undefined' && navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Hook somente para testes automatizados em VM (sem expor segredos no DOM)
  window.__musePwaTestApi = {
    state,
    handleSendCommand,
    handleApprovalDecision,
    handleSavePushPrefs,
    performSignOut,
    supaFetch,
    renderApprovals,
    renderTimeline
  };
})();
