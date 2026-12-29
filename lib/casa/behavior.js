(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CasaBehavior = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const HALLWAY_Y = 307;
  const DEFAULT_WALK_SPEED = 64; // px/s
  const DEFAULT_SLOW_SPEED = 32; // px/s (queued pacing)

  // Geometria da planta virtual (1040 x 620) — espelha ROOM_RECTS de casa.html
  const ROOM_GEOMETRY = Object.freeze({
    recepcao:           { id: 'recepcao',           row: 'top',    x: 40,  y: 72,  w: 150, h: 200, door: [115, 272], insideDoor: [115, 250], spots: [[75, 200], [148, 200], [115, 165]] },
    hub:                { id: 'hub',                row: 'top',    x: 190, y: 72,  w: 165, h: 200, door: [272, 272], insideDoor: [272, 250], spots: [[272, 168], [236, 215], [308, 215]] },
    estudio_tiktok:     { id: 'estudio_tiktok',     row: 'top',    x: 355, y: 72,  w: 170, h: 200, door: [440, 272], insideDoor: [440, 250], spots: [[405, 176], [478, 176], [402, 224], [476, 224]] },
    biblioteca_youtube: { id: 'biblioteca_youtube', row: 'top',    x: 525, y: 72,  w: 170, h: 200, door: [610, 272], insideDoor: [610, 250], spots: [[565, 182], [615, 182], [662, 182], [585, 228], [640, 228]] },
    quarto_instagram:   { id: 'quarto_instagram',   row: 'top',    x: 695, y: 72,  w: 150, h: 200, door: [770, 272], insideDoor: [770, 250], spots: [[770, 176], [738, 224], [802, 224]] },
    escritorio_esteira: { id: 'escritorio_esteira', row: 'top',    x: 845, y: 72,  w: 155, h: 200, door: [922, 272], insideDoor: [922, 250], spots: [[890, 176], [956, 176], [922, 224]] },
    copa:               { id: 'copa',               row: 'bottom', x: 40,  y: 342, w: 190, h: 200, door: [135, 342], insideDoor: [135, 366], spots: [[92, 438], [142, 438], [186, 438], [106, 492], [168, 492]] },
    lounge:             { id: 'lounge',             row: 'bottom', x: 230, y: 342, w: 205, h: 200, door: [332, 342], insideDoor: [332, 366], spots: [[282, 428], [332, 428], [382, 428], [306, 488], [362, 488]] },
    lago_capivara:      { id: 'lago_capivara',      row: 'bottom', x: 435, y: 342, w: 190, h: 200, door: [530, 342], insideDoor: [530, 366], spots: [[528, 428], [486, 404], [572, 404], [528, 502]] },
    garagem_labs:       { id: 'garagem_labs',       row: 'bottom', x: 625, y: 342, w: 205, h: 200, door: [727, 342], insideDoor: [727, 366], spots: [[672, 415], [730, 415], [785, 415], [768, 482]] },
    cofre_financeiro:   { id: 'cofre_financeiro',   row: 'bottom', x: 830, y: 342, w: 170, h: 200, door: [915, 342], insideDoor: [915, 366], spots: [[915, 435], [884, 486], [948, 486]] }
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
   * Calcula caminho por waypoints (porta -> corredor central -> porta -> destino)
   * garantindo que nenhum segmento atravesse paredes entre cômodos.
   */
  function buildRoomPath(fromRoomId, fromPos, toRoomId, toPos) {
    const target = { x: Math.round(toPos[0]), y: Math.round(toPos[1]) };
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
      // Já está no corredor: alinha ao eixo Y do corredor antes de andar na horizontal
      pts.push({ x: Math.round(fromPos.x), y: HALLWAY_Y });
    }

    pts.push({ x: destGeo.door[0], y: HALLWAY_Y });
    pts.push({ x: destGeo.insideDoor[0], y: destGeo.insideDoor[1] });
    pts.push(target);

    // Remove waypoints duplicados consecutivos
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
    const p1 = [Math.max(geo.x + 28, Math.min(geo.x + geo.w - 28, (def.desk ? def.desk[0] : geo.insideDoor[0]) - 18)), Math.min(geo.y + geo.h - 24, (def.desk ? def.desk[1] : geo.insideDoor[1]) + 28)];
    const p2 = [Math.max(geo.x + 28, Math.min(geo.x + geo.w - 28, (def.desk ? def.desk[0] : geo.insideDoor[0]) + 18)), p1[1]];
    return [p1, p2];
  }

  function getApprovalSpot(def) {
    const geo = ROOM_GEOMETRY[def.roomId];
    if (!geo) return def.desk || [272, 200];
    // Fica no cômodo voltado para a porta, sem cobrir a placa superior nem bloquear o corredor
    const dx = def.desk ? def.desk[0] : geo.insideDoor[0];
    const ay = geo.row === 'top' ? geo.y + geo.h - 46 : geo.y + 52;
    return [dx, ay];
  }

  function getAmbientRoomsForAgent(def) {
    if (def.id === 'capitu') return ['lago_capivara', 'copa', 'lounge'];
    if (def.id === 'vera') return ['cofre_financeiro', 'copa', 'lounge', 'recepcao'];
    if (def.id === 'muse') return ['hub', 'recepcao', 'copa', 'lounge'];
    return COMMON_AMBIENT_ROOMS;
  }

  function pickSpotInRoom(roomId, rng, agentIdx) {
    const geo = ROOM_GEOMETRY[roomId];
    if (!geo || !geo.spots || geo.spots.length === 0) return [135, 440];
    const idx = (Math.floor(rng() * geo.spots.length) + agentIdx) % geo.spots.length;
    const base = geo.spots[idx];
    const jitterX = Math.round(randRange(rng, -8, 8));
    const jitterY = Math.round(randRange(rng, -6, 6));
    return [
      Math.max(geo.x + 24, Math.min(geo.x + geo.w - 24, base[0] + jitterX)),
      Math.max(geo.y + 52, Math.min(geo.y + geo.h - 24, base[1] + jitterY))
    ];
  }

  /**
   * Motor puro de comportamento da Casa dos Canais (Fatia Casa-3).
   * - Separado do canvas/DOM para 100% de testabilidade em Node.
   * - Determinístico por (agentId + dayKey).
   * - Honestidade visual: idle nunca finge working; degradado congela novas transições.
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
      this.actors = new Map(); // agentId -> ActorState
      this.agentIndex = new Map();
    }

    _getRng(agentId) {
      let actor = this.actors.get(agentId);
      if (!actor) {
        return createSeededRng(hashSeed(`${this.dayKey}:${agentId}`));
      }
      return actor.rng;
    }

    _initialPositionFor(def, rng, idx) {
      if (def.status === 'working') {
        return { roomId: def.roomId, pos: def.desk || ROOM_GEOMETRY[def.roomId].insideDoor };
      }
      if (def.status === 'awaiting-approval') {
        return { roomId: def.roomId, pos: getApprovalSpot(def) };
      }
      if (def.status === 'queued') {
        const pts = getQueuedPoints(def);
        return { roomId: def.roomId, pos: pts[0] };
      }
      if (def.status === 'done' || def.status === 'blocked') {
        return { roomId: def.roomId, pos: def.desk || ROOM_GEOMETRY[def.roomId].insideDoor };
      }
      const startRoom = def.restRoom || 'copa';
      const pos = def.rest || pickSpotInRoom(startRoom, rng, idx);
      return { roomId: startRoom, pos };
    }

    _navigateTo(actor, targetRoomId, targetPos, speed) {
      const fromRoom = findRoomAtPoint(actor.x, actor.y) || actor.currentRoomId;
      actor.waypoints = buildRoomPath(fromRoom, { x: actor.x, y: actor.y }, targetRoomId, targetPos);
      actor.targetRoomId = targetRoomId;
      actor.speed = speed || this.walkSpeed;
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
            speed: this.walkSpeed,
            facingLeft: false,
            pose: def.status === 'working' ? 'work' : (def.status === 'awaiting-approval' ? 'raise' : 'idle'),
            substate: def.status === 'done' ? 'celebrating' : 'primary',
            walkFrame: 0,
            walkTimer: 0,
            jumpOffset: 0,
            bobOffset: 0,
            socialBubble: null,
            visible: def.status !== 'off-duty',
            rng,
            nextActionAt: this.elapsedSec + randRange(rng, 4, 11),
            celebrateUntil: def.status === 'done' ? this.elapsedSec + 10 : 0,
            queuedToggle: 0
          };
          this.actors.set(def.id, actor);
          continue;
        }

        const prevStatus = actor.status;
        actor.taskLabel = def.taskLabel || '';
        actor.raisedHand = Boolean(def.raisedHand);
        actor.status = def.status;

        // Modo degradado congela novas transições comportamentais
        if (this.frozen) continue;

        if (def.status === 'off-duty') {
          if (prevStatus !== 'off-duty' && actor.visible) {
            actor.substate = 'exiting';
            this._navigateTo(actor, 'recepcao', [115, 252], this.walkSpeed * 1.15);
          }
          continue;
        }

        if (!actor.visible) {
          // Expediente reaberto: entra pela recepção e caminha até seu destino
          actor.visible = true;
          actor.x = 115;
          actor.y = 252;
          actor.currentRoomId = 'recepcao';
        }

        if (prevStatus !== def.status || actor.substate === 'exiting') {
          actor.socialBubble = null;
          actor.substate = def.status === 'done' ? 'celebrating' : 'primary';

          if (def.status === 'working') {
            this._navigateTo(actor, def.roomId, def.desk || ROOM_GEOMETRY[def.roomId].insideDoor, this.walkSpeed);
            actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 18, 34);
          } else if (def.status === 'queued') {
            const pts = getQueuedPoints(def);
            actor.queuedToggle = 0;
            this._navigateTo(actor, def.roomId, pts[0], this.walkSpeed);
            actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 5, 9);
          } else if (def.status === 'awaiting-approval') {
            this._navigateTo(actor, def.roomId, getApprovalSpot(def), this.walkSpeed);
            actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 7, 13);
          } else if (def.status === 'done') {
            actor.celebrateUntil = this.elapsedSec + 10;
            this._navigateTo(actor, def.roomId, def.desk || ROOM_GEOMETRY[def.roomId].insideDoor, this.walkSpeed);
          } else if (def.status === 'blocked') {
            actor.waypoints = [];
            actor.pose = 'idle';
          } else {
            // idle
            const rooms = getAmbientRoomsForAgent(def);
            const destRoom = pickOne(actor.rng, rooms) || def.restRoom || 'copa';
            const spot = pickSpotInRoom(destRoom, actor.rng, idx);
            this._navigateTo(actor, destRoom, spot, this.walkSpeed);
            actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 7, 14);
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

      for (const actor of this.actors.values()) {
        if (!actor.visible) continue;

        // 1. Movimento por waypoints (se houver caminho ativo)
        if (actor.waypoints.length > 0 && !(this.frozen && actor.status !== 'off-duty')) {
          const wp = actor.waypoints[0];
          const dx = wp.x - actor.x;
          const dy = wp.y - actor.y;
          const dist = Math.hypot(dx, dy);
          const stepDist = actor.speed * dt;

          if (Math.abs(dx) > 0.5) {
            actor.facingLeft = dx < 0;
          }

          if (dist <= stepDist || dist < 1) {
            actor.x = wp.x;
            actor.y = wp.y;
            actor.waypoints.shift();
          } else {
            actor.x += (dx / dist) * stepDist;
            actor.y += (dy / dist) * stepDist;
          }

          const roomNow = findRoomAtPoint(actor.x, actor.y);
          if (roomNow) actor.currentRoomId = roomNow;

          actor.walkTimer += dt;
          if (actor.walkTimer >= 0.18) {
            actor.walkTimer = 0;
            actor.walkFrame = actor.walkFrame === 0 ? 1 : 0;
          }
          actor.pose = actor.walkFrame === 0 ? 'walk1' : 'walk2';
          actor.bobOffset = -Math.abs(Math.sin(this.elapsedSec * 12)) * 1.8;
          actor.jumpOffset = 0;

          if (actor.waypoints.length === 0 && actor.substate === 'exiting') {
            actor.visible = false;
            actor.pose = 'idle';
          }
          continue;
        }

        // 2. Comportamento estacionado conforme o status honesto
        actor.jumpOffset = 0;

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
              this._navigateTo(actor, actor.roomId, actor.desk || ROOM_GEOMETRY[actor.roomId].insideDoor, this.walkSpeed);
              actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 22, 38);
            }
          } else {
            actor.pose = 'work';
            actor.facingLeft = false;
            actor.socialBubble = null;
            actor.bobOffset = Math.sin(this.elapsedSec * 9 + actor.id.length) * 1.0;
            if (!this.frozen && this.elapsedSec >= actor.nextActionAt) {
              // Pausa curta honesta na copa sem sair do status working
              actor.substate = 'coffee_break';
              const idx = this.agentIndex.get(actor.id) || 0;
              const spot = pickSpotInRoom('copa', actor.rng, idx);
              this._navigateTo(actor, 'copa', spot, this.walkSpeed);
              actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 6, 9);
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
          // Muse gerente visita periodicamente o cômodo do morador que precisa de aprovação e retorna ao Hub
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

        // idle: vida ambiente honesta em salas comuns (nunca finge trabalho)
        actor.pose = 'idle';
        actor.bobOffset = Math.sin(this.elapsedSec * 2 + actor.id.length) * 0.5;
        if (!this.frozen && this.elapsedSec >= actor.nextActionAt) {
          const rooms = getAmbientRoomsForAgent(actor);
          const idx = this.agentIndex.get(actor.id) || 0;
          const nextRoom = pickOne(actor.rng, rooms) || actor.restRoom || 'copa';
          const spot = pickSpotInRoom(nextRoom, actor.rng, idx);
          this._navigateTo(actor, nextRoom, spot, this.walkSpeed * 0.85);
          actor.nextActionAt = this.elapsedSec + randRange(actor.rng, 8, 16);
          actor.socialBubble = null;
        }
      }

      // 3. Interação social leve em dupla entre moradores idle parados na mesma sala comum
      const idleStationary = [];
      for (const a of this.actors.values()) {
        if (a.visible && a.status === 'idle' && a.waypoints.length === 0) {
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
            const slot = Math.floor(this.elapsedSec / 4) + i;
            if (slot % 3 !== 2) {
              const icon = SOCIAL_ICONS[slot % SOCIAL_ICONS.length];
              if (slot % 2 === 0) a.socialBubble = icon;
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

    /**
     * Lista ordenada por Y (quem está mais embaixo desenha na frente).
     */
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
    ROOM_GEOMETRY,
    COMMON_AMBIENT_ROOMS,
    hashSeed,
    createSeededRng,
    findRoomAtPoint,
    buildRoomPath,
    CasaBehaviorEngine
  };
}));
