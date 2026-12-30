(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CasaLayout = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const WORLD_W = 1040;
  const WORLD_H = 620;
  const GRID_CELL = 16;
  const GRID_COLS = Math.ceil(WORLD_W / GRID_CELL); // 65
  const GRID_ROWS = Math.ceil(WORLD_H / GRID_CELL); // 39
  const DOOR_HALF_W = 24;

  const ROOM_RECTS = Object.freeze([
    // Fileira superior (y: 72..272)
    { id: 'recepcao',           name: 'Recepção',          row: 'top',    x: 40,  y: 72,  w: 150, h: 200, floor: 'cream',   accent: '#94a3b8', door: [115, 272] },
    { id: 'hub',                name: 'Hub Central',       row: 'top',    x: 190, y: 72,  w: 165, h: 200, floor: 'cream',   accent: '#34d399', door: [272, 272] },
    { id: 'estudio_tiktok',     name: 'Estúdio TikTok',    row: 'top',    x: 355, y: 72,  w: 170, h: 200, floor: 'wood',    accent: '#2dd4bf', door: [440, 272] },
    { id: 'biblioteca_youtube', name: 'Biblioteca YT',     row: 'top',    x: 525, y: 72,  w: 170, h: 200, floor: 'parquet', accent: '#f87171', door: [610, 272] },
    { id: 'quarto_instagram',   name: 'Quarto Instagram',  row: 'top',    x: 695, y: 72,  w: 150, h: 200, floor: 'blush',   accent: '#f472b6', door: [770, 272] },
    { id: 'escritorio_esteira', name: 'Escritório Esteira',row: 'top',    x: 845, y: 72,  w: 155, h: 200, floor: 'grid',    accent: '#38bdf8', door: [922, 272] },
    // Fileira inferior (y: 342..542)
    { id: 'copa',               name: 'Copa',              row: 'bottom', x: 40,  y: 342, w: 190, h: 200, floor: 'checker', accent: '#60a5fa', door: [135, 342] },
    { id: 'lounge',             name: 'Lounge',            row: 'bottom', x: 230, y: 342, w: 205, h: 200, floor: 'wood',    accent: '#a78bfa', door: [332, 342] },
    { id: 'lago_capivara',      name: 'Jardim Capivara',   row: 'bottom', x: 435, y: 342, w: 190, h: 200, floor: 'grass',   accent: '#4ade80', door: [530, 342] },
    { id: 'garagem_labs',       name: 'Garagem Labs',      row: 'bottom', x: 625, y: 342, w: 205, h: 200, floor: 'garage',  accent: '#fb923c', door: [727, 342] },
    { id: 'cofre_financeiro',   name: 'Cofre',             row: 'bottom', x: 830, y: 342, w: 170, h: 200, floor: 'steel',   accent: '#fbbf24', door: [915, 342] }
  ]);

  const ROOM_BY_ID = Object.freeze(Object.fromEntries(ROOM_RECTS.map((r) => [r.id, r])));

  /**
   * Layout declarativo único de móveis e props por cômodo (Fatia Casa-5).
   * Regra de escritório real:
   * - Toda cadeira de estação fica ATRÁS da sua mesa (chair.y < desk.y, alinhada ao monitor).
   * - Móveis grandes possuem AABB `collider` física; moradores nunca andam por cima.
   * - `baseY` controla profundidade real (Y-sort unificado entre props e moradores).
   */
  const ROOM_PROPS = Object.freeze([
    // --- RECEPÇÃO (x:40..190, y:72..272) ---
    { id: 'rec_plant_l', roomId: 'recepcao', prop: 'plant', x: 46, y: 98, w: 28, h: 28, baseY: 124, solid: true, collider: { x: 48, y: 104, w: 22, h: 18 } },
    { id: 'rec_plant_r', roomId: 'recepcao', prop: 'plant', x: 156, y: 98, w: 28, h: 28, baseY: 124, solid: true, collider: { x: 158, y: 104, w: 22, h: 18 } },
    { id: 'rec_chair',   roomId: 'recepcao', prop: 'chair', x: 100, y: 118, w: 28, h: 28, baseY: 142, solid: false, deskSet: { setId: 'rec_main', role: 'chair' } },
    { id: 'rec_counter', roomId: 'recepcao', prop: 'reception', x: 64, y: 138, w: 98, h: 64, baseY: 196, solid: true, collider: { x: 68, y: 156, w: 90, h: 40 }, deskSet: { setId: 'rec_main', role: 'desk' } },

    // --- HUB CENTRAL (x:190..355, y:72..272) ---
    { id: 'hub_plant',   roomId: 'hub', prop: 'plant',  x: 196, y: 98,  w: 28, h: 28, baseY: 124, solid: true, collider: { x: 198, y: 104, w: 22, h: 18 } },
    { id: 'hub_kanban',  roomId: 'hub', prop: 'kanban', x: 238, y: 98,  w: 72, h: 44, baseY: 134, solid: true, collider: { x: 240, y: 100, w: 68, h: 28 } },
    { id: 'hub_chair',   roomId: 'hub', prop: 'chair',  x: 258, y: 152, w: 28, h: 28, baseY: 176, solid: false, deskSet: { setId: 'hub_main', role: 'chair' } },
    { id: 'hub_desk',    roomId: 'hub', prop: 'desk',   x: 234, y: 172, w: 76, h: 52, baseY: 218, solid: true, collider: { x: 238, y: 186, w: 68, h: 32 }, deskSet: { setId: 'hub_main', role: 'desk' } },

    // --- ESTÚDIO TIKTOK (x:355..525, y:72..272) ---
    { id: 'tt_kit',      roomId: 'estudio_tiktok', prop: 'studio_kit', x: 402, y: 98,  w: 76, h: 54, baseY: 146, solid: true, collider: { x: 406, y: 102, w: 68, h: 38 } },
    { id: 'tt_chair_1',  roomId: 'estudio_tiktok', prop: 'chair',      x: 378, y: 162, w: 28, h: 28, baseY: 186, solid: false, deskSet: { setId: 'tt_1', role: 'chair' } },
    { id: 'tt_desk_1',   roomId: 'estudio_tiktok', prop: 'desk',       x: 362, y: 182, w: 60, h: 48, baseY: 224, solid: true, collider: { x: 364, y: 194, w: 56, h: 30 }, deskSet: { setId: 'tt_1', role: 'desk' } },
    { id: 'tt_chair_2',  roomId: 'estudio_tiktok', prop: 'chair',      x: 472, y: 162, w: 28, h: 28, baseY: 186, solid: false, deskSet: { setId: 'tt_2', role: 'chair' } },
    { id: 'tt_desk_2',   roomId: 'estudio_tiktok', prop: 'desk',       x: 456, y: 182, w: 60, h: 48, baseY: 224, solid: true, collider: { x: 458, y: 194, w: 56, h: 30 }, deskSet: { setId: 'tt_2', role: 'desk' } },

    // --- BIBLIOTECA YOUTUBE (x:525..695, y:72..272) ---
    { id: 'yt_shelf_1',  roomId: 'biblioteca_youtube', prop: 'bookshelf', x: 534, y: 98,  w: 52, h: 52, baseY: 146, solid: true, collider: { x: 536, y: 100, w: 48, h: 40 } },
    { id: 'yt_plant',    roomId: 'biblioteca_youtube', prop: 'plant',     x: 596, y: 102, w: 28, h: 28, baseY: 128, solid: true, collider: { x: 598, y: 106, w: 22, h: 18 } },
    { id: 'yt_shelf_2',  roomId: 'biblioteca_youtube', prop: 'bookshelf', x: 634, y: 98,  w: 52, h: 52, baseY: 146, solid: true, collider: { x: 636, y: 100, w: 48, h: 40 } },
    { id: 'yt_chair_1',  roomId: 'biblioteca_youtube', prop: 'chair',     x: 548, y: 162, w: 28, h: 28, baseY: 186, solid: false, deskSet: { setId: 'yt_1', role: 'chair' } },
    { id: 'yt_desk_1',   roomId: 'biblioteca_youtube', prop: 'desk',      x: 532, y: 182, w: 60, h: 48, baseY: 224, solid: true, collider: { x: 534, y: 194, w: 56, h: 30 }, deskSet: { setId: 'yt_1', role: 'desk' } },
    { id: 'yt_chair_2',  roomId: 'biblioteca_youtube', prop: 'chair',     x: 642, y: 162, w: 28, h: 28, baseY: 186, solid: false, deskSet: { setId: 'yt_2', role: 'chair' } },
    { id: 'yt_desk_2',   roomId: 'biblioteca_youtube', prop: 'desk',      x: 626, y: 182, w: 60, h: 48, baseY: 224, solid: true, collider: { x: 628, y: 194, w: 56, h: 30 }, deskSet: { setId: 'yt_2', role: 'desk' } },

    // --- QUARTO INSTAGRAM (x:695..845, y:72..272) ---
    { id: 'ig_plant',    roomId: 'quarto_instagram', prop: 'plant',  x: 702, y: 98,  w: 28, h: 28, baseY: 124, solid: true, collider: { x: 704, y: 104, w: 22, h: 18 } },
    { id: 'ig_kanban',   roomId: 'quarto_instagram', prop: 'kanban', x: 740, y: 98,  w: 68, h: 44, baseY: 134, solid: true, collider: { x: 742, y: 100, w: 64, h: 28 } },
    { id: 'ig_chair',    roomId: 'quarto_instagram', prop: 'chair',  x: 756, y: 156, w: 28, h: 28, baseY: 180, solid: false, deskSet: { setId: 'ig_main', role: 'chair' } },
    { id: 'ig_desk',     roomId: 'quarto_instagram', prop: 'desk',   x: 734, y: 176, w: 72, h: 52, baseY: 222, solid: true, collider: { x: 738, y: 190, w: 64, h: 30 }, deskSet: { setId: 'ig_main', role: 'desk' } },

    // --- ESCRITÓRIO ESTEIRA (x:845..1000, y:72..272) ---
    { id: 'est_server',  roomId: 'escritorio_esteira', prop: 'server', x: 852, y: 98,  w: 42, h: 52, baseY: 146, solid: true, collider: { x: 854, y: 102, w: 38, h: 40 } },
    { id: 'est_kanban',  roomId: 'escritorio_esteira', prop: 'kanban', x: 912, y: 98,  w: 76, h: 44, baseY: 136, solid: true, collider: { x: 914, y: 100, w: 72, h: 28 } },
    { id: 'est_chair_1', roomId: 'escritorio_esteira', prop: 'chair',  x: 866, y: 162, w: 28, h: 28, baseY: 186, solid: false, deskSet: { setId: 'est_1', role: 'chair' } },
    { id: 'est_desk_1',  roomId: 'escritorio_esteira', prop: 'desk',   x: 850, y: 182, w: 58, h: 48, baseY: 224, solid: true, collider: { x: 852, y: 194, w: 54, h: 30 }, deskSet: { setId: 'est_1', role: 'desk' } },
    { id: 'est_chair_2', roomId: 'escritorio_esteira', prop: 'chair',  x: 950, y: 162, w: 28, h: 28, baseY: 186, solid: false, deskSet: { setId: 'est_2', role: 'chair' } },
    { id: 'est_desk_2',  roomId: 'escritorio_esteira', prop: 'desk',   x: 936, y: 182, w: 58, h: 48, baseY: 224, solid: true, collider: { x: 938, y: 194, w: 54, h: 30 }, deskSet: { setId: 'est_2', role: 'desk' } },

    // --- COPA (x:40..230, y:342..542) ---
    { id: 'copa_fridge',  roomId: 'copa', prop: 'fridge',      x: 48,  y: 372, w: 48, h: 54, baseY: 422, solid: true, collider: { x: 50, y: 376, w: 44, h: 42 } },
    { id: 'copa_coffee',  roomId: 'copa', prop: 'coffee',      x: 112, y: 374, w: 72, h: 54, baseY: 424, solid: true, collider: { x: 114, y: 378, w: 68, h: 42 } },
    { id: 'copa_plant',   roomId: 'copa', prop: 'plant',       x: 194, y: 376, w: 28, h: 28, baseY: 402, solid: true, collider: { x: 196, y: 380, w: 22, h: 18 } },
    { id: 'copa_chair_1', roomId: 'copa', prop: 'chair',       x: 92,  y: 462, w: 26, h: 26, baseY: 484, solid: false, deskSet: { setId: 'copa_tbl_1', role: 'chair' } },
    { id: 'copa_chair_2', roomId: 'copa', prop: 'chair',       x: 154, y: 462, w: 26, h: 26, baseY: 484, solid: false, deskSet: { setId: 'copa_tbl_2', role: 'chair' } },
    { id: 'copa_table',   roomId: 'copa', prop: 'break_table', x: 76,  y: 482, w: 118, h: 28, baseY: 506, solid: true, collider: { x: 78, y: 484, w: 114, h: 24 }, deskSet: { setId: 'copa_tbl_1', role: 'desk' } },

    // --- LOUNGE (x:230..435, y:342..542) ---
    { id: 'lng_plant_1', roomId: 'lounge', prop: 'plant',        x: 238, y: 378, w: 28, h: 28, baseY: 404, solid: true, collider: { x: 240, y: 382, w: 22, h: 18 } },
    { id: 'lng_sofa',    roomId: 'lounge', prop: 'sofa',         x: 278, y: 388, w: 114, h: 64, baseY: 432, solid: true, collider: { x: 282, y: 392, w: 106, h: 38 } },
    { id: 'lng_ctable',  roomId: 'lounge', prop: 'coffee_table', x: 298, y: 472, w: 72, h: 20, baseY: 488, solid: true, collider: { x: 300, y: 474, w: 68, h: 16 } },
    { id: 'lng_plant_2', roomId: 'lounge', prop: 'plant',        x: 396, y: 496, w: 28, h: 28, baseY: 522, solid: true, collider: { x: 398, y: 500, w: 22, h: 18 } },

    // --- JARDIM CAPIVARA (x:435..625, y:342..542) ---
    { id: 'cap_plant_l', roomId: 'lago_capivara', prop: 'plant', x: 444, y: 376, w: 28, h: 28, baseY: 402, solid: true, collider: { x: 446, y: 380, w: 22, h: 18 } },
    { id: 'cap_plant_r', roomId: 'lago_capivara', prop: 'plant', x: 586, y: 376, w: 28, h: 28, baseY: 402, solid: true, collider: { x: 588, y: 380, w: 22, h: 18 } },
    // Lago: desenha no chão (baseY baixo); colisores apenas nas margens laterais fora da ponte
    { id: 'cap_pond',    roomId: 'lago_capivara', prop: 'pond',  x: 454, y: 404, w: 152, h: 112, baseY: 360, solid: true, collider: { x: 456, y: 468, w: 46, h: 38 } },
    { id: 'cap_pond_r',  roomId: 'lago_capivara', prop: 'none',  x: 562, y: 418, w: 42, h: 36, baseY: 360, solid: true, collider: { x: 564, y: 420, w: 38, h: 32 } },

    // --- GARAGEM LABS (x:625..830, y:342..542) ---
    { id: 'gar_bench',   roomId: 'garagem_labs', prop: 'workbench', x: 734, y: 374, w: 84, h: 62, baseY: 432, solid: true, collider: { x: 736, y: 378, w: 80, h: 52 } },
    { id: 'gar_car',     roomId: 'garagem_labs', prop: 'car',       x: 636, y: 446, w: 112, h: 78, baseY: 516, solid: true, collider: { x: 640, y: 458, w: 104, h: 58 } },

    // --- COFRE (x:830..1000, y:342..542) ---
    { id: 'cof_vault',   roomId: 'cofre_financeiro', prop: 'vault', x: 840, y: 374, w: 70, h: 68, baseY: 438, solid: true, collider: { x: 842, y: 378, w: 66, h: 56 } },
    { id: 'cof_chair',   roomId: 'cofre_financeiro', prop: 'chair', x: 932, y: 448, w: 28, h: 28, baseY: 472, solid: false, deskSet: { setId: 'cof_main', role: 'chair' } },
    { id: 'cof_desk',    roomId: 'cofre_financeiro', prop: 'desk',  x: 912, y: 468, w: 70, h: 52, baseY: 514, solid: true, collider: { x: 916, y: 482, w: 62, h: 30 }, deskSet: { setId: 'cof_main', role: 'desk' } }
  ]);

  // Gera AABBs das paredes dos cômodos com aberturas exatas nas portas
  function buildWallColliders() {
    const walls = [];
    const THICK = 6;
    for (const r of ROOM_RECTS) {
      // Parede superior interna (faixa de 28px com placa do cômodo)
      walls.push({ id: `wall_${r.id}_top`, roomId: r.id, kind: 'wall', x: r.x, y: r.y, w: r.w, h: 28 });
      // Paredes laterais esquerda e direita
      walls.push({ id: `wall_${r.id}_left`, roomId: r.id, kind: 'wall', x: r.x - 2, y: r.y, w: THICK, h: r.h });
      walls.push({ id: `wall_${r.id}_right`, roomId: r.id, kind: 'wall', x: r.x + r.w - 4, y: r.y, w: THICK, h: r.h });

      // Parede com porta (inferior na fileira de cima; superior na fileira de baixo)
      const doorX = r.door[0];
      const doorY = r.row === 'top' ? r.y + r.h - 4 : r.y - 2;
      const leftSegW = Math.max(0, (doorX - DOOR_HALF_W) - r.x);
      const rightSegX = doorX + DOOR_HALF_W;
      const rightSegW = Math.max(0, (r.x + r.w) - rightSegX);

      if (r.row === 'top') {
        if (leftSegW > 0) walls.push({ id: `wall_${r.id}_bot_l`, roomId: r.id, kind: 'wall', x: r.x, y: doorY, w: leftSegW, h: THICK });
        if (rightSegW > 0) walls.push({ id: `wall_${r.id}_bot_r`, roomId: r.id, kind: 'wall', x: rightSegX, y: doorY, w: rightSegW, h: THICK });
      } else {
        // Fileira inferior: parede de baixo é fechada; abertura da porta fica em y=342 (acima da placa)
        walls.push({ id: `wall_${r.id}_bot`, roomId: r.id, kind: 'wall', x: r.x, y: r.y + r.h - 4, w: r.w, h: THICK });
        // Para a fileira de baixo, a faixa superior (y: 342..370) tem passagem na porta
        walls.pop(); // substitui parede top contínua por segmentos com abertura da porta
        const topIdx = walls.findIndex((w) => w.id === `wall_${r.id}_top`);
        if (topIdx >= 0) walls.splice(topIdx, 1);
        if (leftSegW > 0) walls.push({ id: `wall_${r.id}_top_l`, roomId: r.id, kind: 'wall', x: r.x, y: r.y, w: leftSegW, h: 28 });
        if (rightSegW > 0) walls.push({ id: `wall_${r.id}_top_r`, roomId: r.id, kind: 'wall', x: rightSegX, y: r.y, w: rightSegW, h: 28 });
        walls.push({ id: `wall_${r.id}_bot`, roomId: r.id, kind: 'wall', x: r.x, y: r.y + r.h - 4, w: r.w, h: THICK });
      }
    }
    return Object.freeze(walls);
  }

  const WALL_COLLIDERS = buildWallColliders();

  const PROP_COLLIDERS = Object.freeze(
    ROOM_PROPS
      .filter((p) => p.solid && p.collider)
      .map((p) => Object.freeze({ id: p.id, roomId: p.roomId, kind: 'prop', prop: p.prop, ...p.collider }))
  );

  const ALL_COLLIDERS = Object.freeze([...WALL_COLLIDERS, ...PROP_COLLIDERS]);

  function pointInRect(x, y, rect, pad = 0) {
    return x >= rect.x - pad && x <= rect.x + rect.w + pad && y >= rect.y - pad && y <= rect.y + rect.h + pad;
  }

  function isInsideBuilding(x, y) {
    return x >= 44 && x <= 996 && y >= 76 && y <= 538;
  }

  function isPointBlocked(x, y, pad = 2) {
    if (!isInsideBuilding(x, y)) return true;
    for (const c of ALL_COLLIDERS) {
      if (pointInRect(x, y, c, pad)) return true;
    }
    return false;
  }

  function segmentIntersectsRect(p1, p2, rect, pad = 0) {
    const x1 = p1.x; const y1 = p1.y;
    const x2 = p2.x; const y2 = p2.y;
    const rx1 = rect.x - pad; const ry1 = rect.y - pad;
    const rx2 = rect.x + rect.w + pad; const ry2 = rect.y + rect.h + pad;

    let t0 = 0; let t1 = 1;
    const dx = x2 - x1; const dy = y2 - y1;
    const checks = [
      [-dx, x1 - rx1],
      [dx, rx2 - x1],
      [-dy, y1 - ry1],
      [dy, ry2 - y1]
    ];
    for (const [p, q] of checks) {
      if (Math.abs(p) < 1e-9) {
        if (q < 0) return false;
      } else {
        const t = q / p;
        if (p < 0) {
          if (t > t1) return false;
          if (t > t0) t0 = t;
        } else {
          if (t < t0) return false;
          if (t < t1) t1 = t;
        }
      }
    }
    return t0 <= t1;
  }

  function segmentHitsCollider(p1, p2, pad = 0) {
    for (const c of ALL_COLLIDERS) {
      if (segmentIntersectsRect(p1, p2, c, pad)) return c;
    }
    return null;
  }

  // Grade booleana 65x39 (1 = livre, 0 = bloqueado) para A* em < 0.15ms
  function buildNavigationGrid() {
    const grid = new Uint8Array(GRID_COLS * GRID_ROWS);
    for (let gy = 0; gy < GRID_ROWS; gy += 1) {
      for (let gx = 0; gx < GRID_COLS; gx += 1) {
        const cx = gx * GRID_CELL + GRID_CELL / 2;
        const cy = gy * GRID_CELL + GRID_CELL / 2;
        grid[gy * GRID_COLS + gx] = isPointBlocked(cx, cy, 2) ? 0 : 1;
      }
    }
    return grid;
  }

  const NAV_GRID = buildNavigationGrid();

  function toCell(x, y) {
    return [
      Math.max(0, Math.min(GRID_COLS - 1, Math.floor(x / GRID_CELL))),
      Math.max(0, Math.min(GRID_ROWS - 1, Math.floor(y / GRID_CELL)))
    ];
  }

  function cellCenter(gx, gy) {
    return { x: gx * GRID_CELL + GRID_CELL / 2, y: gy * GRID_CELL + GRID_CELL / 2 };
  }

  function isCellWalkable(gx, gy) {
    if (gx < 0 || gx >= GRID_COLS || gy < 0 || gy >= GRID_ROWS) return false;
    return NAV_GRID[gy * GRID_COLS + gx] === 1;
  }

  function findNearestWalkableCell(gx, gy, maxRadius = 10) {
    if (isCellWalkable(gx, gy)) return [gx, gy];
    for (let r = 1; r <= maxRadius; r += 1) {
      let best = null;
      let bestD = Infinity;
      for (let dy = -r; dy <= r; dy += 1) {
        for (let dx = -r; dx <= r; dx += 1) {
          if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
          const nx = gx + dx; const ny = gy + dy;
          if (!isCellWalkable(nx, ny)) continue;
          const d = dx * dx + dy * dy;
          if (d < bestD) { bestD = d; best = [nx, ny]; }
        }
      }
      if (best) return best;
    }
    return [gx, gy];
  }

  /**
   * Pathfinding A* em grade 16px (8 direções sem cortar quina de móvel/parede).
   * - Nunca atravessa paredes nem AABBs de móveis.
   * - Destino bloqueado cai automaticamente para o ponto livre mais próximo (nunca trava).
   */
  function findPathAStar(fromPos, toPos) {
    const startRaw = toCell(fromPos.x, fromPos.y);
    const goalRaw = toCell(toPos[0] !== undefined ? toPos[0] : toPos.x, toPos[1] !== undefined ? toPos[1] : toPos.y);
    const [sx, sy] = findNearestWalkableCell(startRaw[0], startRaw[1]);
    const [gx, gy] = findNearestWalkableCell(goalRaw[0], goalRaw[1]);

    const startIdx = sy * GRID_COLS + sx;
    const goalIdx = gy * GRID_COLS + gx;
    if (startIdx === goalIdx) {
      const targetPt = { x: Math.round(toPos[0] !== undefined ? toPos[0] : toPos.x), y: Math.round(toPos[1] !== undefined ? toPos[1] : toPos.y) };
      return isPointBlocked(targetPt.x, targetPt.y, 0) ? [cellCenter(gx, gy)] : [targetPt];
    }

    const total = GRID_COLS * GRID_ROWS;
    const gScore = new Float32Array(total);
    gScore.fill(Infinity);
    const fScore = new Float32Array(total);
    fScore.fill(Infinity);
    const cameFrom = new Int32Array(total);
    cameFrom.fill(-1);
    const closed = new Uint8Array(total);
    const inOpen = new Uint8Array(total);

    gScore[startIdx] = 0;
    fScore[startIdx] = Math.hypot(gx - sx, gy - sy);
    const open = [startIdx];
    inOpen[startIdx] = 1;

    const dirs = [
      [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
      [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414]
    ];

    let found = false;
    while (open.length > 0) {
      let bestPos = 0;
      let cur = open[0];
      let bestF = fScore[cur];
      for (let i = 1; i < open.length; i += 1) {
        const idx = open[i];
        if (fScore[idx] < bestF) {
          bestF = fScore[idx];
          cur = idx;
          bestPos = i;
        }
      }
      if (cur === goalIdx) {
        found = true;
        break;
      }
      open.splice(bestPos, 1);
      inOpen[cur] = 0;
      closed[cur] = 1;

      const cx = cur % GRID_COLS;
      const cy = Math.floor(cur / GRID_COLS);

      for (const [dx, dy, cost] of dirs) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (!isCellWalkable(nx, ny)) continue;
        // Evita cortar quina diagonal de parede ou móvel
        if (dx !== 0 && dy !== 0) {
          if (!isCellWalkable(cx + dx, cy) || !isCellWalkable(cx, cy + dy)) continue;
        }
        const nIdx = ny * GRID_COLS + nx;
        if (closed[nIdx]) continue;
        // Garantia física exata: nenhum passo da grade pode cruzar AABB de parede ou móvel
        if (segmentHitsCollider(cellCenter(cx, cy), cellCenter(nx, ny), 0)) continue;
        const tentative = gScore[cur] + cost;
        if (tentative < gScore[nIdx]) {
          cameFrom[nIdx] = cur;
          gScore[nIdx] = tentative;
          fScore[nIdx] = tentative + Math.hypot(gx - nx, gy - ny);
          if (!inOpen[nIdx]) {
            open.push(nIdx);
            inOpen[nIdx] = 1;
          }
        }
      }
    }

    if (!found) {
      return [cellCenter(gx, gy)];
    }

    // Reconstrói caminho do início ao fim
    const rawCells = [];
    let cur = goalIdx;
    while (cur !== -1 && cur !== startIdx) {
      rawCells.push(cellCenter(cur % GRID_COLS, Math.floor(cur / GRID_COLS)));
      cur = cameFrom[cur];
    }
    rawCells.reverse();

    // Simplifica pontos colineares para movimento limpo
    const simplified = [];
    for (let i = 0; i < rawCells.length; i += 1) {
      const pt = rawCells[i];
      if (simplified.length >= 2) {
        const a = simplified[simplified.length - 2];
        const b = simplified[simplified.length - 1];
        const cross = (b.x - a.x) * (pt.y - b.y) - (b.y - a.y) * (pt.x - b.x);
        if (Math.abs(cross) < 0.01) {
          simplified[simplified.length - 1] = pt;
          continue;
        }
      }
      simplified.push(pt);
    }

    // Ajusta o ponto final exato se for livre e alcançável sem colidir
    const exactEnd = { x: Math.round(toPos[0] !== undefined ? toPos[0] : toPos.x), y: Math.round(toPos[1] !== undefined ? toPos[1] : toPos.y) };
    if (!isPointBlocked(exactEnd.x, exactEnd.y, 0)) {
      const prev = simplified.length > 0 ? simplified[simplified.length - 1] : fromPos;
      if (!segmentHitsCollider(prev, exactEnd, 0)) {
        if (simplified.length > 0) simplified[simplified.length - 1] = exactEnd;
        else simplified.push(exactEnd);
      }
    }

    return simplified.length > 0 ? simplified : [cellCenter(gx, gy)];
  }

  return {
    WORLD_W,
    WORLD_H,
    GRID_CELL,
    GRID_COLS,
    GRID_ROWS,
    ROOM_RECTS,
    ROOM_BY_ID,
    ROOM_PROPS,
    WALL_COLLIDERS,
    PROP_COLLIDERS,
    ALL_COLLIDERS,
    isPointBlocked,
    segmentHitsCollider,
    isCellWalkable,
    findNearestWalkableCell,
    findPathAStar
  };
}));
