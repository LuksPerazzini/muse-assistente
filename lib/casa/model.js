'use strict';

/**
 * Modelo puro de derivação da Casa dos Canais (Fatia Casa-1).
 * Consome o snapshot normalizado do LivePipelineReadAdapter ou FixturePipelineReadAdapter
 * sem alterar a Edge Function e sem inventar trabalho ou bloqueio.
 *
 * Mapeamento etapa -> status derivado:
 * - aprovacao_lucas                     => 'awaiting-approval' (mão levantada + cartão "Precisa de você")
 * - ideia/roteiro/audio/montagem/revisao com em_curso=true  => 'working'
 * - ideia/roteiro/audio/montagem/revisao com em_curso=false => 'queued' (morador na fila no cômodo do canal, sem fingir trabalho)
 * - agendado                            => 'idle' (já agendado; não finge produção ativa)
 * - publicado com evento recente (<=2h) => 'done' (concluído recente; depois volta a 'idle')
 * - sem item ativo / canal fora da esteira => 'idle' (descansa na copa/lounge)
 * - blocked                             => SOMENTE se houver sinal real explícito (nunca inventado)
 */

const DONE_RECENT_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 horas
const OFFICE_ACTIVITY_WINDOW_MS = 30 * 60 * 1000; // 30 minutos

const CASA_ROOMS = Object.freeze([
  { id: 'recepcao', name: 'Recepção', kind: 'common', channel: null, color: '#94a3b8', desc: 'Entrada da casa, triagem e boas-vindas.' },
  { id: 'hub', name: 'Hub Central', kind: 'project', channel: null, color: '#34d399', desc: 'Coordenação geral da gerente Muse e visão da fila.' },
  { id: 'estudio_tiktok', name: 'Estúdio TikTok', kind: 'project', channel: 'tiktok_dentroem3d', color: '#2dd4bf', desc: 'Produção 3D @dentroem3d (ring light, microfone, REC).' },
  { id: 'biblioteca_youtube', name: 'Biblioteca YouTube', kind: 'project', channel: 'youtube_horizonte_codigo', color: '#f87171', desc: 'Horizonte Secreto + Código Mental (pesquisa e roteiros).' },
  { id: 'quarto_instagram', name: 'Quarto Instagram', kind: 'project', channel: 'instagram_futureaihub1', color: '#f472b6', desc: '@futureaihub1 (Reels e Carrosséis 2:1).' },
  { id: 'escritorio_esteira', name: 'Escritório Esteira', kind: 'project', channel: null, color: '#38bdf8', desc: 'Arquitetura de fluxo, revisões e rack de sincronização.' },
  { id: 'copa', name: 'Copa', kind: 'common', channel: null, color: '#60a5fa', desc: 'Café, máquina de venda e descanso dos agentes idle.' },
  { id: 'lounge', name: 'Lounge', kind: 'common', channel: null, color: '#a78bfa', desc: 'Sofá, TV, quadro da fila e pausa entre etapas.' },
  { id: 'lago_capivara', name: 'Jardim Capivara', kind: 'project', channel: null, color: '#4ade80', desc: 'A Herança da Capivara (fora da esteira ativa nesta fatia).' },
  { id: 'garagem_labs', name: 'Garagem Labs', kind: 'project', channel: null, color: '#fb923c', desc: 'Protótipos e oficina técnica (fora da esteira ativa nesta fatia).' },
  { id: 'cofre_financeiro', name: 'Cofre', kind: 'project', channel: null, color: '#fbbf24', desc: 'Guarda da reserva mínima (< 3 dias) e integridade.' }
]);

const CASA_AGENTS = Object.freeze([
  { id: 'muse', name: 'Muse', role: 'Gerente de Operações', roomId: 'hub', channel: null, hair: '#0f172a', outfit: '#10b981', skin: '#f1c27d', restRoom: 'hub' },
  { id: 'nina', name: 'Nina', role: 'Roteirista 3D', roomId: 'estudio_tiktok', channel: 'tiktok_dentroem3d', stages: ['ideia', 'roteiro'], hair: '#7c2d12', outfit: '#14b8a6', skin: '#f1c27d', restRoom: 'copa' },
  { id: 'bento', name: 'Bento', role: 'Editor & Montador', roomId: 'estudio_tiktok', channel: 'tiktok_dentroem3d', stages: ['audio', 'montagem', 'revisao', 'aprovacao_lucas', 'publicado'], hair: '#1e293b', outfit: '#0d9488', skin: '#e0ac69', restRoom: 'lounge' },
  { id: 'helena', name: 'Helena', role: 'Pesquisadora YT', roomId: 'biblioteca_youtube', channel: 'youtube_horizonte_codigo', stages: ['ideia', 'roteiro'], hair: '#451a03', outfit: '#ef4444', skin: '#f1c27d', restRoom: 'copa' },
  { id: 'caio', name: 'Caio', role: 'Produtor YT', roomId: 'biblioteca_youtube', channel: 'youtube_horizonte_codigo', stages: ['audio', 'montagem'], hair: '#1f2937', outfit: '#dc2626', skin: '#c68642', restRoom: 'lounge' },
  { id: 'greta', name: 'Greta', role: 'Revisora YT', roomId: 'biblioteca_youtube', channel: 'youtube_horizonte_codigo', stages: ['revisao', 'aprovacao_lucas', 'publicado'], hair: '#b45309', outfit: '#b91c1c', skin: '#ffdbac', restRoom: 'copa' },
  { id: 'sofia', name: 'Sofia', role: 'Diretora Criativa IG', roomId: 'quarto_instagram', channel: 'instagram_futureaihub1', stages: ['ideia', 'roteiro', 'audio', 'montagem', 'revisao', 'aprovacao_lucas', 'publicado'], hair: '#3b0764', outfit: '#ec4899', skin: '#f1c27d', restRoom: 'lounge' },
  { id: 'ivo', name: 'Ivo', role: 'Arquiteto de Fluxo', roomId: 'escritorio_esteira', channel: null, hair: '#334155', outfit: '#0284c7', skin: '#e0ac69', restRoom: 'copa' },
  { id: 'livia', name: 'Lívia', role: 'Qualidade & Revisão', roomId: 'escritorio_esteira', channel: null, hair: '#713f12', outfit: '#0ea5e9', skin: '#ffdbac', restRoom: 'lounge' },
  { id: 'capitu', name: 'Capitu', role: 'Narradora Capivara', roomId: 'lago_capivara', channel: null, hair: '#78350f', outfit: '#22c55e', skin: '#d97706', restRoom: 'lago_capivara' },
  { id: 'enzo', name: 'Enzo', role: 'Engenheiro Labs', roomId: 'garagem_labs', channel: null, hair: '#111827', outfit: '#ea580c', skin: '#e0ac69', restRoom: 'copa' },
  { id: 'yuri', name: 'Yuri', role: 'Prototipador', roomId: 'garagem_labs', channel: null, hair: '#1e3a8a', outfit: '#f97316', skin: '#f1c27d', restRoom: 'lounge' },
  { id: 'teo', name: 'Téo', role: 'Testes & Bancada', roomId: 'garagem_labs', channel: null, hair: '#3f3f46', outfit: '#fb923c', skin: '#c68642', restRoom: 'copa' },
  { id: 'vera', name: 'Vera', role: 'Guardiã do Cofre', roomId: 'cofre_financeiro', channel: null, hair: '#475569', outfit: '#d97706', skin: '#f1c27d', restRoom: 'cofre_financeiro' }
]);

const PRODUCTION_STAGES = new Set(['ideia', 'roteiro', 'audio', 'montagem', 'revisao']);

const YOUTUBE_CHANNEL_SET = new Set([
  'youtube_horizonte_codigo',
  'youtube_horizonte_secreto',
  'youtube_codigo_mental'
]);

function matchesAgentChannel(agentChannel, itemChannel) {
  if (!agentChannel || !itemChannel) return false;
  if (agentChannel === itemChannel) return true;
  return agentChannel === 'youtube_horizonte_codigo' && YOUTUBE_CHANNEL_SET.has(itemChannel);
}

function parseMs(iso) {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Deriva o status visual honesto de um item do snapshot.
 */
function deriveItemStatus(item, nowMs) {
  if (!item || typeof item !== 'object') return 'idle';
  if (item.etapa === 'aprovacao_lucas') return 'awaiting-approval';
  if (PRODUCTION_STAGES.has(item.etapa)) {
    return item.emCurso ? 'working' : 'queued';
  }
  if (item.etapa === 'agendado') {
    return 'idle';
  }
  if (item.etapa === 'publicado') {
    const pubMs = parseMs(item.publicadoEm || item.atualizadoEm);
    if (pubMs !== null && Number.isFinite(nowMs) && (nowMs - pubMs) >= 0 && (nowMs - pubMs) <= DONE_RECENT_WINDOW_MS) {
      return 'done';
    }
    return 'idle';
  }
  return 'idle';
}

function statusPriority(st) {
  if (st === 'awaiting-approval') return 5;
  if (st === 'working') return 4;
  if (st === 'queued') return 3;
  if (st === 'done') return 2;
  return 1;
}

function deriveCasaState(snapshot, { nowDate = new Date(), officeOpen = true } = {}) {
  const nowMs = nowDate.getTime();
  const snap = snapshot || {};
  const items = Array.isArray(snap.items) ? snap.items : [];
  const reserves = Array.isArray(snap.reserves) ? snap.reserves : [];
  const activity = Array.isArray(snap.activity) ? snap.activity : [];
  const minReserve = snap.minimumReserve || { diasDeReserva: null, alertLevel: 'unknown' };

  const needsApproval = items.filter((it) => it && it.etapa === 'aprovacao_lucas');
  const workingItems = items.filter((it) => it && PRODUCTION_STAGES.has(it.etapa) && Boolean(it.emCurso));
  const reviewItems = items.filter((it) => it && it.etapa === 'revisao' && Boolean(it.emCurso));

  const latestEventMs = activity.reduce((max, ev) => {
    const ms = parseMs(ev && (ev.ocorreuEm || ev.atualizadoEm));
    return ms !== null && ms > max ? ms : max;
  }, -Infinity);
  const hasRecentEvent = Number.isFinite(latestEventMs) && (nowMs - latestEventMs) >= 0 && (nowMs - latestEventMs) <= OFFICE_ACTIVITY_WINDOW_MS;

  const agents = CASA_AGENTS.map((def) => {
    if (!officeOpen) {
      return {
        ...def,
        status: 'off-duty',
        currentRoomId: null,
        taskLabel: 'Expediente fechado',
        itemId: null,
        raisedHand: false
      };
    }

    let status = 'idle';
    let taskLabel = 'Sem tarefa ativa';
    let itemId = null;

    if (def.id === 'muse') {
      if (needsApproval.length > 0) {
        status = 'awaiting-approval';
        taskLabel = `${needsApproval.length} ${needsApproval.length === 1 ? 'item espera' : 'itens esperam'} aprovação`;
        itemId = needsApproval[0].id;
      } else if (workingItems.length > 0) {
        status = 'working';
        taskLabel = `Coordenando ${workingItems.length} ${workingItems.length === 1 ? 'item ativo' : 'itens ativos'}`;
        itemId = workingItems[0].id;
      } else {
        status = 'idle';
        taskLabel = 'Hub tranquilo · aguardando demanda';
      }
    } else if (def.id === 'vera') {
      if (typeof minReserve.diasDeReserva === 'number' && minReserve.diasDeReserva < 3) {
        status = 'awaiting-approval';
        taskLabel = `Reserva crítica: ${minReserve.diasDeReserva}d (< 3d)`;
      } else if (typeof minReserve.diasDeReserva === 'number') {
        status = 'idle';
        taskLabel = `Reserva mínima: ${minReserve.diasDeReserva} dias`;
      } else {
        status = 'idle';
        taskLabel = 'Reserva sem fonte';
      }
    } else if (def.id === 'ivo' || def.id === 'livia') {
      if (def.id === 'livia' && reviewItems.length > 0) {
        status = 'working';
        taskLabel = `Revisando: ${reviewItems[0].tema}`;
        itemId = reviewItems[0].id;
      } else if (def.id === 'ivo' && hasRecentEvent) {
        status = 'working';
        taskLabel = 'Sincronizando eventos da esteira';
      } else {
        status = 'idle';
        taskLabel = 'Aguardando movimentação';
      }
    } else if (def.channel) {
      const channelItems = items.filter((it) => it && matchesAgentChannel(def.channel, it.canal));
      const preferred = Array.isArray(def.stages)
        ? channelItems.filter((it) => def.stages.includes(it.etapa))
        : channelItems;

      // Escolhe o item de maior prioridade visual (awaiting-approval > working > queued > done > idle)
      let best = null;
      let bestStatus = 'idle';
      for (const it of preferred) {
        const st = deriveItemStatus(it, nowMs);
        if (!best || statusPriority(st) > statusPriority(bestStatus)) {
          best = it;
          bestStatus = st;
        }
      }

      if (best && bestStatus === 'queued') {
        status = 'queued';
        taskLabel = `Na fila (${best.etapa}): ${best.tema || best.id}`;
        itemId = best.id;
      } else if (best && bestStatus !== 'idle') {
        status = bestStatus;
        taskLabel = best.tema || best.id;
        itemId = best.id;
      } else {
        status = 'idle';
        taskLabel = 'Descansando · sem item em curso';
      }
    } else {
      // Capitu, Enzo, Yuri, Téo: fora da esteira ativa nesta fatia -> idle honesto
      status = 'idle';
      taskLabel = 'Fora da esteira ativa';
    }

    const staysInWorkRoom = status === 'working' || status === 'awaiting-approval' || status === 'queued' || status === 'done';
    const currentRoomId = staysInWorkRoom ? def.roomId : def.restRoom;

    return {
      ...def,
      status,
      currentRoomId,
      taskLabel,
      itemId,
      raisedHand: status === 'awaiting-approval'
    };
  });

  const rooms = CASA_ROOMS.map((room) => {
    const occupants = agents.filter((a) => a.currentRoomId === room.id);
    const assigned = agents.filter((a) => a.roomId === room.id);
    const roomItems = room.channel ? items.filter((it) => it && matchesAgentChannel(room.channel, it.canal)) : [];
    const reserve = room.channel ? (reserves.find((r) => matchesAgentChannel(room.channel, r.canal)) || null) : null;
    const hasActiveWork = occupants.some((a) => a.status === 'working' || a.status === 'awaiting-approval');
    return {
      ...room,
      occupantsCount: occupants.length,
      assignedCount: assigned.length,
      active: officeOpen && hasActiveWork,
      items: roomItems,
      reserve
    };
  });

  const counts = {
    online: officeOpen ? agents.length : 0,
    working: agents.filter((a) => a.status === 'working').length,
    queued: agents.filter((a) => a.status === 'queued').length,
    awaitingApproval: agents.filter((a) => a.status === 'awaiting-approval').length,
    idle: agents.filter((a) => a.status === 'idle').length,
    done: agents.filter((a) => a.status === 'done').length
  };

  return {
    officeOpen,
    counts,
    rooms,
    agents,
    needsApproval,
    activity,
    minReserve
  };
}

/**
 * Demonstração local da caixa de pedido para a gerente Muse (Fatia Casa-1).
 * Puramente local e determinística: NÃO grava, NÃO chama API de IA, NÃO dispara automação.
 */
function planManagerOrderDemo(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  const tasks = [];

  if (/tiktok|3d|dentro|chuveiro|leva/.test(lower)) {
    tasks.push({ agentId: 'nina', agentName: 'Nina', room: 'Estúdio TikTok', step: 'Roteiro e storyboard 3D', stage: 'roteiro' });
    tasks.push({ agentId: 'bento', agentName: 'Bento', room: 'Estúdio TikTok', step: 'Montagem 9:16 + revisão final', stage: 'montagem' });
  }
  if (/insta|reel|carrossel|futureaihub/.test(lower)) {
    tasks.push({ agentId: 'sofia', agentName: 'Sofia', room: 'Quarto Instagram', step: 'Criar peça (proporção 2 reels : 1 carrossel)', stage: 'roteiro' });
  }
  if (/youtube|yt|horizonte|c[oó]digo/.test(lower)) {
    tasks.push({ agentId: 'helena', agentName: 'Helena', room: 'Biblioteca YouTube', step: 'Pesquisa e pauta semanal', stage: 'ideia' });
    tasks.push({ agentId: 'greta', agentName: 'Greta', room: 'Biblioteca YouTube', step: 'Revisão e conferência do log', stage: 'revisao' });
  }
  if (/reserva|agenda|cofre|alerta/.test(lower)) {
    tasks.push({ agentId: 'vera', agentName: 'Vera', room: 'Cofre', step: 'Auditar reserva mínima (< 3 dias)', stage: 'revisao' });
  }

  if (tasks.length === 0) {
    tasks.push({ agentId: 'nina', agentName: 'Nina', room: 'Estúdio TikTok', step: 'Avaliar adaptação para formato curto 3D', stage: 'ideia' });
    tasks.push({ agentId: 'sofia', agentName: 'Sofia', room: 'Quarto Instagram', step: 'Avaliar pauta de Reel/Carrossel', stage: 'ideia' });
    tasks.push({ agentId: 'ivo', agentName: 'Ivo', room: 'Escritório Esteira', step: 'Organizar prioridades na fila', stage: 'revisao' });
  }

  tasks.push({ agentId: 'muse', agentName: 'Muse', room: 'Hub Central', step: 'Consolidar plano e chamar Lucas para aprovação', stage: 'aprovacao_lucas' });

  return {
    demoOnly: true,
    notice: 'DEMO LOCAL · NÃO GRAVA NO BANCO · SEM API DE IA',
    request: text,
    tasks
  };
}

module.exports = {
  CASA_ROOMS,
  CASA_AGENTS,
  DONE_RECENT_WINDOW_MS,
  OFFICE_ACTIVITY_WINDOW_MS,
  deriveItemStatus,
  deriveCasaState,
  planManagerOrderDemo
};
