(() => {
  'use strict';

  const core = (typeof window !== 'undefined' && window.MusePwaCore) || null;
  if (!core) return;

  const envCfg = (typeof window !== 'undefined' && window.MUSE_PWA_ENV && typeof window.MUSE_PWA_ENV === 'object')
    ? window.MUSE_PWA_ENV
    : null;
  // FAIL-CLOSED: nunca faz fallback para produção se env-config.js estiver ausente ou host não autorizado
  const ALLOWED_PROJECT_REFS = (envCfg && Array.isArray(envCfg.allowedProjectRefs))
    ? envCfg.allowedProjectRefs.filter((r) => typeof r === 'string' && r.trim().length > 0)
    : [];
  const ENV_CONFIG_VALID = ALLOWED_PROJECT_REFS.length > 0 && !(envCfg && envCfg.configError);

  const STORAGE_CFG_KEY = 'muse_pwa_cfg_v2';
  const STORAGE_PREFS_KEY = 'muse_pwa_notif_prefs_v2';
  const SESSION_AUTH_KEY = 'muse_pwa_session_v2';

  const isLocalhost = typeof location !== 'undefined' &&
    (location.hostname === '127.0.0.1' || location.hostname === 'localhost');

  const state = {
    mode: 'offline', // 'offline' | 'demo' | 'cloud'
    supabaseUrl: '',
    publishableKey: '',
    accessToken: '',
    refreshToken: '',
    e2eeSecret: '', // Mantido SOMENTE em memória (nunca exposto em window nem salvo em disco)
    e2eeVerified: false,
    subscriptionId: '',
    activeView: 'status',
    timelineFilter: 'all',
    statusSnapshot: null,
    approvals: [],
    commandsById: new Map(),
    refreshFailed: false,
    devicesTrustedCompatFallback: false,
    onlineDesktops: [],
    untrustedOnlineDevices: [],
    allDevices: [],
    selectedTargetDeviceId: '',
    events: [],
    inFlightApprovals: new Set(),
    inFlightSendCommand: false,
    inFlightUnlock: false,
    inFlightTokenRefresh: null,
    sessionGen: 0,
    e2eeGen: 0,
    refreshGen: 0,
    approvalsRenderGen: 0,
    timelineRenderGen: 0,
    activeRecognition: null,
    waitingSw: null,
    commandOrigin: 'text', // 'text' | 'voice'
    voiceConfidence: null,
    voiceConfirmedVisually: false
  };

  const els = {
    connDot: document.getElementById('connDot'),
    modeBadge: document.getElementById('modeBadge'),
    refreshBtn: document.getElementById('refreshBtn'),
    feedbackBanner: document.getElementById('feedbackBanner'),
    swUpdateBanner: document.getElementById('swUpdateBanner'),
    swUpdateBtn: document.getElementById('swUpdateBtn'),
    authCard: document.getElementById('authCard'),
    mainArea: document.getElementById('mainArea'),
    bottomNav: document.getElementById('bottomNav'),
    e2eeStatusPill: document.getElementById('e2eeStatusPill'),
    e2eeUnlockInput: document.getElementById('e2eeUnlockInput'),
    e2eeUnlockBtn: document.getElementById('e2eeUnlockBtn'),
    e2eeLockBtn: document.getElementById('e2eeLockBtn'),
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
    desktopSelectorWrap: document.getElementById('desktopSelectorWrap'),
    targetDeviceSelect: document.getElementById('targetDeviceSelect'),
    cmdInput: document.getElementById('cmdInput'),
    voiceConfirmWrap: document.getElementById('voiceConfirmWrap'),
    voiceConfirmChk: document.getElementById('voiceConfirmChk'),
    voiceDictateBtn: document.getElementById('voiceDictateBtn'),
    cmdSendBtn: document.getElementById('cmdSendBtn'),
    voiceHint: document.getElementById('voiceHint'),
    notifMinPriority: document.getElementById('notifMinPriority'),
    quietStart: document.getElementById('quietStart'),
    quietEnd: document.getElementById('quietEnd'),
    saveNotifBtn: document.getElementById('saveNotifBtn'),
    signOutBtn: document.getElementById('signOutBtn')
  };

  if (isLocalhost && ENV_CONFIG_VALID && els.demoModeBtn) {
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

  if (!ENV_CONFIG_VALID) {
    showBanner((envCfg && envCfg.configError) || 'Configuração de ambiente ausente (env-config.js). Login bloqueado por segurança.', true);
    if (els.cfgUrl) els.cfgUrl.disabled = true;
    if (els.cfgKey) els.cfgKey.disabled = true;
    if (els.loginEmail) els.loginEmail.disabled = true;
    if (els.loginPassword) els.loginPassword.disabled = true;
    if (els.e2eePass) els.e2eePass.disabled = true;
  }

  function renderDesktopSelector() {
    if (!els.desktopSelectorWrap || !els.targetDeviceSelect) return;
    const trustedDesktops = (Array.isArray(state.onlineDesktops) ? state.onlineDesktops : []);
    const untrustedList = Array.isArray(state.untrustedOnlineDevices) ? state.untrustedOnlineDevices : [];
    const prevSelected = state.selectedTargetDeviceId;
    els.targetDeviceSelect.textContent = '';

    // Aviso persistente quando o modo compatibilidade sem coluna `trusted` está ativo (T7.4).
    if (state.devicesTrustedCompatFallback) {
      const compatWrap = document.getElementById('desktopCompatBanner');
      const compatMsg = '⚠️ Modo compatibilidade: coluna trusted não verificada no banco (ausente/cache); desktops listados sem validação de confiança.';
      if (!compatWrap) {
        const banner = document.createElement('div');
        banner.id = 'desktopCompatBanner';
        banner.className = 'warn';
        banner.textContent = compatMsg;
        if (typeof els.desktopSelectorWrap.insertAdjacentElement === 'function') {
          els.desktopSelectorWrap.insertAdjacentElement('beforebegin', banner);
        }
      } else {
        compatWrap.textContent = compatMsg;
        compatWrap.className = 'warn';
      }
    } else {
      const oldCompat = document.getElementById('desktopCompatBanner');
      if (oldCompat) oldCompat.remove();
    }

    // Aviso visível quando ha desktop online mas NAO confiavel (nao confiavel = nunca alvo de envio).
    if (untrustedList.length > 0) {
      const wrap = document.getElementById('desktopTrustBanner');
      if (!wrap) {
        const banner = document.createElement('div');
        banner.id = 'desktopTrustBanner';
        banner.className = 'warn';
        banner.textContent = `⚠️ ${untrustedList.length} desktop(s) online mas NAO confirmado(s) como confiavel: sinais deles nao sao aceitos como alvo de envio.`;
        if (typeof els.desktopSelectorWrap.insertAdjacentElement === 'function') {
          els.desktopSelectorWrap.insertAdjacentElement('beforebegin', banner);
        }
      } else {
        wrap.textContent = `⚠️ ${untrustedList.length} desktop(s) online mas NAO confirmado(s) como confiavel: sinais deles nao sao aceitos como alvo de envio.`;
        wrap.className = 'warn';
      }
    } else {
      const old = document.getElementById('desktopTrustBanner');
      if (old) old.remove();
    }

    if (trustedDesktops.length === 0) {
      state.selectedTargetDeviceId = '';
      if (prevSelected) showBanner('Nenhum desktop confiavel/online disponivel. Confirme um desktop como confiavel antes de enviar instrucoes.', true);
      els.desktopSelectorWrap.classList.add('hidden');
      return;
    }
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Selecione o desktop alvo...';
    els.targetDeviceSelect.appendChild(placeholder);
    for (const d of trustedDesktops) {
      const opt = document.createElement('option');
      opt.value = d.id;
      opt.textContent = core.scrubSensitiveText(d.name || 'PC Desktop', 60);
      els.targetDeviceSelect.appendChild(opt);
    }

    // T7-D: nunca escolhe automaticamente desktop novo/nao-confiavel.
    //   - Um unico desktop confiavel: seleciona (necessario para fluxo de instrucao), mas somente se for confiavel.
    //   - Mais de um: nao seleciona automaticamente, força escolha explícita do usuario.
    if (trustedDesktops.length === 1) {
      if (prevSelected && prevSelected !== trustedDesktops[0].id) {
        showBanner('O desktop selecionado anteriormente nao esta mais na lista de alvos confiaveis; escolha outro alvo.', true);
      }
      state.selectedTargetDeviceId = trustedDesktops[0].id;
      els.targetDeviceSelect.value = trustedDesktops[0].id;
    } else {
      if (prevSelected && trustedDesktops.some((d) => d.id === prevSelected)) {
        els.targetDeviceSelect.value = prevSelected;
      } else {
        if (prevSelected) showBanner('O desktop selecionado anteriormente nao esta mais disponivel como alvo; escolha outro alvo explicitamente.', true);
        state.selectedTargetDeviceId = '';
        els.targetDeviceSelect.value = '';
      }
    }
    els.desktopSelectorWrap.classList.remove('hidden');
  }

  function updateE2eeBar() {
    const unlocked = Boolean(state.e2eeSecret && state.e2eeVerified);
    if (els.e2eeStatusPill) {
      els.e2eeStatusPill.textContent = unlocked ? '🔓 E2EE verificado' : '🔒 E2EE trancado';
      els.e2eeStatusPill.className = unlocked ? 'pill ok' : 'pill warn';
    }
    if (els.e2eeLockBtn) els.e2eeLockBtn.classList.toggle('hidden', !unlocked);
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

  async function refreshSessionToken(expectedSessionGen) {
    const mySessionGen = expectedSessionGen !== undefined ? expectedSessionGen : state.sessionGen;
    if (mySessionGen !== state.sessionGen) return false;
    if (state.inFlightTokenRefresh && state.inFlightTokenRefresh.sessionGen === mySessionGen) {
      return state.inFlightTokenRefresh.promise;
    }
    const url = state.supabaseUrl;
    const key = state.publishableKey;
    const rt = state.refreshToken;
    if (!rt || !url || !key) return false;
    const refreshPromise = (async () => {
      try {
        const res = await fetch(`${url}/auth/v1/token?grant_type=refresh_token`, {
          method: 'POST',
          headers: { apikey: key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: rt })
        });
        if (mySessionGen !== state.sessionGen) return false;
        const data = await res.json().catch(() => ({}));
        if (mySessionGen !== state.sessionGen) return false;
        if (!res.ok || !data.access_token) return false;
        state.accessToken = data.access_token;
        if (data.refresh_token) state.refreshToken = data.refresh_token;
        persistSession();
        return true;
      } catch {
        return false;
      } finally {
        if (state.inFlightTokenRefresh && state.inFlightTokenRefresh.promise === refreshPromise) {
          state.inFlightTokenRefresh = null;
        }
      }
    })();
    state.inFlightTokenRefresh = { sessionGen: mySessionGen, promise: refreshPromise };
    return refreshPromise;
  }

  async function supaFetch(path, { method = 'GET', body = null, _retried = false, expectedSessionGen } = {}) {
    const mySessionGen = expectedSessionGen !== undefined ? expectedSessionGen : state.sessionGen;
    const url = state.supabaseUrl;
    const key = state.publishableKey;
    const token = state.accessToken;
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        apikey: key,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined
    });
    if (mySessionGen !== state.sessionGen) {
      const staleErr = new Error('Sessão alterada durante a requisição.');
      staleErr.staleSession = true;
      throw staleErr;
    }
    if (res.status === 401 && !_retried) {
      // T8.1.2: se outro request concorrente na mesma sessão já renovou o accessToken,
      // reenvia diretamente sem disparar um segundo refresh_token.
      if (token && state.accessToken && state.accessToken !== token) {
        return supaFetch(path, { method, body, _retried: true, expectedSessionGen: mySessionGen });
      }
      const refreshed = await refreshSessionToken(mySessionGen);
      if (mySessionGen !== state.sessionGen) {
        const staleErr = new Error('Sessão alterada durante a requisição.');
        staleErr.staleSession = true;
        throw staleErr;
      }
      if (refreshed) {
        return supaFetch(path, { method, body, _retried: true, expectedSessionGen: mySessionGen });
      }
      await performSignOut({ skipRemote: true, reason: 'Sessão expirada. Faça login novamente.' });
      throw new Error('Sessão expirada.');
    }
    const data = await res.json().catch(() => null);
    if (mySessionGen !== state.sessionGen) {
      const staleErr = new Error('Sessão alterada durante a requisição.');
      staleErr.staleSession = true;
      throw staleErr;
    }
    if (!res.ok) {
      const err = new Error((data && (data.message || data.error || data.error_description)) || `HTTP ${res.status}`);
      err.status = res.status;
      err.statusCode = res.status;
      if (data && data.code) err.code = data.code;
      throw err;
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
    const updatedMs = snap.updatedAt ? Date.parse(snap.updatedAt) : NaN;
    const isStale = !Number.isFinite(updatedMs) || (Date.now() - updatedMs) > 24 * 60 * 60 * 1000;
    els.stCi.textContent = isStale && state.mode === 'cloud'
      ? `${snap.ciStatus} (⚠️ desatualizado)`
      : snap.ciStatus;
    els.stEnv.textContent = `${snap.stagingStatus} / ${snap.prodStatus}`;
    els.stNext.textContent = snap.updatedAt
      ? `${snap.nextStep} · Atualizado: ${new Date(updatedMs).toLocaleString('pt-BR')}`
      : (state.mode === 'cloud' ? `${snap.nextStep} (⚠️ sem snapshot recente)` : snap.nextStep);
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
    const myGen = ++state.approvalsRenderGen;
    if (!state.approvals.length) {
      els.approvalsList.textContent = '';
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = 'Nenhuma aprovação pendente no momento.';
      els.approvalsList.appendChild(empty);
      return;
    }

    const builtCards = [];
    for (const app of state.approvals) {
      const card = document.createElement('div');
      card.className = 'item-card';

      const head = document.createElement('div');
      head.className = 'row';
      const title = document.createElement('strong');
      title.textContent = core.scrubSensitiveText(app.tool || 'Solicitação', 60);
      const isHighRisk = String(app.risk_level || '').toLowerCase() === 'high';
      const pill = document.createElement('span');
      pill.className = `pill ${isHighRisk ? 'urgent' : 'important'}`;
      pill.textContent = `Risco: ${core.scrubSensitiveText(app.risk_level || 'medium', 16)}`;
      head.append(title, pill);

      const dec = await core.decryptE2eeV2(app.summary_enc || '', state.e2eeSecret);
      if (myGen !== state.approvalsRenderGen) return;
      // Em modo cloud:
      // 1) resumo plaintext (não cifrado em e2ee:v2) NUNCA é aprovável;
      // 2) paramsHashOk é FAIL-CLOSED: erro de busca do comando, params_enc vazio, hash ausente/divergente
      //    ou divergência entre summary e params BLOQUEIAM Aprovar;
      // 3) exibe integralmente resumo decifrado + parâmetros decifrados verificados por SHA-256 (sem truncamento silencioso).
      const isEncryptedOrDemo = state.mode === 'demo' || dec.encrypted === true;
      let paramsHashOk = state.mode === 'demo';
      let paramsWarning = '';
      let verifiedParamsDisplay = '';
      if (state.mode === 'cloud') {
        const linkedCmd = app.command_id ? state.commandsById.get(app.command_id) : null;
        const appTool = String(app.tool || '').trim();
        const cmdTool = linkedCmd ? String(linkedCmd.tool || '').trim() : '';
        const appHash = String(app.params_hash || '').trim();
        const cmdHash = linkedCmd ? String(linkedCmd.params_hash || '').trim() : '';

        if (state.refreshFailed) {
          paramsHashOk = false;
          paramsWarning = '⚠️ Falha ao atualizar dados do hub — aprovação bloqueada até novo refresh bem-sucedido.';
        } else if (!app.command_id || !linkedCmd) {
          paramsHashOk = false;
          paramsWarning = '⚠️ Comando vinculado indisponível (erro de busca ou ausente) — aprovação bloqueada.';
        } else if (!appTool || !cmdTool || appTool !== cmdTool) {
          paramsHashOk = false;
          paramsWarning = '⚠️ tool ausente ou divergente entre aprovação e comando vinculado — aprovação bloqueada.';
        } else if (appHash.length < 32 || cmdHash.length < 32 || appHash !== cmdHash) {
          paramsHashOk = false;
          paramsWarning = '⚠️ params_hash ausente ou divergente entre aprovação e comando vinculado — aprovação bloqueada.';
        } else if (!linkedCmd.params_enc || !core.isValidE2eeV2Format(linkedCmd.params_enc)) {
          paramsHashOk = false;
          paramsWarning = '⚠️ params_enc ausente ou não cifrado em e2ee:v2 — aprovação bloqueada.';
        } else {
          const decParams = await core.decryptE2eeV2(linkedCmd.params_enc, state.e2eeSecret);
          if (myGen !== state.approvalsRenderGen) return;
          if (!decParams.ok || !decParams.encrypted) {
            paramsHashOk = false;
            paramsWarning = '⚠️ Não foi possível decifrar params_enc do comando — aprovação bloqueada.';
          } else {
            try {
              const parsed = JSON.parse(decParams.text);
              const recomputed = await core.computeCommandParamsHash(appTool, parsed);
              if (myGen !== state.approvalsRenderGen) return;
              if (recomputed !== cmdHash) {
                paramsHashOk = false;
                paramsWarning = '⚠️ Divergência entre parâmetros decifrados e params_hash aprovado — bloqueado.';
              } else {
                const matchCheck = core.verifyApprovalSummaryMatchesParams(appTool, dec.text, parsed);
                if (!matchCheck.ok) {
                  paramsHashOk = false;
                  paramsWarning = `⚠️ ${matchCheck.error} — aprovação bloqueada.`;
                } else {
                  paramsHashOk = true;
                  const safeParams = core.sanitizeApprovalText(JSON.stringify(parsed));
                  verifiedParamsDisplay = safeParams.redacted
                    ? `Parâmetros verificados (SHA-256 OK): ${safeParams.text} [atenção: token técnico ocultado nos parâmetros]`
                    : `Parâmetros verificados (SHA-256 OK): ${safeParams.text}`;
                }
              }
            } catch {
              paramsHashOk = false;
              paramsWarning = '⚠️ Parâmetros decifrados inválidos — aprovação bloqueada.';
            }
          }
        }
      }
      const isReadable = Boolean(dec.ok && isEncryptedOrDemo && paramsHashOk && String(dec.text || '').trim().length > 0 && !state.refreshFailed);
      const isBusy = state.inFlightApprovals.has(app.id);
      const canReject = !isBusy && !state.refreshFailed;

      const summary = document.createElement('div');
      summary.className = 'muted';
      if (!isEncryptedOrDemo) {
        summary.textContent = '⚠️ Resumo não cifrado (e2ee:v2 ausente) — aprovação bloqueada no PWA.';
      } else if (!paramsHashOk) {
        summary.textContent = paramsWarning;
      } else if (isReadable) {
        const safeApp = core.sanitizeApprovalText(dec.text);
        const baseTxt = safeApp.redacted
          ? `${safeApp.text} [atenção: token técnico ocultado]`
          : safeApp.text;
        const fullDisplay = verifiedParamsDisplay ? `${baseTxt} | ${verifiedParamsDisplay}` : baseTxt;
        summary.textContent = fullDisplay.length > 4000
          ? `[Conteúdo extenso: ${fullDisplay.length} caracteres — revise integralmente antes de aprovar] ${fullDisplay}`
          : fullDisplay;
      } else {
        summary.textContent = dec.text || '🔒 Desbloqueie sua chave E2EE para ler o resumo antes de aprovar ou recusar.';
      }

      const noteInput = document.createElement('input');
      noteInput.type = 'text';
      noteInput.placeholder = 'Nota obrigatória para pedir correção...';
      noteInput.disabled = !isReadable || isBusy;

      let highRiskChk = null;
      if (isHighRisk) {
        const highWrap = document.createElement('label');
        highWrap.className = 'row';
        highRiskChk = document.createElement('input');
        highRiskChk.type = 'checkbox';
        highRiskChk.dataset.role = 'high-risk-confirm';
        highRiskChk.disabled = !isReadable || isBusy;
        const highTxt = document.createElement('span');
        highTxt.className = 'muted';
        highTxt.textContent = 'Confirmo que li os parâmetros desta ação de alto risco';
        highWrap.append(highRiskChk, highTxt);
        card.append(head, summary, highWrap, noteInput);
      } else {
        card.append(head, summary, noteInput);
      }

      const actions = document.createElement('div');
      actions.className = 'row';

      const btnApprove = document.createElement('button');
      btnApprove.type = 'button';
      btnApprove.className = 'btn primary';
      btnApprove.dataset.action = 'approve';
      btnApprove.textContent = 'Aprovar';
      btnApprove.disabled = !isReadable || isBusy || isHighRisk;

      const btnReject = document.createElement('button');
      btnReject.type = 'button';
      btnReject.className = 'btn danger';
      btnReject.dataset.action = 'reject';
      btnReject.textContent = 'Recusar';
      // Recusar é ação defensiva segura: permitida mesmo em aprovação ilegível/suspeita (desde que não em voo nem refresh falho)
      btnReject.disabled = !canReject;

      const btnFix = document.createElement('button');
      btnFix.type = 'button';
      btnFix.className = 'btn warn';
      btnFix.dataset.action = 'request_correction';
      btnFix.textContent = 'Pedir correção';
      btnFix.disabled = !isReadable || isBusy;

      if (highRiskChk) {
        highRiskChk.addEventListener('change', () => {
          btnApprove.disabled = !isReadable || state.inFlightApprovals.has(app.id) || !highRiskChk.checked;
        });
      }

      const lockButtons = (locked) => {
        btnApprove.disabled = locked || !isReadable || (isHighRisk && (!highRiskChk || !highRiskChk.checked));
        btnReject.disabled = locked || state.refreshFailed;
        btnFix.disabled = locked || !isReadable;
      };

      btnApprove.addEventListener('click', async () => {
        if (isHighRisk && (!highRiskChk || !highRiskChk.checked)) {
          showBanner('Marque a confirmação reforçada de alto risco antes de aprovar.', true);
          return;
        }
        lockButtons(true);
        await handleApprovalDecision(app.id, 'approve', '');
        lockButtons(false);
      });

      btnReject.addEventListener('click', async () => {
        lockButtons(true);
        await handleApprovalDecision(app.id, 'reject', '');
        lockButtons(false);
      });

      btnFix.addEventListener('click', async () => {
        lockButtons(true);
        await handleApprovalDecision(app.id, 'request_correction', noteInput.value);
        lockButtons(false);
      });

      actions.append(btnApprove, btnReject, btnFix);
      card.append(actions);
      builtCards.push(card);
    }
    if (myGen !== state.approvalsRenderGen) return;
    els.approvalsList.textContent = '';
    for (const card of builtCards) {
      els.approvalsList.appendChild(card);
    }
  }

  async function renderTimeline() {
    const myGen = ++state.timelineRenderGen;
    const filtered = await core.filterTimelineEvents(state.events, {
      source: state.timelineFilter,
      limit: 40,
      e2eeSecret: state.e2eeSecret
    });
    if (myGen !== state.timelineRenderGen) return;
    els.timelineList.textContent = '';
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
    if (state.inFlightApprovals.has(approvalId)) return { ok: false, duplicate: true };
    const mySessionGen = state.sessionGen;
    state.inFlightApprovals.add(approvalId);
    try {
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
      if (mySessionGen !== state.sessionGen) return { ok: false, staleSession: true };
      if (!req.ok) {
        showBanner(req.error, true);
        return { ok: false, error: req.error };
      }

      const res = await supaFetch(`/rest/v1/rpc/${req.rpc}`, {
        method: 'POST',
        body: req.args,
        expectedSessionGen: mySessionGen
      });
      if (mySessionGen !== state.sessionGen) return { ok: false, staleSession: true };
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
      if (mySessionGen !== state.sessionGen || (err && err.staleSession)) {
        return { ok: false, staleSession: true };
      }
      const msg = `Erro ao processar decisão: ${core.scrubSensitiveText(err.message, 120)}`;
      showBanner(msg, true);
      return { ok: false, error: msg };
    } finally {
      state.inFlightApprovals.delete(approvalId);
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
    if (state.inFlightSendCommand) return { ok: false, duplicate: true };
    state.inFlightSendCommand = true;
    if (els.cmdSendBtn) els.cmdSendBtn.disabled = true;
    try {
      const rawText = els.cmdInput ? els.cmdInput.value : '';
      const visuallyConfirmed = Boolean(state.voiceConfirmedVisually && els.voiceConfirmChk && els.voiceConfirmChk.checked);

      if (state.mode === 'demo') {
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

      if (!state.e2eeSecret || !state.e2eeVerified) {
        showBanner('Valide e desbloqueie sua chave E2EE antes de enviar instruções cifradas.', true);
        return { ok: false, needsE2eeUnlock: true };
      }

      const freshCutoff = Date.now() - 15 * 60 * 1000;
      const freshDesktops = (Array.isArray(state.onlineDesktops) ? state.onlineDesktops : [])
        .filter((d) => d && d.status === 'online' && d.last_seen_at && Date.parse(d.last_seen_at) >= freshCutoff);
      if (freshDesktops.length === 0) {
        state.selectedTargetDeviceId = '';
        showBanner('Nenhum desktop online e ativo (últimos 15 min). Envio bloqueado.', true);
        return { ok: false, deviceOffline: true };
      }

      const selectedDesktop = (els.targetDeviceSelect && els.targetDeviceSelect.value) || state.selectedTargetDeviceId || '';
      if (freshDesktops.length > 1 && !selectedDesktop) {
        showBanner('Há múltiplos desktops online. Selecione explicitamente o desktop alvo antes de enviar.', true);
        return { ok: false, multipleDesktops: true };
      }
      if (selectedDesktop && !freshDesktops.some((d) => d.id === selectedDesktop)) {
        state.selectedTargetDeviceId = '';
        if (els.targetDeviceSelect) els.targetDeviceSelect.value = '';
        showBanner('O desktop selecionado ficou offline ou inativo (stale). Escolha um desktop ativo sem fallback silencioso.', true);
        return { ok: false, deviceOffline: true };
      }
      const effectiveTargetId = selectedDesktop || (freshDesktops.length === 1 ? freshDesktops[0].id : null);
      const mySessionGen = state.sessionGen;

      const req = await core.buildPwaInstructionCommand({
        text: rawText,
        inputMode: state.commandOrigin,
        sttConfidence: state.voiceConfidence,
        visuallyConfirmed,
        e2eeSecret: state.e2eeSecret,
        targetDeviceId: effectiveTargetId
      });
      if (mySessionGen !== state.sessionGen) return { ok: false, staleSession: true };
      if (!req.ok) {
        if (req.needsVisualConfirmation && els.voiceConfirmWrap) {
          els.voiceConfirmWrap.classList.remove('hidden');
        }
        showBanner(req.error, true);
        return req;
      }

      const res = await supaFetch(`/rest/v1/rpc/${req.rpc}`, {
        method: 'POST',
        body: req.args,
        expectedSessionGen: mySessionGen
      });
      if (mySessionGen !== state.sessionGen) return { ok: false, staleSession: true };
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
      if (err && err.staleSession) {
        return { ok: false, staleSession: true };
      }
      const msg = `Falha ao enviar comando: ${core.scrubSensitiveText(err.message, 120)}`;
      showBanner(msg, true);
      return { ok: false, error: msg };
    } finally {
      state.inFlightSendCommand = false;
      if (els.cmdSendBtn) els.cmdSendBtn.disabled = false;
    }
  }

  // T7.3: fallback sem `trusted` SOMENTE quando o erro comprovar que a coluna `trusted`
  // não existe no banco (Postgres 42703 ou PostgREST PGRST204 referenciando a coluna `trusted`).
  // Status 400/404 isolado, PGRST205 ou regex genérica "not found" NÃO acionam fallback.
  function classifyMissingTrustedColumn(err) {
    if (!err) return false;
    const code = String(err.code || '').trim();
    const msg = String(err.message || '');
    return (code === '42703' || code === 'PGRST204') && /\btrusted\b/i.test(msg);
  }

  async function fetchDevices(expectedSessionGen) {
    const withTrusted = '/rest/v1/devices?device_type=eq.desktop&select=id,name,status,last_seen_at,e2ee_check_enc,trusted&order=last_seen_at.desc&limit=50';
    try {
      const r = await supaFetch(withTrusted, { expectedSessionGen });
      if (Array.isArray(r)) return { devices: r, usedTrustedFallback: false };
      throw new Error('Resposta inválida ao listar dispositivos.');
    } catch (err) {
      if (err && err.staleSession) throw err;
      if (classifyMissingTrustedColumn(err)) {
        const fallback = '/rest/v1/devices?device_type=eq.desktop&select=id,name,status,last_seen_at,e2ee_check_enc&order=last_seen_at.desc&limit=50';
        const r2 = await supaFetch(fallback, { expectedSessionGen });
        if (Array.isArray(r2)) return { devices: r2, usedTrustedFallback: true };
        throw new Error('Resposta inválida ao listar dispositivos (fallback).');
      }
      throw err;
    }
  }

  async function resetSessionUiAndState() {
    if (state.activeRecognition) {
      try { state.activeRecognition.abort(); } catch {}
      state.activeRecognition = null;
    }
    state.e2eeSecret = '';
    state.e2eeVerified = false;
    state.subscriptionId = '';
    state.statusSnapshot = null;
    state.approvals = [];
    state.events = [];
    state.commandsById = new Map();
    state.devicesTrustedCompatFallback = false;
    state.onlineDesktops = [];
    state.untrustedOnlineDevices = [];
    state.allDevices = [];
    state.selectedTargetDeviceId = '';
    state.refreshFailed = false;
    state.inFlightApprovals.clear();
    state.timelineFilter = 'all';
    switchView('status');
    if (els.timelineFilters && typeof els.timelineFilters.querySelectorAll === 'function') {
      els.timelineFilters.querySelectorAll('.chip').forEach((c) => {
        c.classList.toggle('active', (c.dataset && (c.dataset.source || 'all')) === 'all');
      });
    }
    resetVoiceState();
    if (els.voiceHint) els.voiceHint.textContent = '';
    if (els.e2eeUnlockInput) els.e2eeUnlockInput.value = '';
    if (els.cmdInput) els.cmdInput.value = '';
    if (els.targetDeviceSelect) els.targetDeviceSelect.value = '';
    if (els.approvalsList && typeof els.approvalsList.querySelectorAll === 'function') {
      els.approvalsList.querySelectorAll('input, textarea').forEach((inp) => { inp.value = ''; });
    }
    renderDesktopSelector();
    renderStatus();
    await renderApprovals();
    await renderTimeline();
    updateE2eeBar();
  }

  async function refreshAll() {
    if (state.mode !== 'cloud') {
      renderStatus();
      await renderApprovals();
      await renderTimeline();
      return;
    }
    const mySessionGen = state.sessionGen;
    const myRefreshGen = ++state.refreshGen;
    const isStale = () => (
      mySessionGen !== state.sessionGen ||
      myRefreshGen !== state.refreshGen ||
      state.mode !== 'cloud'
    );
    try {
      const [approvals, events, snapshots, devicesRes] = await Promise.all([
        supaFetch('/rest/v1/approvals?status=eq.pending&order=created_at.desc&limit=20', { expectedSessionGen: mySessionGen }),
        supaFetch('/rest/v1/hub_events?order=received_at.desc&limit=40', { expectedSessionGen: mySessionGen }),
        supaFetch('/rest/v1/project_status_snapshots?order=updated_at.desc&limit=1', { expectedSessionGen: mySessionGen }).catch(() => []),
        fetchDevices(mySessionGen)
      ]);
      if (isStale()) return;
      const nextApprovals = Array.isArray(approvals) ? approvals : [];
      const nextEvents = Array.isArray(events) ? events : [];
      const nextCommandsById = new Map();
      const cmdIds = nextApprovals.map((a) => a && a.command_id).filter(Boolean);
      if (cmdIds.length > 0) {
        const cmds = await supaFetch(`/rest/v1/commands?id=in.(${cmdIds.join(',')})&select=id,tool,params_enc,params_hash`, { expectedSessionGen: mySessionGen }).catch(() => []);
        if (isStale()) return;
        if (Array.isArray(cmds)) {
          for (const c of cmds) {
            if (c && c.id) nextCommandsById.set(c.id, c);
          }
        }
      }
      if (isStale()) return;
      state.approvals = nextApprovals;
      state.events = nextEvents;
      const devList = (devicesRes && Array.isArray(devicesRes.devices)) ? devicesRes.devices : [];
      const usedTrustedFallback = Boolean(devicesRes && devicesRes.usedTrustedFallback);
      state.devicesTrustedCompatFallback = usedTrustedFallback;
      const cutoff = Date.now() - 15 * 60 * 1000;
      // T7.3: só aceita `trusted` ausente quando o fallback comprovado acima (42703/PGRST204 da coluna trusted) aconteceu.
      // Se a query com `trusted` funcionou, exige estritamente `d.trusted === true`.
      const isEligibleTrusted = (d) => (usedTrustedFallback ? true : d.trusted === true);
      state.onlineDesktops = devList.filter((d) => d && d.status === 'online' && d.last_seen_at && Date.parse(d.last_seen_at) >= cutoff && isEligibleTrusted(d));
      state.allDevices = devList;
      state.untrustedOnlineDevices = devList.filter((d) => d && d.status === 'online' && d.last_seen_at && Date.parse(d.last_seen_at) >= cutoff && !isEligibleTrusted(d));
      state.commandsById = nextCommandsById;
      state.statusSnapshot = (Array.isArray(snapshots) && snapshots[0]) ? snapshots[0] : null;
      state.refreshFailed = false;
      renderDesktopSelector();
      renderStatus();
      await renderApprovals();
      if (isStale()) return;
      await renderTimeline();
    } catch (err) {
      if (isStale()) return;
      state.devicesTrustedCompatFallback = false;
      state.onlineDesktops = [];
      state.untrustedOnlineDevices = [];
      state.allDevices = [];
      state.events = [];
      state.commandsById = new Map();
      state.selectedTargetDeviceId = '';
      if (els.targetDeviceSelect) els.targetDeviceSelect.value = '';
      state.refreshFailed = true;
      renderDesktopSelector();
      await renderApprovals();
      if (isStale()) return;
      await renderTimeline();
      if (isStale()) return;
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
    updateE2eeBar();
  }

  async function performSignOut({ skipRemote = false, reason = 'Sessão local encerrada e chave E2EE removida da memória. Logout revoga apenas a sessão/refresh token corrente deste aparelho com scope=local; NÃO revoga JWTs já emitidos pelo Supabase, que seguem válidos até expirar, e NÃO derruba sessões de outros aparelhos.' } = {}) {
    const shouldRemoteLogout = !skipRemote && state.mode === 'cloud' && Boolean(state.accessToken);
    const prevUrl = state.supabaseUrl;
    const prevKey = state.publishableKey;
    const prevToken = state.accessToken;
    const prevSubId = state.subscriptionId;

    // T8.1: invalida imediatamente qualquer refresh/render em voo ANTES de aguardar rede.
    state.sessionGen += 1;
    state.e2eeGen += 1;
    state.refreshGen += 1;
    state.inFlightTokenRefresh = null;
    state.mode = 'offline';
    state.accessToken = '';
    state.refreshToken = '';
    state.subscriptionId = '';
    if (els.loginEmail) els.loginEmail.value = '';
    if (els.loginPassword) els.loginPassword.value = '';
    if (els.e2eePass) els.e2eePass.value = '';
    clearSessionStorage();
    await resetSessionUiAndState();
    els.authCard.classList.remove('hidden');
    els.mainArea.classList.add('hidden');
    els.bottomNav.classList.add('hidden');
    els.refreshBtn.classList.add('hidden');
    els.connDot.classList.remove('online');
    els.modeBadge.textContent = 'Offline';
    els.modeBadge.className = 'pill';
    showBanner(reason);

    if (shouldRemoteLogout) {
      if (prevSubId) {
        await fetch(`${prevUrl}/rest/v1/rpc/hub_revoke_push_subscription`, {
          method: 'POST',
          headers: {
            apikey: prevKey,
            Authorization: `Bearer ${prevToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ p_subscription_id: prevSubId })
        }).catch(() => {});
      }
      // T7-S: revoga a sessao/refresh token corrente no servidor (logout com scope=local
      // invalida o refresh token desta sessao apenas, sem afetar outros aparelhos).
      // Trata !res.ok explicitamente: endpoint ausente ou 4xx/5xx nao derruba o logout
      // local, que ainda limpa estado, disco (sessionStorage) e chave E2EE da memoria.
      try {
        const res = await fetch(`${prevUrl}/auth/v1/logout?scope=local`, {
          method: 'POST',
          headers: { apikey: prevKey, Authorization: `Bearer ${prevToken}` }
        });
        if (!res.ok) {
          // Endpoint indisponível ou erro de revogação: não bloqueia o logout local.
        }
      } catch {
        // Rede indisponível: logout local ainda ocorre.
      }
    }
    if (typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.ready) {
      try {
        const reg = await navigator.serviceWorker.ready;
        const sub = reg.pushManager && await reg.pushManager.getSubscription();
        if (sub) await sub.unsubscribe();
      } catch {}
    }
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
    showBanner('Preferências locais salvas neste aparelho (Push remoto fora do MVP).');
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
      { id: 'e2', source: 'antigravity', priority: 'important', sensitivity: 'personal', title: 'PWA Central endurecido', summary: 'E2EE v2, aprovação informada e revisão atômica.' },
      { id: 'e3', source: 'muse', priority: 'info', sensitivity: 'personal', title: 'oauth-broker v6 ativo', summary: 'Polling Google somente leitura sem 5xx.' }
    ];
    enterApp('demo');
    refreshAll();
    showBanner('Modo Demo Local ativo (somente localhost, nenhuma conta real conectada).');
  }

  function collectEncryptedSamples() {
    // T8.1: nunca permite usar amostras stale (approvals/events/devices) para destrancar E2EE após falha de refresh ou fora de cloud.
    if (state.refreshFailed || state.mode !== 'cloud') return [];
    const out = [];
    for (const d of state.allDevices || []) {
      if (d && core.isValidE2eeV2Format(d.e2ee_check_enc)) out.push(d.e2ee_check_enc);
    }
    for (const a of state.approvals || []) {
      if (a && core.isValidE2eeV2Format(a.summary_enc)) out.push(a.summary_enc);
    }
    for (const e of state.events || []) {
      if (e && core.isValidE2eeV2Format(e.title_enc)) out.push(e.title_enc);
      if (e && core.isValidE2eeV2Format(e.safe_summary_enc)) out.push(e.safe_summary_enc);
    }
    return out;
  }

  if (els.e2eeUnlockBtn) {
    els.e2eeUnlockBtn.addEventListener('click', async () => {
      if (state.inFlightUnlock) return;
      state.inFlightUnlock = true;
      els.e2eeUnlockBtn.disabled = true;
      try {
        const mySessionGen = state.sessionGen;
        const myE2eeGen = state.e2eeGen;
        const secret = els.e2eeUnlockInput ? els.e2eeUnlockInput.value.trim() : '';
        const check = await core.verifyE2eeSecretAgainstSamples(secret, collectEncryptedSamples());
        if (mySessionGen !== state.sessionGen || myE2eeGen !== state.e2eeGen || state.mode !== 'cloud') return;
        if (!check.ok || !check.verifiedByRecord) {
          state.e2eeSecret = '';
          state.e2eeVerified = false;
          updateE2eeBar();
          await renderApprovals();
          if (mySessionGen !== state.sessionGen || myE2eeGen !== state.e2eeGen || state.mode !== 'cloud') return;
          await renderTimeline();
          if (mySessionGen !== state.sessionGen || myE2eeGen !== state.e2eeGen || state.mode !== 'cloud') return;
          showBanner(check.error || 'Chave E2EE não pôde ser comprovada contra registros cifrados.', true);
          return;
        }
        state.e2eeSecret = secret;
        state.e2eeVerified = true;
        if (els.e2eeUnlockInput) els.e2eeUnlockInput.value = '';
        updateE2eeBar();
        await renderApprovals();
        if (mySessionGen !== state.sessionGen || myE2eeGen !== state.e2eeGen || state.mode !== 'cloud') return;
        await renderTimeline();
        if (mySessionGen !== state.sessionGen || myE2eeGen !== state.e2eeGen || state.mode !== 'cloud') return;
        showBanner('Chave E2EE verificada contra registros cifrados e desbloqueada em memória.');
      } finally {
        state.inFlightUnlock = false;
        els.e2eeUnlockBtn.disabled = false;
      }
    });
  }

  if (els.e2eeLockBtn) {
    els.e2eeLockBtn.addEventListener('click', async () => {
      // T8.1.2: lock usa geração própria (e2eeGen), SEM incrementar sessionGen,
      // para não invalidar refresh de token, sessão ou decisão/envio já disparados.
      state.e2eeGen += 1;
      const mySessionGen = state.sessionGen;
      const myE2eeGen = state.e2eeGen;
      state.e2eeSecret = '';
      state.e2eeVerified = false;
      if (els.e2eeUnlockInput) els.e2eeUnlockInput.value = '';
      updateE2eeBar();
      await renderApprovals();
      if (mySessionGen !== state.sessionGen || myE2eeGen !== state.e2eeGen) return;
      await renderTimeline();
      if (mySessionGen !== state.sessionGen || myE2eeGen !== state.e2eeGen) return;
      showBanner('Chave E2EE removida da memória.');
    });
  }

  els.loginForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!ENV_CONFIG_VALID) {
      showBanner((envCfg && envCfg.configError) || 'Configuração de ambiente ausente (env-config.js). Login bloqueado.', true);
      return;
    }
    const check = core.validatePwaConfig({
      supabaseUrl: els.cfgUrl.value,
      publishableKey: els.cfgKey.value,
      allowedProjectRefs: ALLOWED_PROJECT_REFS,
      requireExplicitPin: true
    });
    if (!check.ok) {
      showBanner(check.error, true);
      return;
    }
    // T8.1.1: captura geração de sessão ANTES do fetch para vencer restore concorrente e impedir mistura em double-submit.
    state.sessionGen += 1;
    state.e2eeGen += 1;
    state.refreshGen += 1;
    state.inFlightTokenRefresh = null;
    const loginSessionGen = state.sessionGen;
    const loginE2eeGen = state.e2eeGen;
    const rawEmail = els.loginEmail.value.trim();
    const rawPassword = els.loginPassword.value;
    const rawE2ee = els.e2eePass ? els.e2eePass.value.trim() : '';
    try {
      const res = await fetch(`${check.supabaseUrl}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { apikey: check.publishableKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: rawEmail,
          password: rawPassword
        })
      });
      if (loginSessionGen !== state.sessionGen) return;
      const data = await res.json().catch(() => ({}));
      if (loginSessionGen !== state.sessionGen) return;
      if (!res.ok || !data.access_token) {
        showBanner('Falha no login. Confira e-mail, senha e configuração do projeto.', true);
        return;
      }
      els.loginPassword.value = '';
      if (els.e2eePass) els.e2eePass.value = '';
      state.supabaseUrl = check.supabaseUrl;
      state.publishableKey = check.publishableKey;
      state.accessToken = data.access_token;
      state.refreshToken = data.refresh_token || '';
      state.subscriptionId = '';
      await resetSessionUiAndState();
      if (loginSessionGen !== state.sessionGen) return;
      try { localStorage.setItem(STORAGE_CFG_KEY, JSON.stringify({ url: check.supabaseUrl, key: check.publishableKey })); } catch {}
      persistSession();
      enterApp('cloud');
      await refreshAll();
      if (loginSessionGen !== state.sessionGen || state.mode !== 'cloud') return;
      if (state.refreshFailed) return;
      if (rawE2ee) {
        const ver = await core.verifyE2eeSecretAgainstSamples(rawE2ee, collectEncryptedSamples());
        if (loginSessionGen !== state.sessionGen || loginE2eeGen !== state.e2eeGen || state.mode !== 'cloud') return;
        if (ver.ok && ver.verifiedByRecord) {
          state.e2eeSecret = rawE2ee;
          state.e2eeVerified = true;
          updateE2eeBar();
          await renderApprovals();
          if (loginSessionGen !== state.sessionGen || state.mode !== 'cloud') return;
          await renderTimeline();
          if (loginSessionGen !== state.sessionGen || state.mode !== 'cloud') return;
        } else {
          state.e2eeSecret = '';
          state.e2eeVerified = false;
          updateE2eeBar();
          showBanner(`Conectado ao Hub, mas chave E2EE não liberada: ${ver.error}`, true);
          return;
        }
      }
      showBanner('Conectado ao Hub com segurança (RLS ativa).');
    } catch {
      if (loginSessionGen !== state.sessionGen) return;
      showBanner('Não foi possível conectar ao Supabase agora.', true);
    }
  });

  // Editar texto após ditado/confirmação MANTÉM origem 'voice' e INVALIDA confiança + confirmação prévia
  if (els.cmdInput) {
    els.cmdInput.addEventListener('input', () => {
      if (!String(els.cmdInput.value || '').trim()) {
        resetVoiceState();
        return;
      }
      if (state.commandOrigin === 'voice') {
        state.voiceConfidence = null;
        state.voiceConfirmedVisually = false;
        if (els.voiceConfirmChk) els.voiceConfirmChk.checked = false;
        if (els.voiceConfirmWrap) els.voiceConfirmWrap.classList.remove('hidden');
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
      const voiceSessionGen = state.sessionGen;
      const rec = new SpeechRec();
      state.activeRecognition = rec;
      rec.lang = 'pt-BR';
      rec.interimResults = false;
      els.voiceHint.textContent = 'Ouvindo... fale sua instrução.';
      rec.onresult = (e) => {
        if (voiceSessionGen !== state.sessionGen || state.mode === 'offline') return;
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
        if (voiceSessionGen !== state.sessionGen || state.mode === 'offline') return;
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

  if (els.targetDeviceSelect) {
    els.targetDeviceSelect.addEventListener('change', () => {
      state.selectedTargetDeviceId = els.targetDeviceSelect.value || '';
    });
  }
  if (els.swUpdateBtn) {
    els.swUpdateBtn.addEventListener('click', () => {
      if (state.waitingSw && typeof state.waitingSw.postMessage === 'function') {
        state.waitingSw.postMessage({ type: 'SKIP_WAITING' });
      }
      if (els.swUpdateBanner) els.swUpdateBanner.classList.add('hidden');
    });
  }

  function loadAndSyncSavedPrefs() {
    try {
      const savedPrefs = JSON.parse(localStorage.getItem(STORAGE_PREFS_KEY) || 'null');
      if (savedPrefs && typeof savedPrefs === 'object') {
        if (els.notifMinPriority && savedPrefs.minPriority) els.notifMinPriority.value = savedPrefs.minPriority;
        if (els.quietStart && savedPrefs.quietStart) els.quietStart.value = savedPrefs.quietStart;
        if (els.quietEnd && savedPrefs.quietEnd) els.quietEnd.value = savedPrefs.quietEnd;
        if (typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.controller) {
          navigator.serviceWorker.controller.postMessage({ type: 'SET_NOTIF_PREFS', prefs: savedPrefs });
        }
      }
    } catch {}
  }

  loadAndSyncSavedPrefs();

  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_CFG_KEY) || 'null');
    if (saved && saved.url) els.cfgUrl.value = saved.url;
    if (saved && saved.key) els.cfgKey.value = saved.key;
  } catch {}

  try {
    const sess = JSON.parse(sessionStorage.getItem(SESSION_AUTH_KEY) || 'null');
    if (ENV_CONFIG_VALID && sess && sess.url && sess.key && sess.refreshToken) {
      // Revalida config salva contra pin do ambiente antes de restaurar sessão
      const recheck = core.validatePwaConfig({
        supabaseUrl: sess.url,
        publishableKey: sess.key,
        allowedProjectRefs: ALLOWED_PROJECT_REFS,
        requireExplicitPin: true
      });
      if (!recheck.ok) {
        clearSessionStorage();
      } else {
        state.sessionGen += 1;
        const restoreGen = state.sessionGen;
        state.supabaseUrl = recheck.supabaseUrl;
        state.publishableKey = recheck.publishableKey;
        state.refreshToken = sess.refreshToken;
        state.subscriptionId = sess.subscriptionId || '';
        refreshSessionToken(restoreGen).then((ok) => {
          if (restoreGen !== state.sessionGen) return;
          if (ok) {
            enterApp('cloud');
            refreshAll();
          } else {
            clearSessionStorage();
          }
        });
      }
    }
  } catch {}

  if (ENV_CONFIG_VALID && typeof navigator !== 'undefined' && navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
    if (typeof navigator.serviceWorker.addEventListener === 'function') {
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        loadAndSyncSavedPrefs();
      });
    }
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      if (!reg) return;
      if (reg.waiting && navigator.serviceWorker.controller) {
        state.waitingSw = reg.waiting;
        if (els.swUpdateBanner) els.swUpdateBanner.classList.remove('hidden');
      }
      if (typeof reg.addEventListener !== 'function') return;
      reg.addEventListener('updatefound', () => {
        const worker = reg.installing;
        if (!worker || typeof worker.addEventListener !== 'function') return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) {
            state.waitingSw = worker;
            if (els.swUpdateBanner) els.swUpdateBanner.classList.remove('hidden');
          }
        });
      });
    }).catch(() => {});
  }
})();
