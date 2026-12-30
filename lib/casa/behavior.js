(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./interactions.js'), require('./layout.js'));
  } else {
    root.CasaBehavior = factory(root.CasaInteractions, root.CasaLayout);
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function (Interactions, Layout) {
  'use strict';

  const HALLWAY_Y = 307;
  const HALLWAY_TOP = 272;
  const HALLWAY_BOTTOM = 342;
  const DEFAULT_WALK_SPEED = 60; // px/s
  const DEFAULT_SLOW_SPEED = 30; // px/s (queued pacing)
  const STRIDE_PX = 11;          // alterna walk1/walk2 a cada 11px percorridos (sem deslizar o pé)
  const ACCEL_PX_S2 = 190;       // aceleração suave ao sair
  const TURN_COOLDOWN_SEC = 0.22;// histerese de virada (sem piscar)

  function isInHallway(y) {
    return y >= HALLWAY_TOP - 2 && y <= HALLWAY_BOTTOM + 2;
  }

  // Geometria da planta virtual (1040 x 620) — espelha ROOM_RECTS de casa.html
  // Todos os spots são pontos de piso LIVRES de móveis e paredes (validados contra Layout.isPointBlocked)
  const ROOM_GEOMETRY = Object.freeze({
    recepcao:           { id: 'recepcao',           row: 'top',    x: 40,  y: 72,  w: 150, h: 200, door: [115, 272], insideDoor: [115, 246], spots: [[115, 232], [142, 236], [115, 250]] },
    hub:                { id: 'hub',                row: 'top',    x: 190, y: 72,  w: 165, h: 200, door: [272, 272], insideDoor: [272, 248], spots: [[272, 246], [244, 248], [298, 248]] },
    estudio_tiktok:     { id: 'estudio_tiktok',     row: 'top',    x: 355, y: 72,  w: 170, h: 200, door: [440, 272], insideDoor: [440, 248], spots: [[442, 196], [442, 236], [468, 244]] },
    biblioteca_youtube: { id: 'biblioteca_youtube', row: 'top',    x: 525, y: 72,  w: 170, h: 200, door: [610, 272], insideDoor: [610, 248], spots: [[610, 174], [610, 212], [610, 244]] },
    quarto_instagram:   { id: 'quarto_instagram',   row: 'top',    x: 695, y: 72,  w: 150, h: 200, door: [770, 272], insideDoor: [770, 248], spots: [[796, 174], [794, 218], [768, 246]] },
    escritorio_esteira: { id: 'escritorio_esteira', row: 'top',    x: 845, y: 72,  w: 155, h: 200, door: [922, 272], insideDoor: [922, 248], spots: [[922, 174], [922, 212], [922, 246]] },
    copa:               { id: 'copa',               row: 'bottom', x: 40,  y: 342, w: 190, h: 200, door: [135, 342], insideDoor: [135, 372], spots: [[126, 398], [126, 434], [142, 446]] },
    lounge:             { id: 'lounge',             row: 'bottom', x: 230, y: 342, w: 205, h: 200, door: [332, 342], insideDoor: [332, 372], spots: [[258, 464], [392, 464], [332, 376]] },
    lago_capivara:      { id: 'lago_capivara',      row: 'bottom', x: 435, y: 342, w: 190, h: 200, door: [530, 342], insideDoor: [530, 372], spots: [[530, 386], [500, 394], [558, 394]] },
    garagem_labs:       { id: 'garagem_labs',       row: 'bottom', x: 625, y: 342, w: 205, h: 200, door: [727, 342], insideDoor: [727, 372], spots: [[706, 412], [706, 434], [768, 466]] },
    cofre_financeiro:   { id: 'cofre_financeiro',   row: 'bottom', x: 830, y: 342, w: 170, h: 200, door: [915, 342], insideDoor: [915, 372], spots: [[934, 412], [892, 466], [915, 384]] }
  });

  const COMMON_AMBIENT_ROOMS = Object.freeze(['copa', 'lounge', 'recepcao', 'lago_capivara']);
  const SOCIAL_ICONS = Object.freeze(['···', '☕', '💬']);

  function hashSeed(str) {
    let h = 2166136261 >>> 0;
    const s = String(str || '');
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  function createSeededRng(seedNum) {
    let a = (seedNum >>> 0) || 1;
    return function next() {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function randRange(rng, min, max) {
    return min + rng() * (max - min);
  }

  function pickOne(rng, list) {
    if (!list || list.length === 0) return null;
    return list[Math.floor(rng() * list.length) % list.length];
  }

  function findRoomAtPoint(x, y) {
    for (const r of Object.values(ROOM_GEOMETRY)) {
      if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
        return r.id;
      }
    }
    return null;
  }

  /**
   * Calcula caminho livre de colisões via A* em grade 16px (desvia de paredes e AABBs de móveis).
   * Fallback seguro para waypoints de corredor se Layout não estiver carregado.
   */
  function buildRoomPath(fromRoomId, fromPos, toRoomId, toPos) {
    const target = { x: Math.round(toPos[0]), y: Math.round(toPos[1]) };
    if (Layout && typeof Layout.findPathAStar === 'function') {
      return Layout.findPathAStar(fromPos, target);
    }

    const originRoom = fromRoomId || findRoomAtPoint(fromPos.x, fromPos.y);
    const destGeo = ROOM_GEOMETRY[toRoomId];
    if (!destGeo) return [target];

    if (originRoom && originRoom === toRoomId) {
      return [target];
    }

    const pts = [];
    const origGeo = originRoom ? ROOM_GEOMETRY[originRoom] : null;
    if (origGeo) {
      pts.push({ x: origGeo.insideDoor[0], y: origGeo.insideDoor[1] });
      pts.push({ x: origGeo.door[0], y: HALLWAY_Y });
    } else {
      pts.push({ x: Math.round(fromPos.x), y: HALLWAY_Y });
    }

    pts.push({ x: destGeo.door[0], y: HALLWAY_Y });
    pts.push({ x: destGeo.insideDoor[0], y: destGeo.insideDoor[1] });
    pts.push(target);

    const clean = [];
    for (const p of pts) {
      const prev = clean[clean.length - 1];
      if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 1) {
        clean.push(p);
      }
    }
    return clean;
  }

  function getQueuedPoints(def) {
    const geo = ROOM_GEOMETRY[def.roomId];
    if (!geo) return [def.desk || [272, 200], def.desk || [272, 200]];
    const p1 = [
      Math.max(geo.x + 28, Math.min(geo.x + geo.w - 28, (def.desk ? def.desk[0] : geo.insideDoor[0]) - 18)),
      Math.min(geo.y + geo.h - 24, (def.desk ? def.desk[1] : geo.insideDoor[1]) + 28)
    ];
    const p2 = [
      Math.max(geo.x + 28, Math.min(geo.x + geo.w - 28, (def.desk ? def.desk[0] : geo.insideDoor[0]) + 18)),
      p1[1]
    ];
    return [p1, p2];
  }

  function getApprovalSpot(def) {
    const geo = ROOM_GEOMETRY[def.roomId];
    if (!geo) return def.desk || [272, 200];
    const dx = def.desk ? def.desk[0] : geo.insideDoor[0];
    const ay = geo.row === 'top' ? geo.y + geo.h - 46 : geo.y + 52;
    return [dx, ay];
  }

  function getAmbientRoomsForAgent(def) {
    if (def.id === 'capitu') return ['lago_capivara', 'copa', 'lounge'];
    if (def.id === 'vera') return ['cofre_financeiro', 'copa', 'lounge', 'recepcao'];
    if (def.id === 'enzo' || def.id === 'yuri' || def.id === 'teo') return ['garagem_labs', 'copa', 'lounge', 'recepcao'];
    if (def.id === 'muse') return ['hub', 'recepcao', 'copa', 'lounge'];
    if (def.id === 'helena' || def.id === 'caio' || def.id === 'greta') return ['biblioteca_youtube', 'copa', 'lounge', 'recepcao'];
    if (def.id === 'ivo' || def.id === 'livia') return ['escritorio_esteira', 'copa', 'lounge', 'recepcao'];
    return COMMON_AMBIENT_ROOMS;
  }

  function snapToWalkable(pt) {
    if (!Layout || typeof Layout.isPointBlocked !== 'function') return pt;
    const pad = Layout.CHAR_RADIUS || 10;
    if (!Layout.isPointBlocked(pt[0], pt[1], pad)) return pt;
    const gx = Math.max(0, Math.min(Layout.GRID_COLS - 1, Math.floor(pt[0] / Layout.GRID_CELL)));
    const gy = Math.max(0, Math.min(Layout.GRID_ROWS - 1, Math.floor(pt[1] / Layout.GRID_CELL)));
    const [nx, ny] = Layout.findNearestWalkableCell(gx, gy);
    return [nx * Layout.GRID_CELL + Layout.GRID_CELL / 2, ny * Layout.GRID_CELL + Layout.GRID_CELL / 2];
  }

  function pickSpotInRoom(roomId, rng, agentIdx) {
    const geo = ROOM_GEOMETRY[roomId];
    if (!geo || !geo.spots || geo.spots.length === 0) return [135, 444];
    const idx = (Math.floor(rng() * geo.spots.length) + agentIdx) % geo.spots.length;
    const base = geo.spots[idx];
    const jitterX = Math.round(randRange(rng, -6, 6));
    const jitterY = Math.round(randRange(rng, -6, 6));
    const raw = [
      Math.max(geo.x + 24, Math.min(geo.x + geo.w - 24, base[0] + jitterX)),
      Math.max(geo.y + 44, Math.min(geo.y + geo.h - 20, base[1] + jitterY))
    ];
    return snapToWalkable(raw);
  }

  /**
   * Motor puro de comportamento + interações com objetos da Casa dos Canais (Fatias Casa-3 e Casa-4).
   */
  class CasaBehaviorEngine {
    constructor({ dayKey = '2026-12-29', walkSpeed = DEFAULT_WALK_SPEED, slowSpeed = DEFAULT_SLOW_SPEED } = {}) {
      this.dayKey = String(dayKey || '2026-12-29');
      this.walkSpeed = Math.max(10, Number(walkSpeed) || DEFAULT_WALK_SPEED);
      this.slowSpeed = Math.max(8, Number(slowSpeed) || DEFAULT_SLOW_SPEED);
      this.elapsedSec = 0;
      this.initialized = false;
      this.frozen = false;
      this.officeOpen = true;
      this.actors = new Map();
      this.agentIndex = new Map();
      this.reservations = Interactions ? new Interactions.InteractionReservationManager() : null;
    }

    _clearInteraction(actor) {
      if (actor.interactionPointId) {
        actor.lastInteractionPointId = actor.interactionPointId;
      }
      if (this.reservations) {
        this.reservations.releaseAllForAgent(actor.id);
      }
      actor.interactionPointId = null;
      actor.interactionPhase = 'none';
      actor.interactionUntil = 0;
      actor.targetSeatOffsetY = 0;
      actor.activeEffect = null;
      actor.activeIcon = null;
    }

    _navigateTo(actor, targetRoomId, targetPos, speed) {
      const fromRoom = findRoomAtPoint(actor.x, actor.y) || actor.currentRoomId;
      actor.waypoints = buildRoomPath(fromRoom, { x: actor.x, y: actor.y }, targetRoomId, targetPos);
      actor.targetRoomId = targetRoomId;
      actor.speed = (speed || this.walkSpeed) * (actor.speedFactor || 1);
    }

    /**
     * Inicia sequência completa de interação:
     * reservar -> andar até approach -> alinhar até usePos -> usar (pose + efeito) -> levantar -> liberar.
     */
    _startInteraction(actor, point, { priority = false, speed = this.walkSpeed, immediate = false } = {}) {
      if (!this.reservations || !point) return false;
      const res = this.reservations.reserve(point.id, actor, { priority });
      if (!res.ok) return false;

      if (res.evictedAgentId) {
        const evicted = this.actors.get(res.evictedAgentId);
        if (evicted) {
          evicted.interactionPointId = null;
          evicted.interactionPhase = 'none';
          evicted.seatOffsetY = 0;
          evicted.activeEffect = null;
          evicted.activeIcon = null;
          evicted.nextActionAt = this.elapsedSec + 1.5;
        }
      }

      actor.interactionPointId = point.id;
      actor.socialBubble = null;

      if (immediate) {
        actor.x = point.usePos[0];
        actor.y = point.usePos[1];
        actor.currentRoomId = point.roomId;
        actor.targetRoomId = point.roomId;
        actor.waypoints = [];
        actor.interactionPhase = 'using';
        actor.pose = actor.status === 'awaiting-approval'
          ? 'raise'
          : (actor.status === 'queued' && point.kind === 'desk' ? 'idle' : point.pose);
        actor.facingLeft = Boolean(point.facingLeft);
        actor.seatOffsetY = point.seatOffsetY || 0;
        actor.targetSeatOffsetY = point.seatOffsetY || 0;
        actor.activeEffect = (actor.status === 'queued' && point.effect === 'pc_screen') ? null : point.effect;
        actor.activeIcon = point.icon || null;
        actor.interactionUntil = this.elapsedSec + randRange(actor.rng, point.durationRange[0], point.durationRange[1]);
        this.reservations.setActive(point.id, actor.id, true);
        return true;
      }

      actor.interactionPhase = 'approaching';
      actor.targetSeatOffsetY = 0;
      actor.activeEffect = null;
      actor.activeIcon = null;
      this._navigateTo(actor, point.roomId, point.approach, speed);
      return true;
    }

    _pickChannelDeskFor(actor) {
      if (!this.reservations) return null;
      return this.reservations.findAvailableFor(actor, {
        roomId: actor.roomId,
        kind: 'desk',
        rng: actor.rng,
        priority: true
      });
    }

    _pickNextIdleInteraction(actor, idx) {
      if (!this.reservations) return false;

      // Muse gerente prioriza sentar na mesa do Hub quando idle/aguardando
      if (actor.id === 'muse' && actor.lastInteractionPointId !== 'hub_desk') {
        const hubDesk = this.reservations.getPoint('hub_desk');
        if (hubDesk && this._startInteraction(actor, hubDesk, { speed: this.walkSpeed * 0.92 })) {
          return true;
        }
      }

      // Se acabou de pegar café, tenta sentar na mesa da copa com a xícara
      if (actor.carryingCup) {
        const tablePt = this.reservations.findAvailableFor(actor, {
          roomId: 'copa',
          kind: 'table',
          rng: actor.rng
        });
        if (tablePt && this._startInteraction(actor, tablePt, { speed: this.walkSpeed * 0.9 })) {
          return true;
        }
        actor.carryingCup = false;
      }

      const rooms = getAmbientRoomsForAgent(actor);
      const triedRoom = pickOne(actor.rng, rooms) || actor.restRoom || 'copa';
      const pt = this.reservations.findAvailableFor(actor, {
        roomId: triedRoom,
        rng: actor.rng,
        excludePointId: actor.lastInteractionPointId
      });
      if (pt && this._startInteraction(actor, pt, { speed: this.walkSpeed * 0.9 })) {
        return true;
      }

      // Fallback: tenta qualquer ponto permitido livre nas salas ambiente do morador (evitando repetir o último)
      for (const rId of rooms) {
        const alt = this.reservations.findAvailableFor(actor, {
          roomId: rId,
          rng: actor.rng,
          excludePointId: actor.lastInteractionPointId
        });
        if (alt && this._startInteraction(actor, alt, { speed: this.walkSpeed * 0.9 })) {
          return true;
        }
      }

      // Todos ocupados: espera em ponto livre próximo sem sobrepor
      const spot = pickSpotInRoom(triedRoom, actor.rng, idx);
      this._navigateTo(actor, triedRoom, spot, this.walkSpeed * 0.85);
      actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 6, 11);
      return false;
    }

    _initialPositionFor(def, rng, idx) {
      if (def.status === 'working') {
        return { roomId: def.roomId, pos: snapToWalkable(def.desk || ROOM_GEOMETRY[def.roomId].insideDoor) };
      }
      if (def.status === 'awaiting-approval') {
        return { roomId: def.roomId, pos: snapToWalkable(getApprovalSpot(def)) };
      }
      if (def.status === 'queued') {
        const pts = getQueuedPoints(def);
        return { roomId: def.roomId, pos: snapToWalkable(pts[0]) };
      }
      if (def.status === 'done' || def.status === 'blocked') {
        return { roomId: def.roomId, pos: snapToWalkable(def.desk || ROOM_GEOMETRY[def.roomId].insideDoor) };
      }
      const startRoom = def.restRoom || 'copa';
      const pos = snapToWalkable(def.rest || pickSpotInRoom(startRoom, rng, idx));
      return { roomId: startRoom, pos };
    }

    syncFromDerived(derivedAgents, { degraded = false, officeOpen = true } = {}) {
      this.frozen = Boolean(degraded);
      this.officeOpen = Boolean(officeOpen);
      const list = Array.isArray(derivedAgents) ? derivedAgents : [];

      for (let i = 0; i < list.length; i += 1) {
        const def = list[i];
        if (!this.agentIndex.has(def.id)) this.agentIndex.set(def.id, i);
        const idx = this.agentIndex.get(def.id);
        let actor = this.actors.get(def.id);

        if (!actor) {
          const rng = createSeededRng(hashSeed(`${this.dayKey}:${def.id}`));
          const speedRng = createSeededRng(hashSeed(`speed:${def.id}`));
          const speedFactor = 0.85 + speedRng() * 0.30; // 0.85..1.15 velocidade individual natural
          const init = this._initialPositionFor(def, rng, idx);
          actor = {
            id: def.id,
            name: def.name,
            role: def.role,
            outfit: def.outfit,
            skin: def.skin,
            hair: def.hair,
            roomId: def.roomId,
            restRoom: def.restRoom,
            desk: def.desk,
            rest: def.rest,
            channel: def.channel || null,
            status: def.status,
            taskLabel: def.taskLabel || '',
            raisedHand: Boolean(def.raisedHand),
            x: init.pos[0],
            y: init.pos[1],
            currentRoomId: init.roomId,
            targetRoomId: init.roomId,
            waypoints: [],
            speed: this.walkSpeed * speedFactor,
            speedFactor,
            currentSpeed: 0,
            facingLeft: false,
            turnCooldown: 0,
            pose: def.status === 'working' ? 'work' : (def.status === 'awaiting-approval' ? 'raise' : 'idle'),
            substate: def.status === 'done' ? 'celebrating' : 'primary',
            walkFrame: 0,
            strideDist: 0,
            jumpOffset: 0,
            bobOffset: 0,
            seatOffsetY: 0,
            targetSeatOffsetY: 0,
            avoidOffsetY: 0,
            hallwayStallSec: 0,
            doorWaitSec: 0,
            socialBubble: null,
            carryingCup: false,
            interactionPointId: null,
            lastInteractionPointId: null,
            interactionPhase: 'none',
            interactionUntil: 0,
            activeEffect: null,
            activeIcon: null,
            visible: def.status !== 'off-duty',
            rng,
            nextActionAt: this.elapsedSec + randRange(rng, 2.5, 7.5),
            celebrateUntil: def.status === 'done' ? this.elapsedSec + 10 : 0,
            queuedToggle: 0
          };
          this.actors.set(def.id, actor);

          // Carga inicial: working/queued sentam imediatamente na estação do canal;
          // Muse gerente senta na mesa do Hub quando idle/aguardando; atendente idle na recepção senta atrás do balcão
          if (actor.visible && (actor.status === 'working' || actor.status === 'queued')) {
            const deskPt = this._pickChannelDeskFor(actor);
            if (deskPt) this._startInteraction(actor, deskPt, { priority: actor.status === 'working', immediate: true });
          } else if (actor.visible && actor.id === 'muse' && (actor.status === 'idle' || actor.status === 'awaiting-approval')) {
            const hubDesk = this.reservations && this.reservations.getPoint('hub_desk');
            if (hubDesk) this._startInteraction(actor, hubDesk, { priority: false, immediate: true });
          } else if (actor.visible && actor.status === 'idle' && actor.currentRoomId === 'recepcao') {
            const recDesk = this.reservations && this.reservations.getPoint('recepcao_desk');
            if (recDesk && !this.reservations.isOccupied('recepcao_desk', actor.id)) {
              this._startInteraction(actor, recDesk, { priority: false, immediate: true });
            }
          }
          continue;
        }

        const prevStatus = actor.status;
        actor.taskLabel = def.taskLabel || '';
        actor.raisedHand = Boolean(def.raisedHand);
        actor.status = def.status;

        if (this.frozen) continue;

        if (def.status === 'off-duty') {
          if (prevStatus !== 'off-duty' && actor.visible) {
            this._clearInteraction(actor);
            actor.substate = 'exiting';
            this._navigateTo(actor, 'recepcao', [115, 252], this.walkSpeed * 1.15);
          }
          continue;
        }

        if (!actor.visible) {
          actor.visible = true;
          actor.x = 115;
          actor.y = 252;
          actor.currentRoomId = 'recepcao';
        }

        if (prevStatus !== def.status || actor.substate === 'exiting') {
          // Se estava sentado/encaixado num objeto, levanta para o ponto de aproximação livre antes de sair
          if (actor.interactionPointId && this.reservations && actor.interactionPhase === 'using') {
            const prevPt = this.reservations.getPoint(actor.interactionPointId);
            if (prevPt && prevPt.approach) {
              actor.x = prevPt.approach[0];
              actor.y = prevPt.approach[1];
            }
          }
          // Sempre libera reserva anterior na transição de status
          this._clearInteraction(actor);
          actor.socialBubble = null;
          actor.carryingCup = false;
          actor.substate = def.status === 'done' ? 'celebrating' : 'primary';

          if (def.status === 'working') {
            const deskPt = this._pickChannelDeskFor(actor);
            if (deskPt) {
              this._startInteraction(actor, deskPt, { priority: true, speed: this.walkSpeed });
            } else {
              this._navigateTo(actor, def.roomId, def.desk || ROOM_GEOMETRY[def.roomId].insideDoor, this.walkSpeed);
              actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 18, 30);
            }
          } else if (def.status === 'queued') {
            const deskPt = this._pickChannelDeskFor(actor);
            if (deskPt) {
              this._startInteraction(actor, deskPt, { priority: false, speed: this.walkSpeed });
            } else {
              const pts = getQueuedPoints(def);
              actor.queuedToggle = 0;
              this._navigateTo(actor, def.roomId, pts[0], this.walkSpeed);
              actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 5, 9);
            }
          } else if (def.status === 'awaiting-approval') {
            if (actor.id === 'muse') {
              const hubDesk = this.reservations && this.reservations.getPoint('hub_desk');
              if (hubDesk && this._startInteraction(actor, hubDesk, { priority: false, speed: this.walkSpeed })) {
                actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 8, 14);
              } else {
                this._navigateTo(actor, def.roomId, getApprovalSpot(def), this.walkSpeed);
                actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 7, 13);
              }
            } else {
              this._navigateTo(actor, def.roomId, getApprovalSpot(def), this.walkSpeed);
              actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 7, 13);
            }
          } else if (def.status === 'done') {
            actor.celebrateUntil = this.elapsedSec + 10;
            this._navigateTo(actor, def.roomId, def.desk || ROOM_GEOMETRY[def.roomId].insideDoor, this.walkSpeed);
          } else if (def.status === 'blocked') {
            actor.waypoints = [];
            actor.pose = 'idle';
          } else {
            // idle
            this._pickNextIdleInteraction(actor, idx);
          }
        }
      }

      this.initialized = true;
    }

    _pickAwaitingRoomForMuse() {
      const candidates = [];
      for (const a of this.actors.values()) {
        if (a.id !== 'muse' && a.status === 'awaiting-approval' && a.visible) {
          candidates.push(a);
        }
      }
      if (candidates.length === 0) return null;
      const muse = this.actors.get('muse');
      return pickOne(muse.rng, candidates);
    }

    step(dtSec) {
      const dt = Math.max(0, Math.min(0.1, Number(dtSec) || 0));
      this.elapsedSec += dt;

      // Controle de tráfego nas portas (1 morador por vez no vão; evita congestionamento/sobreposição na porta)
      const doorOwners = new Map();
      const doors = (Layout && Array.isArray(Layout.DOOR_OPENINGS)) ? Layout.DOOR_OPENINGS : [];
      const inDoorZone = (px, py, d) => Math.abs(px - d.cx) <= 22 && Math.abs(py - d.y) <= 18;
      for (const d of doors) {
        let bestActor = null;
        let bestDist = Infinity;
        for (const a of this.actors.values()) {
          if (!a.visible || a.status === 'off-duty') continue;
          if (inDoorZone(a.x, a.y, d)) {
            const distY = Math.abs(a.y - d.y);
            if (distY < bestDist || (distY === bestDist && (!bestActor || a.id < bestActor.id))) {
              bestDist = distY;
              bestActor = a;
            }
          }
        }
        if (bestActor) doorOwners.set(d.roomId, bestActor.id);
      }

      for (const actor of this.actors.values()) {
        if (!actor.visible) continue;

        // Interpolação suave de sentar / levantar (sem teleporte vertical)
        const seatDiff = (actor.targetSeatOffsetY || 0) - (actor.seatOffsetY || 0);
        if (Math.abs(seatDiff) > 0.05) {
          const seatStep = Math.sign(seatDiff) * Math.min(Math.abs(seatDiff), 18 * dt);
          actor.seatOffsetY = (actor.seatOffsetY || 0) + seatStep;
        } else {
          actor.seatOffsetY = actor.targetSeatOffsetY || 0;
        }

        if (actor.turnCooldown > 0) {
          actor.turnCooldown = Math.max(0, actor.turnCooldown - dt);
        }

        // Guarda rígida de corredor: NINGUÉM fica parado no corredor central (> 0s parado ou > 4s preso sai imediatamente)
        if (actor.status !== 'off-duty' && isInHallway(actor.y)) {
          if (actor.waypoints.length === 0) {
            actor.hallwayStallSec = (actor.hallwayStallSec || 0) + dt;
            const safeRoom = (actor.status === 'working' || actor.status === 'queued' || actor.status === 'awaiting-approval')
              ? actor.roomId
              : (actor.restRoom || 'copa');
            const safeGeo = ROOM_GEOMETRY[safeRoom] || ROOM_GEOMETRY.copa;
            this._navigateTo(actor, safeRoom, safeGeo.insideDoor, this.walkSpeed);
          } else {
            actor.hallwayStallSec = 0;
          }
        } else {
          actor.hallwayStallSec = 0;
        }

        // 1. Movimento por waypoints com aceleração/desaceleração suave e passo sincronizado
        if (actor.waypoints.length > 0 && !(this.frozen && actor.status !== 'off-duty' && !isInHallway(actor.y))) {
          const wp = actor.waypoints[0];
          const dx = wp.x - actor.x;
          const dy = wp.y - actor.y;
          const dist = Math.hypot(dx, dy);

          // Desaceleração suave ao se aproximar do último waypoint
          const isFinalWp = actor.waypoints.length === 1;
          const desiredSpeed = isFinalWp && dist < 26
            ? Math.max(18, actor.speed * (dist / 26))
            : actor.speed;

          if (actor.currentSpeed < desiredSpeed) {
            actor.currentSpeed = Math.min(desiredSpeed, actor.currentSpeed + ACCEL_PX_S2 * dt);
          } else {
            actor.currentSpeed = Math.max(desiredSpeed, actor.currentSpeed - ACCEL_PX_S2 * 1.4 * dt);
          }

          const stepDist = actor.currentSpeed * dt;

          // Histerese de direção para nunca piscar
          if (Math.abs(dx) > 4 && actor.turnCooldown <= 0) {
            const wantLeft = dx < 0;
            if (wantLeft !== actor.facingLeft) {
              actor.facingLeft = wantLeft;
              actor.turnCooldown = TURN_COOLDOWN_SEC;
            }
          }

          let moved = 0;
          let nextX = actor.x;
          let nextY = actor.y;
          let reachedWp = false;
          if (dist <= stepDist || dist < 1) {
            moved = dist;
            nextX = wp.x;
            nextY = wp.y;
            reachedWp = true;
          } else {
            moved = stepDist;
            nextX = actor.x + (dx / dist) * stepDist;
            nextY = actor.y + (dy / dist) * stepDist;
          }

          // Controle de fila na porta: se outro morador já ocupa o vão, aguarda fora do vão (sem empilhar)
          const isTucking = actor.interactionPhase === 'aligning' || actor.interactionPhase === 'leaving';
          let blockedByDoorQueue = false;
          if (doors.length > 0 && !isTucking) {
            for (const d of doors) {
              const enteringDoor = !inDoorZone(actor.x, actor.y, d) && inDoorZone(nextX, nextY, d);
              if (enteringDoor) {
                const ownerId = doorOwners.get(d.roomId);
                if (ownerId && ownerId !== actor.id) {
                  blockedByDoorQueue = true;
                  break;
                }
                doorOwners.set(d.roomId, actor.id);
              }
            }
          }
          if (blockedByDoorQueue) {
            actor.doorWaitSec = (actor.doorWaitSec || 0) + dt;
            if (actor.doorWaitSec < 3.0) {
              actor.currentSpeed = 0;
              actor.pose = 'idle';
              actor.bobOffset = 0;
              continue;
            }
          } else {
            actor.doorWaitSec = 0;
          }

          // Colisão contínua em cada frame: paredes NUNCA podem ser atravessadas (nem no encaixe)
          const hitsWall = Layout && Array.isArray(Layout.WALL_COLLIDERS) && Layout.WALL_COLLIDERS.some(
            (w) => nextX >= w.x - 4 && nextX <= w.x + w.w + 4 && nextY >= w.y - 4 && nextY <= w.y + w.h + 4
          );
          const stepBlocked = hitsWall || (!isTucking && Layout && typeof Layout.isPointBlocked === 'function' && (
            Layout.isPointBlocked(nextX, nextY, 6) ||
            (typeof Layout.segmentHitsCollider === 'function' && Layout.segmentHitsCollider({ x: actor.x, y: actor.y }, { x: nextX, y: nextY }, 2))
          ));
          if (stepBlocked) {
            if (!Layout.isPointBlocked(nextX, actor.y, 6) && !Layout.segmentHitsCollider({ x: actor.x, y: actor.y }, { x: nextX, y: actor.y }, 2)) {
              nextY = actor.y;
            } else if (!Layout.isPointBlocked(actor.x, nextY, 6) && !Layout.segmentHitsCollider({ x: actor.x, y: actor.y }, { x: actor.x, y: nextY }, 2)) {
              nextX = actor.x;
            } else {
              const safe = snapToWalkable([actor.x, actor.y]);
              nextX = safe[0];
              nextY = safe[1];
              actor.waypoints = [];
              reachedWp = false;
            }
          }

          actor.x = nextX;
          actor.y = nextY;
          if (reachedWp) {
            actor.waypoints.shift();
            if (actor.waypoints.length === 0) {
              actor.currentSpeed = 0;
            }
          }

          const roomNow = findRoomAtPoint(actor.x, actor.y);
          if (roomNow) actor.currentRoomId = roomNow;

          // Walk-cycle sincronizado com distância real percorrida (sem deslizar o pé)
          actor.strideDist += moved;
          if (actor.strideDist >= STRIDE_PX) {
            actor.strideDist %= STRIDE_PX;
            actor.walkFrame = actor.walkFrame === 0 ? 1 : 0;
          }
          actor.pose = actor.walkFrame === 0 ? 'walk1' : 'walk2';
          actor.bobOffset = -Math.abs(Math.sin((actor.strideDist / STRIDE_PX) * Math.PI)) * 1.6;
          actor.jumpOffset = 0;

          if (actor.waypoints.length === 0 && actor.substate === 'exiting') {
            actor.visible = false;
            actor.pose = 'idle';
          }
          continue;
        }

        actor.currentSpeed = 0;

        // 2. Máquina de fases da interação ativa com objeto
        if (actor.interactionPointId && this.reservations) {
          const point = this.reservations.getPoint(actor.interactionPointId);
          if (!point) {
            this._clearInteraction(actor);
          } else if (actor.interactionPhase === 'approaching') {
            // Só alinha se realmente chegou perto do ponto de aproximação (nunca atravessa parede!)
            if (Math.hypot(actor.x - point.approach[0], actor.y - point.approach[1]) > 28) {
              this._clearInteraction(actor);
              actor.nextActionAt = this.elapsedSec + 1.5;
              continue;
            }
            actor.interactionPhase = 'aligning';
            actor.waypoints = [{ x: point.usePos[0], y: point.usePos[1] }];
            actor.speed = this.walkSpeed * 0.72 * (actor.speedFactor || 1);
            continue;
          } else if (actor.interactionPhase === 'aligning') {
            actor.interactionPhase = 'using';
            actor.pose = actor.status === 'awaiting-approval'
              ? 'raise'
              : (actor.status === 'queued' && point.kind === 'desk' ? 'idle' : point.pose);
            actor.facingLeft = Boolean(point.facingLeft);
            actor.targetSeatOffsetY = point.seatOffsetY || 0;
            actor.activeEffect = (actor.status === 'queued' && point.effect === 'pc_screen') ? null : point.effect;
            actor.activeIcon = point.icon || null;
            actor.interactionUntil = this.elapsedSec + randRange(actor.rng, point.durationRange[0], point.durationRange[1]);
            this.reservations.setActive(point.id, actor.id, true);
            if (point.effect === 'coffee_brew') {
              actor.carryingCup = true;
            }
            continue;
          } else if (actor.interactionPhase === 'using') {
            actor.pose = actor.status === 'awaiting-approval'
              ? 'raise'
              : (actor.status === 'queued' && point.kind === 'desk' ? 'idle' : point.pose);
            actor.facingLeft = Boolean(point.facingLeft);
            actor.targetSeatOffsetY = point.seatOffsetY || 0;
            actor.activeEffect = (actor.status === 'queued' && point.effect === 'pc_screen') ? null : point.effect;
            actor.activeIcon = point.icon || null;
            actor.bobOffset = actor.pose === 'work'
              ? Math.sin(this.elapsedSec * 8 + actor.id.length) * 0.75
              : Math.sin(this.elapsedSec * 2.2 + actor.id.length) * 0.4;

            if (!this.frozen && this.elapsedSec >= actor.interactionUntil) {
              actor.interactionPhase = 'leaving';
              actor.targetSeatOffsetY = 0;
              actor.activeEffect = null;
              actor.activeIcon = null;
              this.reservations.setActive(point.id, actor.id, false);
              if (point.effect === 'table_cup') {
                actor.carryingCup = false;
              }
              actor.waypoints = [{ x: point.approach[0], y: point.approach[1] }];
              actor.speed = this.walkSpeed * 0.72 * (actor.speedFactor || 1);
            }
            continue;
          } else if (actor.interactionPhase === 'leaving') {
            const finishedEffect = point.effect;
            this._clearInteraction(actor);
            const idx = this.agentIndex.get(actor.id) || 0;

            if (actor.status === 'working') {
              if (finishedEffect === 'pc_screen') {
                // Pausa curta honesta na máquina de café da copa sem sair do status working
                actor.substate = 'coffee_break';
                const coffeePt = this.reservations.findAvailableFor(actor, {
                  roomId: 'copa',
                  kind: 'coffee',
                  rng: actor.rng
                });
                if (coffeePt && this._startInteraction(actor, coffeePt, { speed: this.walkSpeed })) {
                  continue;
                }
                const spot = pickSpotInRoom('copa', actor.rng, idx);
                this._navigateTo(actor, 'copa', spot, this.walkSpeed);
                actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 5, 8);
              } else {
                // Volta para a mesa do canal com prioridade absoluta
                actor.substate = 'primary';
                const deskPt = this._pickChannelDeskFor(actor);
                if (deskPt) {
                  this._startInteraction(actor, deskPt, { priority: true, speed: this.walkSpeed });
                } else {
                  this._navigateTo(actor, actor.roomId, actor.desk || ROOM_GEOMETRY[actor.roomId].insideDoor, this.walkSpeed);
                }
              }
              continue;
            }

            if (actor.status === 'idle' || actor.status === 'queued' || actor.status === 'awaiting-approval') {
              actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 1.5, 4);
              continue;
            }
          }
        }

        // 3. Comportamento estacionado sem interação ativa
        actor.jumpOffset = 0;
        actor.seatOffsetY = 0;

        if (actor.status === 'blocked') {
          actor.pose = 'idle';
          actor.bobOffset = 0;
          actor.socialBubble = null;
          continue;
        }

        if (actor.status === 'working') {
          if (actor.substate === 'coffee_break') {
            actor.pose = 'idle';
            actor.bobOffset = Math.sin(this.elapsedSec * 2.5 + actor.id.length) * 0.5;
            actor.socialBubble = '☕';
            if (!this.frozen && this.elapsedSec >= actor.nextActionAt) {
              actor.substate = 'primary';
              actor.socialBubble = null;
              const deskPt = this._pickChannelDeskFor(actor);
              if (deskPt) {
                this._startInteraction(actor, deskPt, { priority: true, speed: this.walkSpeed });
              } else {
                this._navigateTo(actor, actor.roomId, actor.desk || ROOM_GEOMETRY[actor.roomId].insideDoor, this.walkSpeed);
              }
            }
          } else {
            actor.pose = 'work';
            actor.facingLeft = false;
            actor.socialBubble = null;
            actor.bobOffset = Math.sin(this.elapsedSec * 9 + actor.id.length) * 1.0;
            if (!this.frozen) {
              const deskPt = this._pickChannelDeskFor(actor);
              if (deskPt) {
                this._startInteraction(actor, deskPt, { priority: true, speed: this.walkSpeed });
              }
            }
          }
          continue;
        }

        if (actor.status === 'queued') {
          actor.pose = 'idle';
          actor.bobOffset = Math.sin(this.elapsedSec * 2.2 + actor.id.length) * 0.5;
          actor.socialBubble = (Math.floor(this.elapsedSec / 6) + actor.id.length) % 2 === 0 ? '⏳' : null;
          if (!this.frozen && this.elapsedSec >= actor.nextActionAt) {
            const pts = getQueuedPoints(actor);
            actor.queuedToggle = actor.queuedToggle === 0 ? 1 : 0;
            this._navigateTo(actor, actor.roomId, pts[actor.queuedToggle], this.slowSpeed);
            actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 6, 11);
          }
          continue;
        }

        if (actor.status === 'awaiting-approval') {
          actor.pose = 'raise';
          actor.facingLeft = false;
          actor.bobOffset = Math.sin(this.elapsedSec * 4.5 + actor.id.length) * 0.8;
          if (actor.id === 'muse' && !this.frozen && this.elapsedSec >= actor.nextActionAt) {
            if (actor.substate === 'visiting_approval') {
              actor.substate = 'primary';
              this._navigateTo(actor, 'hub', getApprovalSpot(actor), this.walkSpeed);
              actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 10, 16);
            } else {
              const targetAg = this._pickAwaitingRoomForMuse();
              if (targetAg && ROOM_GEOMETRY[targetAg.roomId]) {
                actor.substate = 'visiting_approval';
                const geo = ROOM_GEOMETRY[targetAg.roomId];
                const visitPos = [geo.insideDoor[0] + (targetAg.x > geo.insideDoor[0] ? -18 : 18), geo.insideDoor[1] - 10];
                this._navigateTo(actor, targetAg.roomId, visitPos, this.walkSpeed);
                actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 6, 9);
              } else {
                actor.nextActionAt = this.elapsedSec + 10;
              }
            }
          }
          continue;
        }

        if (actor.status === 'done') {
          actor.pose = 'idle';
          if (this.elapsedSec < actor.celebrateUntil) {
            actor.jumpOffset = -Math.abs(Math.sin(this.elapsedSec * 7.5)) * 6.5;
            actor.bobOffset = 0;
          } else {
            actor.substate = 'post_done_idle';
            actor.bobOffset = Math.sin(this.elapsedSec * 2 + actor.id.length) * 0.5;
          }
          continue;
        }

        // idle: escolhe próxima interação ambiente honesta (sofá, café, geladeira, estante, cofre, lago, etc.)
        actor.pose = 'idle';
        actor.bobOffset = Math.sin(this.elapsedSec * 2 + actor.id.length) * 0.5;
        if (!this.frozen && this.elapsedSec >= actor.nextActionAt) {
          const idx = this.agentIndex.get(actor.id) || 0;
          this._pickNextIdleInteraction(actor, idx);
        }
      }

      // 4. Desvio lateral suave entre moradores que cruzam no corredor/salas (sem empurrão nem sobreposição prolongada)
      const movingActors = [];
      for (const a of this.actors.values()) {
        if (a.visible && a.waypoints.length > 0) {
          movingActors.push(a);
        } else {
          a.avoidOffsetY = (a.avoidOffsetY || 0) * Math.max(0, 1 - 6 * dt);
        }
      }
      for (let i = 0; i < movingActors.length; i += 1) {
        const a = movingActors[i];
        let targetAvoid = 0;
        for (let j = 0; j < movingActors.length; j += 1) {
          if (i === j) continue;
          const b = movingActors[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const d = Math.hypot(dx, dy);
          if (d < 28 && d > 0.1) {
            const sign = (a.id < b.id) ? -1 : 1;
            targetAvoid += sign * ((28 - d) / 28) * 9;
          }
        }
        targetAvoid = Math.max(-9, Math.min(9, targetAvoid));
        const nextAvoid = (a.avoidOffsetY || 0) + (targetAvoid - (a.avoidOffsetY || 0)) * Math.min(1, 7 * dt);
        // Nunca empurrar morador para dentro de parede ou móvel durante o desvio lateral
        if (Layout && typeof Layout.isPointBlocked === 'function' && Layout.isPointBlocked(a.x, a.y + nextAvoid, 6)) {
          a.avoidOffsetY = (a.avoidOffsetY || 0) * Math.max(0, 1 - 10 * dt);
        } else {
          a.avoidOffsetY = nextAvoid;
        }
      }

      // 5. Interação social leve em dupla SOMENTE em sala comum (nunca no corredor)
      const commonSet = new Set(COMMON_AMBIENT_ROOMS);
      const idleStationary = [];
      for (const a of this.actors.values()) {
        if (a.visible && a.status === 'idle' && a.waypoints.length === 0 && a.interactionPhase !== 'using' && !isInHallway(a.y) && commonSet.has(a.currentRoomId)) {
          a.socialBubble = null;
          idleStationary.push(a);
        }
      }
      const paired = new Set();
      for (let i = 0; i < idleStationary.length; i += 1) {
        const a = idleStationary[i];
        if (paired.has(a.id)) continue;
        for (let j = i + 1; j < idleStationary.length; j += 1) {
          const b = idleStationary[j];
          if (paired.has(b.id) || a.currentRoomId !== b.currentRoomId) continue;
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          if (d <= 66) {
            paired.add(a.id);
            paired.add(b.id);
            a.facingLeft = b.x < a.x;
            b.facingLeft = a.x < b.x;
            // Cadência calibrada: visível ~3s, pausa ~6s (sem spam)
            const cycle = Math.floor(this.elapsedSec / 3.5) + i;
            if (cycle % 3 === 0) {
              const icon = SOCIAL_ICONS[cycle % SOCIAL_ICONS.length];
              if (cycle % 2 === 0) a.socialBubble = icon;
              else b.socialBubble = icon;
            }
            break;
          }
        }
      }
    }

    getActor(agentId) {
      return this.actors.get(agentId) || null;
    }

    getActivePropEffects() {
      return this.reservations ? this.reservations.getActiveEffects() : {};
    }

    getRenderList() {
      const list = [];
      for (const a of this.actors.values()) {
        if (a.visible) list.push(a);
      }
      list.sort((a, b) => (a.y - b.y) || a.id.localeCompare(b.id));
      return list;
    }
  }

  return {
    HALLWAY_Y,
    HALLWAY_TOP,
    HALLWAY_BOTTOM,
    isInHallway,
    ROOM_GEOMETRY,
    COMMON_AMBIENT_ROOMS,
    hashSeed,
    createSeededRng,
    findRoomAtPoint,
    buildRoomPath,
    CasaBehaviorEngine
  };
}));
