(() => {
  'use strict';

  const STORAGE_CFG_KEY = 'muse_pwa_cfg_v1';
  const STORAGE_PREFS_KEY = 'muse_pwa_notif_prefs_v1';
  const SECRET_RE = /(bearer\s+[a-z0-9._-]+|eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}|ghp_[a-zA-Z0-9]{10,}|github_pat_[a-zA-Z0-9_]{10,}|ya29\.[a-zA-Z0-9._-]+|GOCSPX-[a-zA-Z0-9_-]+|sb_secret_[a-zA-Z0-9_-]+)/gi;

  const state = {
    mode: 'offline', // 'offline' | 'demo' | 'cloud'
    supabaseUrl: '',
    publishableKey: '',
    accessToken: '',
    deviceId: '',
    activeView: 'status',
    timelineFilter: 'all',
    statusSnapshot: null,
    approvals: [],
    events: [],
    lastVoiceConfidence: null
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
    voiceDictateBtn: document.getElementById('voiceDictateBtn'),
    cmdSendBtn: document.getElementById('cmdSendBtn'),
    voiceHint: document.getElementById('voiceHint'),
    notifMinPriority: document.getElementById('notifMinPriority'),
    quietStart: document.getElementById('quietStart'),
    quietEnd: document.getElementById('quietEnd'),
    saveNotifBtn: document.getElementById('saveNotifBtn'),
    signOutBtn: document.getElementById('signOutBtn')
  };

  function scrub(str, maxLen = 160) {
    return String(str || '')
      .replace(/[<>]/g, '')
      .replace(SECRET_RE, '[PROTEGIDO]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }

  function showBanner(msg, isError = false) {
    if (!els.feedbackBanner) return;
    els.feedbackBanner.textContent = scrub(msg, 220);
    els.feedbackBanner.style.borderColor = isError ? 'rgba(248,113,113,0.5)' : 'rgba(52,211,153,0.45)';
    els.feedbackBanner.classList.remove('hidden');
  }

  function inspectJwtRole(token) {
    const parts = String(token || '').trim().split('.');
    if (parts.length !== 3) return null;
    try {
      const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
      return typeof payload.role === 'string' ? payload.role : null;
    } catch {
      return null;
    }
  }

  function validateConfig(url, key) {
    const cleanUrl = String(url || '').trim();
    const cleanKey = String(key || '').trim();
    if (!cleanUrl || !cleanKey) return { ok: false, error: 'Preencha URL e chave pública.' };
    let parsed;
    try {
      parsed = new URL(cleanUrl);
    } catch {
      return { ok: false, error: 'URL inválida.' };
    }
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) {
      return { ok: false, error: 'A URL do Supabase precisa usar HTTPS.' };
    }
    if (/^sb_secret_|^ghp_|^github_pat_|^ya29\.|^GOCSPX-/i.test(cleanKey)) {
      return { ok: false, error: 'Chave privada/secreta recusada no PWA.' };
    }
    const role = inspectJwtRole(cleanKey);
    if (role && role !== 'anon') {
      return { ok: false, error: `Chave "${role}" recusada. Use apenas chave pública.` };
    }
    return { ok: true, url: parsed.origin, key: cleanKey };
  }

  async function sha256Hex(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function supaFetch(path, { method = 'GET', body = null } = {}) {
    const headers = {
      apikey: state.publishableKey,
      Authorization: `Bearer ${state.accessToken}`,
      'Content-Type': 'application/json'
    };
    const res = await fetch(`${state.supabaseUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined
    });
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
    const snap = state.statusSnapshot;
    els.stBranch.textContent = snap ? scrub(snap.branch, 60) : '—';
    els.stHead.textContent = snap ? scrub(snap.head, 24) : '—';
    els.stCi.textContent = snap ? scrub(snap.ciStatus, 32) : '—';
    els.stEnv.textContent = snap ? `${scrub(snap.stagingStatus, 32)} / ${scrub(snap.prodStatus, 32)}` : '—';
    els.stNext.textContent = snap ? scrub(snap.nextStep, 160) : 'Aguardando publicação de status.';
    els.stBlockers.textContent = '';
    const blockers = (snap && Array.isArray(snap.blockers)) ? snap.blockers : [];
    if (blockers.length === 0) {
      const p = document.createElement('div');
      p.className = 'muted';
      p.textContent = 'Nenhum bloqueio ativo registrado.';
      els.stBlockers.appendChild(p);
    } else {
      for (const b of blockers) {
        const p = document.createElement('div');
        p.className = 'pill warn';
        p.textContent = scrub(b, 120);
        els.stBlockers.appendChild(p);
      }
    }
  }

  function renderApprovals() {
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
      title.textContent = scrub(app.tool || 'Solicitação', 60);
      const pill = document.createElement('span');
      pill.className = `pill ${app.risk_level === 'high' ? 'urgent' : 'important'}`;
      pill.textContent = `Risco: ${scrub(app.risk_level || 'medium', 16)}`;
      head.append(title, pill);

      const summary = document.createElement('div');
      summary.className = 'muted';
      summary.textContent = scrub(app.summary_enc || 'Revise os parâmetros no servidor antes de aprovar.', 180);

      const noteInput = document.createElement('input');
      noteInput.type = 'text';
      noteInput.placeholder = 'Nota opcional para pedir correção...';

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

  function normalizeSource(src) {
    const s = String(src || '').toLowerCase();
    if (s.includes('github') || s.includes('ci')) return 'github';
    if (s.includes('antigravity') || s.includes('agent') || s.includes('local')) return 'antigravity';
    if (s.includes('codex') || s.includes('astra')) return 'codex';
    if (s.includes('muse') || s.includes('google')) return 'muse';
    return 'hub';
  }

  function renderTimeline() {
    els.timelineList.textContent = '';
    const filtered = state.events.filter((ev) => {
      if (state.timelineFilter === 'all') return true;
      return normalizeSource(ev.source) === state.timelineFilter;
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
      badge.textContent = scrub(ev.source || 'hub', 24);
      const t = document.createElement('strong');
      t.textContent = ev.sensitivity === 'sensitive' ? 'Evento protegido' : scrub(ev.title || ev.title_enc || ev.type, 100);
      head.append(badge, t);

      const body = document.createElement('div');
      body.className = 'muted';
      body.textContent = ev.sensitivity === 'sensitive'
        ? 'Conteúdo sensível oculto por segurança.'
        : scrub(ev.summary || ev.safe_summary_enc || '', 150);

      card.append(head, body);
      els.timelineList.appendChild(card);
    }
  }

  async function handleApprovalDecision(approvalId, action, correctionNote) {
    if (action === 'request_correction' && scrub(correctionNote, 400).length < 3) {
      showBanner('Escreva brevemente qual correção deseja solicitar.', true);
      return;
    }
    if (state.mode === 'demo') {
      state.approvals = state.approvals.filter((a) => a.id !== approvalId);
      state.events.unshift({
        id: `demo-${Date.now()}`,
        source: 'hub',
        priority: 'important',
        sensitivity: 'personal',
        title: action === 'approve' ? 'Aprovação confirmada (Demo)' : action === 'reject' ? 'Aprovação recusada (Demo)' : 'Correção solicitada (Demo)',
        summary: action === 'request_correction' ? scrub(correctionNote, 120) : 'Decisão registrada na linha do tempo local.'
      });
      renderApprovals();
      renderTimeline();
      showBanner('Decisão aplicada em modo demo local.');
      return;
    }

    try {
      const decision = action === 'approve' ? 'approved' : 'rejected';
      const res = await supaFetch('/rest/v1/rpc/hub_decide_approval', {
        method: 'POST',
        body: { p_approval_id: approvalId, p_decision: decision, p_channel: 'pwa' }
      });
      if (!res || !res.ok) {
        showBanner((res && res.error) || 'Não foi possível registrar decisão no servidor.', true);
        return;
      }
      if (action === 'request_correction') {
        const cleanNote = scrub(correctionNote, 400);
        const paramsObj = { approvalId, note: cleanNote };
        const hash = await sha256Hex(`pwa.request_revision|${JSON.stringify(paramsObj)}`);
        await supaFetch('/rest/v1/rpc/hub_submit_command', {
          method: 'POST',
          body: {
            p_tool: 'pwa.request_revision',
            p_params_enc: JSON.stringify(paramsObj),
            p_params_hash: hash,
            p_summary_enc: `Solicitação de correção (PWA): ${cleanNote.slice(0, 120)}`,
            p_source_channel: 'pwa',
            p_idempotency_key: `pwa-rev-${approvalId}-${hash.slice(0, 12)}`
          }
        });
      }
      showBanner('Decisão registrada e auditada no servidor.');
      await refreshAll();
    } catch (err) {
      showBanner(`Erro ao decidir aprovação: ${scrub(err.message, 120)}`, true);
    }
  }

  async function handleSendCommand() {
    const text = scrub(els.cmdInput.value, 600);
    if (text.length < 2) {
      showBanner('Digite uma instrução antes de enviar.', true);
      return;
    }
    if (state.mode === 'demo') {
      state.events.unshift({
        id: `demo-cmd-${Date.now()}`,
        source: 'hub',
        priority: 'info',
        sensitivity: 'personal',
        title: 'Comando enviado pelo celular (Demo)',
        summary: text.slice(0, 120)
      });
      els.cmdInput.value = '';
      renderTimeline();
      showBanner('Comando registrado em modo demo local.');
      return;
    }

    try {
      const paramsObj = { instruction: text, inputMode: state.lastVoiceConfidence !== null ? 'voice' : 'text' };
      const hash = await sha256Hex(`pwa.instruction|${JSON.stringify(paramsObj)}`);
      const res = await supaFetch('/rest/v1/rpc/hub_submit_command', {
        method: 'POST',
        body: {
          p_tool: 'pwa.instruction',
          p_params_enc: JSON.stringify(paramsObj),
          p_params_hash: hash,
          p_summary_enc: `Instrução remota (pwa): ${text.slice(0, 120)}`,
          p_source_channel: 'pwa',
          p_idempotency_key: `pwa-cmd-${Math.floor(Date.now() / 15_000)}-${hash.slice(0, 12)}`
        }
      });
      if (!res || !res.ok) {
        showBanner((res && res.error) || 'Comando recusado pelo servidor.', true);
        return;
      }
      els.cmdInput.value = '';
      state.lastVoiceConfidence = null;
      showBanner('Comando enviado à fila segura do hub.');
      await refreshAll();
    } catch (err) {
      showBanner(`Falha ao enviar comando: ${scrub(err.message, 120)}`, true);
    }
  }

  async function refreshAll() {
    if (state.mode !== 'cloud') {
      renderStatus();
      renderApprovals();
      renderTimeline();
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
        const s = snapshots[0];
        state.statusSnapshot = {
          branch: s.branch,
          head: s.head,
          ciStatus: s.ci_status,
          stagingStatus: s.staging_status,
          prodStatus: s.prod_status,
          blockers: s.blockers || [],
          nextStep: s.next_step
        };
      }
      renderStatus();
      renderApprovals();
      renderTimeline();
    } catch (err) {
      showBanner(`Erro ao atualizar dados: ${scrub(err.message, 120)}`, true);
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

  function loadDemoData() {
    state.statusSnapshot = {
      branch: 'feat/mobile-pwa-central',
      head: 'd1f84ff',
      ciStatus: 'verde (95/95)',
      stagingStatus: 'OK',
      prodStatus: 'oauth-broker v6',
      blockers: [],
      nextStep: 'Validar PWA em staging e aprovar migration antes de produção.'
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
      { id: 'e1', source: 'github', priority: 'info', sensitivity: 'personal', title: 'CI verde na main', summary: '95/95 testes passando.' },
      { id: 'e2', source: 'antigravity', priority: 'important', sensitivity: 'personal', title: 'PWA Central pronto para teste local', summary: 'Esqueleto funcional + migration proposta.' },
      { id: 'e3', source: 'muse', priority: 'info', sensitivity: 'personal', title: 'Polling Google somente leitura', summary: 'Agenda e Gmail operando em modo readonly.' },
      { id: 'e4', source: 'codex', priority: 'info', sensitivity: 'personal', title: 'Revisão independente concluída', summary: 'Nenhum bloqueio crítico pendente na main.' }
    ];
    enterApp('demo');
    refreshAll();
    showBanner('Modo Demo Local ativo (nenhuma conta real conectada).');
  }

  // Login real no Supabase Auth (sem service_role, sem token GitHub/OAuth)
  els.loginForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const check = validateConfig(els.cfgUrl.value, els.cfgKey.value);
    if (!check.ok) {
      showBanner(check.error, true);
      return;
    }
    try {
      const res = await fetch(`${check.url}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { apikey: check.key, 'Content-Type': 'application/json' },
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
      state.supabaseUrl = check.url;
      state.publishableKey = check.key;
      state.accessToken = data.access_token;
      els.loginPassword.value = '';
      // Persiste apenas URL e chave pública (nunca senha)
      localStorage.setItem(STORAGE_CFG_KEY, JSON.stringify({ url: check.url, key: check.key }));
      enterApp('cloud');
      await refreshAll();
      showBanner('Conectado ao Hub com segurança (RLS ativa).');
    } catch {
      showBanner('Não foi possível conectar ao Supabase agora.', true);
    }
  });

  els.demoModeBtn.addEventListener('click', loadDemoData);
  els.refreshBtn.addEventListener('click', refreshAll);
  els.cmdSendBtn.addEventListener('click', handleSendCommand);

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
      const transcript = scrub((alt && alt.transcript) || '', 400);
      const conf = alt && typeof alt.confidence === 'number' ? alt.confidence : null;
      state.lastVoiceConfidence = conf;
      els.cmdInput.value = transcript;
      els.voiceHint.textContent = conf !== null && conf >= 0.8
        ? 'Transcrição preenchida. Revise e toque em Enviar comando.'
        : 'Confiança de voz baixa/ausente: revise o texto antes de enviar.';
    };
    rec.onerror = () => {
      els.voiceHint.textContent = 'Não foi possível capturar áudio. Digite o comando no campo acima.';
    };
    rec.start();
  });

  els.saveNotifBtn.addEventListener('click', async () => {
    const prefs = {
      enabled: true,
      minPriority: els.notifMinPriority.value,
      quietHoursEnabled: true,
      quietStart: els.quietStart.value || '22:00',
      quietEnd: els.quietEnd.value || '07:00'
    };
    localStorage.setItem(STORAGE_PREFS_KEY, JSON.stringify(prefs));
    if ('Notification' in window && Notification.permission === 'default') {
      await Notification.requestPermission().catch(() => {});
    }
    showBanner('Preferências de notificação e horário de silêncio salvas (tela bloqueada sem dados sensíveis).');
  });

  els.signOutBtn.addEventListener('click', async () => {
    if (state.mode === 'cloud' && state.accessToken) {
      await fetch(`${state.supabaseUrl}/auth/v1/logout`, {
        method: 'POST',
        headers: { apikey: state.publishableKey, Authorization: `Bearer ${state.accessToken}` }
      }).catch(() => {});
    }
    state.accessToken = '';
    state.mode = 'offline';
    state.approvals = [];
    state.events = [];
    els.authCard.classList.remove('hidden');
    els.mainArea.classList.add('hidden');
    els.bottomNav.classList.add('hidden');
    els.refreshBtn.classList.add('hidden');
    els.connDot.classList.remove('online');
    els.modeBadge.textContent = 'Offline';
    els.modeBadge.className = 'pill';
    showBanner('Sessão revogada neste dispositivo.');
  });

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  els.timelineFilters.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.chip');
    if (!btn) return;
    state.timelineFilter = btn.dataset.source || 'all';
    els.timelineFilters.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
    renderTimeline();
  });

  // Restaura URL/chave pública salva (nunca senha nem token)
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_CFG_KEY) || 'null');
    if (saved && saved.url) els.cfgUrl.value = saved.url;
    if (saved && saved.key) els.cfgKey.value = saved.key;
  } catch {}

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
})();
