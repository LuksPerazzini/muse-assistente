(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CasaInteractions = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * Pontos de interação declarativos por objeto (Fatia Casa-4).
   * Cada ponto declara:
   * - id, roomId, kind, propAnchor
   * - allowedStatuses: quais status honestos podem usar este objeto
   * - allowedAgents: opcional, restringe o ponto a moradores específicos
   * - isChannelDesk: true para mesas de produção de canal (idle NUNCA pode usar)
   * - approach: [x, y] ponto livre de aproximação antes de sentar/usar (evita atravessar prop)
   * - usePos: [x, y] posição exata durante o uso
   * - facingLeft: orientação horizontal durante o uso
   * - pose: pose da folha ('work' | 'idle' | 'raise')
   * - seatOffsetY: ajuste vertical ao sentar ou entrar na água
   * - durationRange: [minSec, maxSec] duração típica do uso
   * - effect: efeito visual disparado no prop apenas durante uso ativo
   * - icon: ícone discreto opcional (nunca texto inventado de trabalho)
   */
  const INTERACTION_POINTS = Object.freeze([
    // --- HUB CENTRAL (mesa de frente pra porta, kanban atrás, cadeira encaixada) ---
    // Mesa da gerente Muse (não é mesa de produção de canal): Muse senta quando working, idle ou aguardando
    {
      id: 'hub_desk', roomId: 'hub', kind: 'desk', isChannelDesk: false,
      allowedStatuses: ['working', 'idle', 'awaiting-approval'], allowedAgents: ['muse'],
      approach: [216, 174], usePos: [272, 178], facingLeft: false,
      pose: 'work', seatOffsetY: 3, durationRange: [20, 34], effect: 'pc_screen', icon: null
    },
    {
      id: 'hub_kanban', roomId: 'hub', kind: 'kanban', isChannelDesk: false,
      allowedStatuses: ['idle', 'working'], allowedAgents: ['muse'],
      approach: [216, 150], usePos: [272, 146], facingLeft: false,
      pose: 'idle', seatOffsetY: 0, durationRange: [5, 9], effect: 'kanban_point', icon: '📋'
    },

    // --- RECEPÇÃO (balcão central com cadeira atrás, poltronas de espera na parede esquerda) ---
    {
      id: 'recepcao_desk', roomId: 'recepcao', kind: 'reception', isChannelDesk: false,
      allowedStatuses: ['idle'],
      approach: [168, 144], usePos: [113, 144], facingLeft: false,
      pose: 'work', seatOffsetY: 3, durationRange: [10, 18], effect: 'reception_sit', icon: '🔔'
    },

    // --- ESTÚDIO TIKTOK (cenário à esquerda + 2 mesas de edição com cadeira atrás) ---
    {
      id: 'tiktok_desk_1', roomId: 'estudio_tiktok', kind: 'desk', isChannelDesk: true,
      allowedStatuses: ['working', 'queued'], allowedAgents: ['nina', 'bento'],
      approach: [442, 184], usePos: [391, 184], facingLeft: false,
      pose: 'work', seatOffsetY: 3, durationRange: [22, 36], effect: 'pc_screen', icon: null
    },
    {
      id: 'tiktok_desk_2', roomId: 'estudio_tiktok', kind: 'desk', isChannelDesk: true,
      allowedStatuses: ['working', 'queued'], allowedAgents: ['bento', 'nina'],
      approach: [442, 124], usePos: [486, 124], facingLeft: false,
      pose: 'work', seatOffsetY: 3, durationRange: [22, 36], effect: 'pc_screen', icon: null
    },

    // --- BIBLIOTECA YOUTUBE (estantes na parede + 2 mesas com cadeira atrás) ---
    {
      id: 'yt_desk_1', roomId: 'biblioteca_youtube', kind: 'desk', isChannelDesk: true,
      allowedStatuses: ['working', 'queued'], allowedAgents: ['helena', 'caio', 'greta'],
      approach: [610, 184], usePos: [561, 184], facingLeft: false,
      pose: 'work', seatOffsetY: 3, durationRange: [22, 36], effect: 'pc_screen', icon: null
    },
    {
      id: 'yt_desk_2', roomId: 'biblioteca_youtube', kind: 'desk', isChannelDesk: true,
      allowedStatuses: ['working', 'queued'], allowedAgents: ['caio', 'greta', 'helena'],
      approach: [610, 184], usePos: [659, 184], facingLeft: false,
      pose: 'work', seatOffsetY: 3, durationRange: [22, 36], effect: 'pc_screen', icon: null
    },
    {
      id: 'yt_bookshelf', roomId: 'biblioteca_youtube', kind: 'bookshelf', isChannelDesk: false,
      allowedStatuses: ['idle', 'queued'], allowedAgents: ['helena', 'caio', 'greta'],
      approach: [610, 158], usePos: [561, 156], facingLeft: false,
      pose: 'idle', seatOffsetY: 0, durationRange: [7, 13], effect: 'book_read', icon: '📖'
    },

    // --- QUARTO INSTAGRAM (mesa à esquerda com cadeira atrás, área de gravação livre à direita) ---
    {
      id: 'ig_desk', roomId: 'quarto_instagram', kind: 'desk', isChannelDesk: true,
      allowedStatuses: ['working', 'queued'], allowedAgents: ['sofia'],
      approach: [798, 178], usePos: [741, 178], facingLeft: false,
      pose: 'work', seatOffsetY: 3, durationRange: [22, 36], effect: 'pc_screen', icon: null
    },

    // --- ESCRITÓRIO ESTEIRA (rack no canto + kanban + 2 mesas com cadeira atrás) ---
    {
      id: 'esteira_desk_1', roomId: 'escritorio_esteira', kind: 'desk', isChannelDesk: true,
      allowedStatuses: ['working', 'queued'], allowedAgents: ['ivo', 'livia'],
      approach: [922, 184], usePos: [880, 184], facingLeft: false,
      pose: 'work', seatOffsetY: 3, durationRange: [22, 36], effect: 'pc_screen', icon: null
    },
    {
      id: 'esteira_desk_2', roomId: 'escritorio_esteira', kind: 'desk', isChannelDesk: true,
      allowedStatuses: ['working', 'queued'], allowedAgents: ['livia', 'ivo'],
      approach: [922, 184], usePos: [966, 184], facingLeft: false,
      pose: 'work', seatOffsetY: 3, durationRange: [22, 36], effect: 'pc_screen', icon: null
    },
    {
      id: 'esteira_kanban', roomId: 'escritorio_esteira', kind: 'kanban', isChannelDesk: false,
      allowedStatuses: ['idle', 'queued'], allowedAgents: ['ivo', 'livia'],
      approach: [922, 154], usePos: [950, 148], facingLeft: false,
      pose: 'idle', seatOffsetY: 0, durationRange: [6, 11], effect: 'kanban_point', icon: '📋'
    },

    // --- COPA (geladeira à esquerda, café à direita, porta central livre, mesa embaixo) ---
    {
      id: 'copa_coffee', roomId: 'copa', kind: 'coffee', isChannelDesk: false,
      allowedStatuses: ['idle', 'working'],
      approach: [142, 444], usePos: [186, 444], facingLeft: false,
      pose: 'idle', seatOffsetY: 0, durationRange: [5, 9], effect: 'coffee_brew', icon: '☕'
    },
    {
      id: 'copa_fridge', roomId: 'copa', kind: 'fridge', isChannelDesk: false,
      allowedStatuses: ['idle'],
      approach: [112, 444], usePos: [76, 444], facingLeft: true,
      pose: 'idle', seatOffsetY: 0, durationRange: [4, 7], effect: 'fridge_open', icon: '🧊'
    },
    {
      id: 'copa_table_1', roomId: 'copa', kind: 'table', isChannelDesk: false,
      allowedStatuses: ['idle', 'working'],
      approach: [122, 456], usePos: [98, 466], facingLeft: false,
      pose: 'work', seatOffsetY: 3, durationRange: [9, 16], effect: 'table_cup', icon: '☕'
    },
    {
      id: 'copa_table_2', roomId: 'copa', kind: 'table', isChannelDesk: false,
      allowedStatuses: ['idle', 'working'],
      approach: [142, 456], usePos: [168, 466], facingLeft: true,
      pose: 'work', seatOffsetY: 3, durationRange: [9, 16], effect: 'table_cup', icon: '☕'
    },
    {
      id: 'copa_table_3', roomId: 'copa', kind: 'table', isChannelDesk: false,
      allowedStatuses: ['idle', 'working'],
      approach: [62, 504], usePos: [98, 504], facingLeft: false,
      pose: 'work', seatOffsetY: 2, durationRange: [9, 16], effect: 'table_cup', icon: '☕'
    },
    {
      id: 'copa_table_4', roomId: 'copa', kind: 'table', isChannelDesk: false,
      allowedStatuses: ['idle', 'working'],
      approach: [204, 504], usePos: [168, 504], facingLeft: true,
      pose: 'work', seatOffsetY: 2, durationRange: [9, 16], effect: 'table_cup', icon: '☕'
    },

    // --- LOUNGE (sofá virado pro sul, assento NA FRENTE do encosto, mesinha na frente) ---
    {
      id: 'lounge_sofa_1', roomId: 'lounge', kind: 'sofa', isChannelDesk: false,
      allowedStatuses: ['idle'],
      approach: [262, 464], usePos: [306, 434], facingLeft: false,
      pose: 'work', seatOffsetY: 3, durationRange: [11, 19], effect: 'sofa_sit', icon: '🛋'
    },
    {
      id: 'lounge_sofa_2', roomId: 'lounge', kind: 'sofa', isChannelDesk: false,
      allowedStatuses: ['idle'],
      approach: [404, 464], usePos: [360, 434], facingLeft: true,
      pose: 'work', seatOffsetY: 3, durationRange: [11, 19], effect: 'sofa_sit', icon: '🛋'
    },

    // --- JARDIM CAPIVARA (ponte caminhável + lago da Capitu) ---
    {
      id: 'capivara_bridge', roomId: 'lago_capivara', kind: 'bridge', isChannelDesk: false,
      allowedStatuses: ['idle'],
      approach: [530, 396], usePos: [530, 452], facingLeft: false,
      pose: 'idle', seatOffsetY: 0, durationRange: [6, 11], effect: 'bridge_walk', icon: '🌿'
    },
    {
      id: 'capivara_pond', roomId: 'lago_capivara', kind: 'pond', isChannelDesk: false,
      allowedStatuses: ['idle'], allowedAgents: ['capitu'],
      approach: [530, 452], usePos: [558, 490], facingLeft: false,
      pose: 'idle', seatOffsetY: 7, durationRange: [10, 17], effect: 'pond_swim', icon: '🌊'
    },

    // --- GARAGEM LABS (bancada na parede direita + carro na vaga esquerda) ---
    {
      id: 'garagem_workbench', roomId: 'garagem_labs', kind: 'workbench', isChannelDesk: false,
      allowedStatuses: ['idle'], allowedAgents: ['enzo', 'yuri', 'teo'],
      approach: [776, 464], usePos: [776, 456], facingLeft: false,
      pose: 'idle', seatOffsetY: 0, durationRange: [8, 14], effect: 'wrench_work', icon: '🔧'
    },
    {
      id: 'garagem_car', roomId: 'garagem_labs', kind: 'car', isChannelDesk: false,
      allowedStatuses: ['idle'], allowedAgents: ['enzo', 'yuri', 'teo'],
      approach: [706, 434], usePos: [692, 444], facingLeft: false,
      pose: 'idle', seatOffsetY: 0, durationRange: [8, 14], effect: 'car_hood', icon: '🚗'
    },

    // --- COFRE (cofre no canto superior esquerdo + mesa com cadeira atrás no canto direito) ---
    {
      id: 'cofre_vault', roomId: 'cofre_financeiro', kind: 'vault', isChannelDesk: false,
      allowedStatuses: ['idle', 'awaiting-approval'], allowedAgents: ['vera'],
      approach: [884, 464], usePos: [876, 456], facingLeft: true,
      pose: 'idle', seatOffsetY: 0, durationRange: [7, 12], effect: 'vault_open', icon: '🔐'
    },
    {
      id: 'cofre_desk', roomId: 'cofre_financeiro', kind: 'desk', isChannelDesk: false,
      allowedStatuses: ['idle'], allowedAgents: ['vera'],
      approach: [914, 464], usePos: [947, 466], facingLeft: false,
      pose: 'work', seatOffsetY: 3, durationRange: [9, 15], effect: 'pc_screen', icon: null
    }
  ]);

  const POINTS_BY_ID = Object.freeze(
    Object.fromEntries(INTERACTION_POINTS.map((p) => [p.id, p]))
  );

  function canAgentUsePoint(point, agent) {
    if (!point || !agent) return false;
    // Honestidade absoluta: agente idle NUNCA usa mesa de produção de canal
    if (point.isChannelDesk && agent.status === 'idle') return false;
    if (Array.isArray(point.allowedStatuses) && !point.allowedStatuses.includes(agent.status)) {
      return false;
    }
    if (Array.isArray(point.allowedAgents) && !point.allowedAgents.includes(agent.id)) {
      return false;
    }
    return true;
  }

  /**
   * Gerenciador de reserva exclusiva de pontos de interação (1 morador por ponto).
   */
  class InteractionReservationManager {
    constructor(points = INTERACTION_POINTS) {
      this._points = Array.isArray(points) ? points : INTERACTION_POINTS;
      this._byId = new Map(this._points.map((p) => [p.id, p]));
      this._occupantByPoint = new Map(); // pointId -> { agentId, priority, active }
      this._pointByAgent = new Map();    // agentId -> pointId
    }

    getPoint(pointId) {
      return this._byId.get(pointId) || null;
    }

    getOccupant(pointId) {
      const rec = this._occupantByPoint.get(pointId);
      return rec ? rec.agentId : null;
    }

    getAgentPointId(agentId) {
      return this._pointByAgent.get(agentId) || null;
    }

    isOccupied(pointId, excludeAgentId = null) {
      const rec = this._occupantByPoint.get(pointId);
      if (!rec) return false;
      return excludeAgentId ? rec.agentId !== excludeAgentId : true;
    }

    /**
     * Reserva exclusiva de ponto.
     * Se priority=true (ex.: morador working reivindicando mesa do canal),
     * desaloja ocupante não-prioritário e devolve evictedAgentId.
     */
    reserve(pointId, agent, { priority = false } = {}) {
      const point = this._byId.get(pointId);
      if (!point || !canAgentUsePoint(point, agent)) {
        return { ok: false, reason: 'not_allowed', point: null, evictedAgentId: null };
      }

      const existing = this._occupantByPoint.get(pointId);
      let evictedAgentId = null;
      if (existing && existing.agentId !== agent.id) {
        if (priority && !existing.priority) {
          evictedAgentId = existing.agentId;
          this._pointByAgent.delete(existing.agentId);
          this._occupantByPoint.delete(pointId);
        } else {
          return { ok: false, reason: 'occupied', point: null, evictedAgentId: null };
        }
      }

      // Libera reserva anterior do mesmo agente se houver
      const prevPointId = this._pointByAgent.get(agent.id);
      if (prevPointId && prevPointId !== pointId) {
        this._occupantByPoint.delete(prevPointId);
      }

      this._occupantByPoint.set(pointId, {
        agentId: agent.id,
        priority: Boolean(priority),
        active: false
      });
      this._pointByAgent.set(agent.id, pointId);
      return { ok: true, reason: null, point, evictedAgentId };
    }

    setActive(pointId, agentId, active) {
      const rec = this._occupantByPoint.get(pointId);
      if (rec && rec.agentId === agentId) {
        rec.active = Boolean(active);
      }
    }

    release(pointId, agentId) {
      const rec = this._occupantByPoint.get(pointId);
      if (rec && (!agentId || rec.agentId === agentId)) {
        this._occupantByPoint.delete(pointId);
        if (this._pointByAgent.get(rec.agentId) === pointId) {
          this._pointByAgent.delete(rec.agentId);
        }
        return true;
      }
      return false;
    }

    releaseAllForAgent(agentId) {
      const pointId = this._pointByAgent.get(agentId);
      if (!pointId) return false;
      this._pointByAgent.delete(agentId);
      const rec = this._occupantByPoint.get(pointId);
      if (rec && rec.agentId === agentId) {
        this._occupantByPoint.delete(pointId);
      }
      return true;
    }

    findAvailableFor(agent, { roomId = null, kind = null, rng = Math.random, priority = false, excludePointId = null } = {}) {
      const candidates = this._points.filter((p) => {
        if (roomId && p.roomId !== roomId) return false;
        if (kind && p.kind !== kind) return false;
        if (!canAgentUsePoint(p, agent)) return false;
        if (!priority && this.isOccupied(p.id, agent.id)) return false;
        if (priority) {
          const rec = this._occupantByPoint.get(p.id);
          if (rec && rec.agentId !== agent.id && rec.priority) return false;
        }
        return true;
      });
      if (candidates.length === 0) return null;
      const filtered = excludePointId && candidates.length > 1
        ? candidates.filter((p) => p.id !== excludePointId)
        : candidates;
      return filtered[Math.floor(rng() * filtered.length) % filtered.length];
    }

    /**
     * Retorna apenas efeitos de props atualmente EM USO (não apenas reservados a caminho).
     */
    getActiveEffects() {
      const active = {};
      for (const [pointId, rec] of this._occupantByPoint.entries()) {
        if (!rec.active) continue;
        const point = this._byId.get(pointId);
        if (!point) continue;
        active[pointId] = {
          pointId,
          roomId: point.roomId,
          kind: point.kind,
          effect: point.effect,
          agentId: rec.agentId,
          usePos: point.usePos,
          icon: point.icon
        };
      }
      return active;
    }
  }

  return {
    INTERACTION_POINTS,
    POINTS_BY_ID,
    canAgentUsePoint,
    InteractionReservationManager
  };
}));
