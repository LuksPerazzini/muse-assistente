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
  const GRID_CELL = 12;
  const GRID_COLS = Math.ceil(WORLD_W / GRID_CELL); // 87
  const GRID_ROWS = Math.ceil(WORLD_H / GRID_CELL); // 52
  const DOOR_HALF_W = 26; // vão real de 52px (maior que a largura do morador)
  const CHAR_RADIUS = 10; // margem física do corpo do morador contra paredes/móveis
  const WALL_THICK = 8;

  const ROOM_RECTS = Object.freeze([
    // Fileira superior (y: 72..272) — porta na parede inferior (y=272) abrindo para o corredor
    { id: 'recepcao',           name: 'Recepção',          row: 'top',    x: 40,  y: 72,  w: 150, h: 200, floor: 'cream',   accent: '#94a3b8', door: [115, 272] },
    { id: 'hub',                name: 'Hub Central',       row: 'top',    x: 190, y: 72,  w: 165, h: 200, floor: 'cream',   accent: '#34d399', door: [272, 272] },
    { id: 'estudio_tiktok',     name: 'Estúdio TikTok',    row: 'top',    x: 355, y: 72,  w: 170, h: 200, floor: 'wood',    accent: '#2dd4bf', door: [440, 272] },
    { id: 'biblioteca_youtube', name: 'Biblioteca YT',     row: 'top',    x: 525, y: 72,  w: 170, h: 200, floor: 'parquet', accent: '#f87171', door: [610, 272] },
    { id: 'quarto_instagram',   name: 'Quarto Instagram',  row: 'top',    x: 695, y: 72,  w: 150, h: 200, floor: 'blush',   accent: '#f472b6', door: [770, 272] },
    { id: 'escritorio_esteira', name: 'Escritório Esteira',row: 'top',    x: 845, y: 72,  w: 155, h: 200, floor: 'grid',    accent: '#38bdf8', door: [922, 272] },
    // Fileira inferior (y: 342..542) — porta na parede superior (y=342) abrindo para o corredor
    { id: 'copa',               name: 'Copa',              row: 'bottom', x: 40,  y: 342, w: 190, h: 200, floor: 'checker', accent: '#60a5fa', door: [135, 342] },
    { id: 'lounge',             name: 'Lounge',            row: 'bottom', x: 230, y: 342, w: 205, h: 200, floor: 'wood',    accent: '#a78bfa', door: [332, 342] },
    { id: 'lago_capivara',      name: 'Jardim Capivara',   row: 'bottom', x: 435, y: 342, w: 190, h: 200, floor: 'grass',   accent: '#4ade80', door: [530, 342] },
    { id: 'garagem_labs',       name: 'Garagem Labs',      row: 'bottom', x: 625, y: 342, w: 205, h: 200, floor: 'garage',  accent: '#fb923c', door: [727, 342] },
    { id: 'cofre_financeiro',   name: 'Cofre',             row: 'bottom', x: 830, y: 342, w: 170, h: 200, floor: 'steel',   accent: '#fbbf24', door: [915, 342] }
  ]);

  const ROOM_BY_ID = Object.freeze(Object.fromEntries(ROOM_RECTS.map((r) => [r.id, r])));

  const DOOR_OPENINGS = Object.freeze(
    ROOM_RECTS.map((r) => Object.freeze({
      roomId: r.id,
      row: r.row,
      cx: r.door[0],
      y: r.door[1],
      x1: r.door[0] - DOOR_HALF_W,
      x2: r.door[0] + DOOR_HALF_W,
      width: DOOR_HALF_W * 2
    }))
  );

  /**
   * Layout declarativo coerente de escritório real (Fatia Casa-5.1).
   * - Mesas em escala maior (~68-84px, largura de ~2 moradores), cadeiras encaixadas atrás
   *   da mesa sem espaço solto, nada na frente das portas, corredores internos claros.
   */
  const ROOM_PROPS = Object.freeze([
    // --- RECEPÇÃO (x:40..190, y:72..272, porta x=115,y=272) ---
    // Balcão central com cadeira alta visível atrás; 2 poltronas de espera encostadas na parede esquerda; estante de apoio + plantas
    { id: 'rec_plant_l', roomId: 'recepcao', prop: 'plant',           x: 48,  y: 100, w: 26, h: 26, baseY: 124, solid: true, collider: { x: 50, y: 106, w: 22, h: 16 } },
    { id: 'rec_plant_r', roomId: 'recepcao', prop: 'plant',           x: 156, y: 100, w: 26, h: 26, baseY: 124, solid: true, collider: { x: 158, y: 106, w: 22, h: 16 } },
    { id: 'rec_chair',   roomId: 'recepcao', prop: 'chair_south',     x: 96,  y: 120, w: 34, h: 38, baseY: 152, solid: false, orientation: 'south', deskSet: { setId: 'rec_main', role: 'chair', seatSide: 'north' } },
    { id: 'rec_counter', roomId: 'recepcao', prop: 'reception',       x: 72,  y: 144, w: 82, h: 60, baseY: 202, solid: true, orientation: 'south', collider: { x: 74, y: 162, w: 78, h: 36 }, deskSet: { setId: 'rec_main', role: 'desk', seatSide: 'north' } },
    { id: 'rec_wait_l',  roomId: 'recepcao', prop: 'wait_chair_east', x: 44,  y: 170, w: 26, h: 28, baseY: 196, solid: true, collider: { x: 44, y: 174, w: 24, h: 22 } },
    { id: 'rec_wait_r',  roomId: 'recepcao', prop: 'wait_chair_east', x: 44,  y: 208, w: 26, h: 28, baseY: 234, solid: true, collider: { x: 44, y: 212, w: 24, h: 22 } },
    { id: 'rec_shelf',   roomId: 'recepcao', prop: 'side_cabinet',    x: 82,  y: 98,  w: 62, h: 16, baseY: 112, solid: true, collider: { x: 84, y: 98, w: 58, h: 12 } },

    // --- HUB CENTRAL (x:190..355, y:72..272, porta x=272,y=272) ---
    // Kanban atrás da Muse, mesa frontal com cadeira alta visível encaixada atrás, prateleira, gaveteiro e luminária
    { id: 'hub_plant',   roomId: 'hub', prop: 'plant',        x: 198, y: 100, w: 26, h: 26, baseY: 124, solid: true, collider: { x: 200, y: 106, w: 22, h: 16 } },
    { id: 'hub_kanban',  roomId: 'hub', prop: 'kanban',       x: 236, y: 98,  w: 76, h: 44, baseY: 134, solid: true, collider: { x: 238, y: 100, w: 72, h: 28 } },
    { id: 'hub_lamp',    roomId: 'hub', prop: 'floor_lamp',   x: 326, y: 102, w: 18, h: 28, baseY: 128, solid: true, collider: { x: 328, y: 106, w: 14, h: 18 } },
    { id: 'hub_shelf',   roomId: 'hub', prop: 'side_shelf',   x: 324, y: 146, w: 22, h: 46, baseY: 190, solid: true, collider: { x: 326, y: 150, w: 18, h: 38 } },
    { id: 'hub_cabinet', roomId: 'hub', prop: 'side_cabinet', x: 324, y: 202, w: 22, h: 32, baseY: 232, solid: true, collider: { x: 326, y: 206, w: 18, h: 24 } },
    { id: 'hub_chair',   roomId: 'hub', prop: 'chair_south',  x: 255, y: 160, w: 34, h: 38, baseY: 186, solid: false, orientation: 'south', deskSet: { setId: 'hub_main', role: 'chair', seatSide: 'north' } },
    { id: 'hub_desk',    roomId: 'hub', prop: 'desk_south',   x: 232, y: 184, w: 80, h: 42, baseY: 226, solid: true, orientation: 'south', collider: { x: 234, y: 194, w: 76, h: 32 }, deskSet: { setId: 'hub_main', role: 'desk', seatSide: 'north' } },

    // --- ESTÚDIO TIKTOK (x:355..525, y:72..272, porta x=440,y=272) ---
    // Cenário de gravação à esquerda; 2 estações de edição frontais com cadeiras altas visíveis + estante técnica
    { id: 'tt_kit',      roomId: 'estudio_tiktok', prop: 'studio_kit',  x: 364, y: 104, w: 66, h: 58, baseY: 156, solid: true, collider: { x: 366, y: 108, w: 60, h: 46 } },
    { id: 'tt_chair_1',  roomId: 'estudio_tiktok', prop: 'chair_south', x: 374, y: 166, w: 34, h: 38, baseY: 192, solid: false, orientation: 'south', deskSet: { setId: 'tt_1', role: 'chair', seatSide: 'north' } },
    { id: 'tt_desk_1',   roomId: 'estudio_tiktok', prop: 'desk_south',  x: 360, y: 190, w: 62, h: 38, baseY: 228, solid: true, orientation: 'south', collider: { x: 362, y: 198, w: 58, h: 30 }, deskSet: { setId: 'tt_1', role: 'desk', seatSide: 'north' } },
    { id: 'tt_chair_2',  roomId: 'estudio_tiktok', prop: 'chair_south', x: 469, y: 106, w: 34, h: 38, baseY: 132, solid: false, orientation: 'south', deskSet: { setId: 'tt_2', role: 'chair', seatSide: 'north' } },
    { id: 'tt_desk_2',   roomId: 'estudio_tiktok', prop: 'desk_south',  x: 454, y: 130, w: 64, h: 38, baseY: 168, solid: true, orientation: 'south', collider: { x: 456, y: 138, w: 60, h: 30 }, deskSet: { setId: 'tt_2', role: 'desk', seatSide: 'north' } },
    { id: 'tt_shelf',    roomId: 'estudio_tiktok', prop: 'side_shelf',  x: 496, y: 184, w: 22, h: 46, baseY: 228, solid: true, collider: { x: 498, y: 188, w: 18, h: 38 } },

    // --- BIBLIOTECA YOUTUBE (x:525..695, y:72..272, porta x=610,y=272) ---
    // Estantes na parede superior; 2 estações frontais com cadeiras altas visíveis e corredor central livre
    { id: 'yt_shelf_1',  roomId: 'biblioteca_youtube', prop: 'bookshelf',   x: 534, y: 98,  w: 54, h: 52, baseY: 146, solid: true, collider: { x: 536, y: 100, w: 50, h: 40 } },
    { id: 'yt_plant',    roomId: 'biblioteca_youtube', prop: 'plant',       x: 596, y: 102, w: 26, h: 26, baseY: 126, solid: true, collider: { x: 598, y: 106, w: 22, h: 16 } },
    { id: 'yt_shelf_2',  roomId: 'biblioteca_youtube', prop: 'bookshelf',   x: 632, y: 98,  w: 54, h: 52, baseY: 146, solid: true, collider: { x: 634, y: 100, w: 50, h: 40 } },
    { id: 'yt_chair_1',  roomId: 'biblioteca_youtube', prop: 'chair_south', x: 544, y: 166, w: 34, h: 38, baseY: 192, solid: false, orientation: 'south', deskSet: { setId: 'yt_1', role: 'chair', seatSide: 'north' } },
    { id: 'yt_desk_1',   roomId: 'biblioteca_youtube', prop: 'desk_south',  x: 532, y: 190, w: 62, h: 38, baseY: 228, solid: true, orientation: 'south', collider: { x: 534, y: 198, w: 58, h: 30 }, deskSet: { setId: 'yt_1', role: 'desk', seatSide: 'north' } },
    { id: 'yt_chair_2',  roomId: 'biblioteca_youtube', prop: 'chair_south', x: 642, y: 166, w: 34, h: 38, baseY: 192, solid: false, orientation: 'south', deskSet: { setId: 'yt_2', role: 'chair', seatSide: 'north' } },
    { id: 'yt_desk_2',   roomId: 'biblioteca_youtube', prop: 'desk_south',  x: 628, y: 190, w: 62, h: 38, baseY: 228, solid: true, orientation: 'south', collider: { x: 630, y: 198, w: 58, h: 30 }, deskSet: { setId: 'yt_2', role: 'desk', seatSide: 'north' } },

    // --- QUARTO INSTAGRAM (x:695..845, y:72..272, porta x=770,y=272) ---
    // Kanban na parede, estação frontal com cadeira alta visível, ring light, prateleira e luminária
    { id: 'ig_kanban',   roomId: 'quarto_instagram', prop: 'kanban',      x: 706, y: 98,  w: 74, h: 44, baseY: 134, solid: true, collider: { x: 708, y: 100, w: 70, h: 28 } },
    { id: 'ig_studio',   roomId: 'quarto_instagram', prop: 'studio_kit',  x: 794, y: 102, w: 44, h: 44, baseY: 142, solid: true, collider: { x: 798, y: 106, w: 36, h: 34 } },
    { id: 'ig_shelf',    roomId: 'quarto_instagram', prop: 'side_shelf',  x: 816, y: 156, w: 22, h: 46, baseY: 200, solid: true, collider: { x: 818, y: 160, w: 18, h: 38 } },
    { id: 'ig_lamp',     roomId: 'quarto_instagram', prop: 'floor_lamp',  x: 816, y: 214, w: 18, h: 28, baseY: 240, solid: true, collider: { x: 818, y: 218, w: 14, h: 18 } },
    { id: 'ig_plant',    roomId: 'quarto_instagram', prop: 'plant',       x: 702, y: 232, w: 24, h: 24, baseY: 254, solid: true, collider: { x: 704, y: 236, w: 20, h: 16 } },
    { id: 'ig_chair',    roomId: 'quarto_instagram', prop: 'chair_south', x: 724, y: 160, w: 34, h: 38, baseY: 186, solid: false, orientation: 'south', deskSet: { setId: 'ig_main', role: 'chair', seatSide: 'north' } },
    { id: 'ig_desk',     roomId: 'quarto_instagram', prop: 'desk_south',  x: 704, y: 184, w: 74, h: 42, baseY: 226, solid: true, orientation: 'south', collider: { x: 708, y: 194, w: 68, h: 32 }, deskSet: { setId: 'ig_main', role: 'desk', seatSide: 'north' } },

    // --- ESCRITÓRIO ESTEIRA (x:845..1000, y:72..272, porta x=922,y=272) ---
    // Rack no canto, kanban + luminária, 2 estações frontais com cadeiras altas visíveis
    { id: 'est_server',  roomId: 'escritorio_esteira', prop: 'server',      x: 852, y: 98,  w: 42, h: 52, baseY: 146, solid: true, collider: { x: 854, y: 102, w: 38, h: 40 } },
    { id: 'est_kanban',  roomId: 'escritorio_esteira', prop: 'kanban',      x: 904, y: 98,  w: 72, h: 44, baseY: 136, solid: true, collider: { x: 906, y: 100, w: 68, h: 28 } },
    { id: 'est_lamp',    roomId: 'escritorio_esteira', prop: 'floor_lamp',  x: 978, y: 102, w: 16, h: 26, baseY: 126, solid: false },
    { id: 'est_chair_1', roomId: 'escritorio_esteira', prop: 'chair_south', x: 862, y: 166, w: 34, h: 38, baseY: 192, solid: false, orientation: 'south', deskSet: { setId: 'est_1', role: 'chair', seatSide: 'north' } },
    { id: 'est_desk_1',  roomId: 'escritorio_esteira', prop: 'desk_south',  x: 848, y: 190, w: 58, h: 38, baseY: 228, solid: true, orientation: 'south', collider: { x: 850, y: 198, w: 52, h: 30 }, deskSet: { setId: 'est_1', role: 'desk', seatSide: 'north' } },
    { id: 'est_chair_2', roomId: 'escritorio_esteira', prop: 'chair_south', x: 950, y: 166, w: 34, h: 38, baseY: 192, solid: false, orientation: 'south', deskSet: { setId: 'est_2', role: 'chair', seatSide: 'north' } },
    { id: 'est_desk_2',  roomId: 'escritorio_esteira', prop: 'desk_south',  x: 938, y: 190, w: 58, h: 38, baseY: 228, solid: true, orientation: 'south', collider: { x: 942, y: 198, w: 52, h: 30 }, deskSet: { setId: 'est_2', role: 'desk', seatSide: 'north' } },

    // --- COPA (x:40..230, y:342..542, porta x=135,y=342) ---
    // Geladeira e café proporcionais; mesa de refeição com 4 cadeiras visíveis ao redor (2 norte + 2 sul) + planta
    { id: 'copa_fridge',  roomId: 'copa', prop: 'fridge',      x: 48,  y: 382, w: 46, h: 54, baseY: 432, solid: true, collider: { x: 50, y: 388, w: 42, h: 42 } },
    { id: 'copa_coffee',  roomId: 'copa', prop: 'coffee',      x: 156, y: 384, w: 66, h: 52, baseY: 432, solid: true, collider: { x: 158, y: 388, w: 62, h: 40 } },
    { id: 'copa_plant',   roomId: 'copa', prop: 'plant',       x: 48,  y: 350, w: 22, h: 24, baseY: 372, solid: true, collider: { x: 50, y: 354, w: 18, h: 16 } },
    { id: 'copa_chair_1', roomId: 'copa', prop: 'chair_south', x: 82,  y: 448, w: 32, h: 36, baseY: 472, solid: false, orientation: 'south', deskSet: { setId: 'copa_tbl_1', role: 'chair', seatSide: 'north' } },
    { id: 'copa_chair_2', roomId: 'copa', prop: 'chair_south', x: 152, y: 448, w: 32, h: 36, baseY: 472, solid: false, orientation: 'south', deskSet: { setId: 'copa_tbl_2', role: 'chair', seatSide: 'north' } },
    { id: 'copa_table',   roomId: 'copa', prop: 'break_table', x: 70,  y: 472, w: 126, h: 26, baseY: 494, solid: true, orientation: 'south', collider: { x: 72, y: 474, w: 122, h: 22 }, deskSet: { setId: 'copa_tbl_1', role: 'desk', seatSide: 'north' } },
    { id: 'copa_chair_3', roomId: 'copa', prop: 'chair_north', x: 84,  y: 495, w: 30, h: 22, baseY: 517, solid: false, orientation: 'north' },
    { id: 'copa_chair_4', roomId: 'copa', prop: 'chair_north', x: 154, y: 495, w: 30, h: 22, baseY: 517, solid: false, orientation: 'north' },

    // --- LOUNGE (x:230..435, y:342..542, porta x=332,y=342) ---
    // Sofá virado para o sul (intocado — aprovado!) + mesinha na frente + luminária e plantas nos cantos
    { id: 'lng_plant_1', roomId: 'lounge', prop: 'plant',        x: 240, y: 380, w: 26, h: 26, baseY: 404, solid: true, collider: { x: 242, y: 384, w: 22, h: 16 } },
    { id: 'lng_lamp',    roomId: 'lounge', prop: 'floor_lamp',   x: 238, y: 486, w: 18, h: 28, baseY: 512, solid: true, collider: { x: 240, y: 490, w: 14, h: 18 } },
    { id: 'lng_sofa',    roomId: 'lounge', prop: 'sofa',         x: 274, y: 396, w: 118, h: 64, baseY: 424, solid: true, orientation: 'south', seatSide: 'south', collider: { x: 278, y: 404, w: 110, h: 36 } },
    { id: 'lng_ctable',  roomId: 'lounge', prop: 'coffee_table', x: 296, y: 476, w: 74, h: 20, baseY: 492, solid: true, collider: { x: 298, y: 478, w: 70, h: 16 } },
    { id: 'lng_plant_2', roomId: 'lounge', prop: 'plant',        x: 398, y: 488, w: 26, h: 26, baseY: 512, solid: true, collider: { x: 400, y: 492, w: 22, h: 16 } },

    // --- JARDIM CAPIVARA (x:435..625, y:342..542, porta x=530,y=342) ---
    { id: 'cap_plant_l', roomId: 'lago_capivara', prop: 'plant', x: 444, y: 380, w: 26, h: 26, baseY: 404, solid: true, collider: { x: 446, y: 384, w: 22, h: 16 } },
    { id: 'cap_plant_r', roomId: 'lago_capivara', prop: 'plant', x: 586, y: 380, w: 26, h: 26, baseY: 404, solid: true, collider: { x: 588, y: 384, w: 22, h: 16 } },
    { id: 'cap_pond',    roomId: 'lago_capivara', prop: 'pond',  x: 454, y: 410, w: 152, h: 108, baseY: 360, solid: true, collider: { x: 456, y: 472, w: 46, h: 36 } },
    { id: 'cap_pond_r',  roomId: 'lago_capivara', prop: 'none',  x: 562, y: 422, w: 42, h: 34, baseY: 360, solid: true, collider: { x: 564, y: 424, w: 38, h: 30 } },

    // --- GARAGEM LABS (x:625..830, y:342..542, porta x=727,y=342) ---
    // Armário de ferramentas à esquerda, bancada na parede direita, carro na vaga demarcada, planta no canto
    { id: 'gar_cabinet', roomId: 'garagem_labs', prop: 'side_cabinet', x: 632, y: 384, w: 26, h: 38, baseY: 420, solid: true, collider: { x: 634, y: 388, w: 22, h: 30 } },
    { id: 'gar_bench',   roomId: 'garagem_labs', prop: 'workbench',    x: 744, y: 382, w: 78, h: 58, baseY: 436, solid: true, collider: { x: 748, y: 386, w: 72, h: 44 } },
    { id: 'gar_car',     roomId: 'garagem_labs', prop: 'car',          x: 632, y: 452, w: 108, h: 74, baseY: 518, solid: true, collider: { x: 634, y: 462, w: 100, h: 54 } },
    { id: 'gar_plant',   roomId: 'garagem_labs', prop: 'plant',        x: 798, y: 486, w: 24, h: 24, baseY: 508, solid: true, collider: { x: 800, y: 490, w: 20, h: 16 } },

    // --- COFRE (x:830..1000, y:342..542, porta x=915,y=342) ---
    // Cofre no canto superior esquerdo, estante de registros à direita, estação da Vera com cadeira alta visível
    { id: 'cof_vault',   roomId: 'cofre_financeiro', prop: 'vault',       x: 840, y: 386, w: 66, h: 66, baseY: 448, solid: true, collider: { x: 842, y: 390, w: 62, h: 54 } },
    { id: 'cof_shelf',   roomId: 'cofre_financeiro', prop: 'side_shelf',  x: 970, y: 384, w: 22, h: 46, baseY: 428, solid: true, collider: { x: 972, y: 388, w: 18, h: 38 } },
    { id: 'cof_plant',   roomId: 'cofre_financeiro', prop: 'plant',       x: 838, y: 486, w: 24, h: 24, baseY: 508, solid: true, collider: { x: 840, y: 490, w: 20, h: 16 } },
    { id: 'cof_chair',   roomId: 'cofre_financeiro', prop: 'chair_south', x: 932, y: 448, w: 34, h: 38, baseY: 474, solid: false, orientation: 'south', deskSet: { setId: 'cof_main', role: 'chair', seatSide: 'north' } },
    { id: 'cof_desk',    roomId: 'cofre_financeiro', prop: 'desk_south',  x: 914, y: 472, w: 72, h: 40, baseY: 512, solid: true, orientation: 'south', collider: { x: 916, y: 480, w: 68, h: 32 }, deskSet: { setId: 'cof_main', role: 'desk', seatSide: 'north' } }
  ]);

  /**
   * Gera segmentos de parede que são AO MESMO TEMPO o desenho visual e os colisores físicos.
   * A abertura da porta (cx - DOOR_HALF_W .. cx + DOOR_HALF_W) é um VÃO REAL sem parede.
   */
  function buildWallColliders() {
    const walls = [];
    const halfT = WALL_THICK / 2;
    for (const r of ROOM_RECTS) {
      // Paredes laterais esquerda e direita (sempre fechadas)
      walls.push({ id: `wall_${r.id}_left`,  roomId: r.id, kind: 'wall', x: r.x - halfT, y: r.y, w: WALL_THICK, h: r.h });
      walls.push({ id: `wall_${r.id}_right`, roomId: r.id, kind: 'wall', x: r.x + r.w - halfT, y: r.y, w: WALL_THICK, h: r.h });

      const doorX1 = r.door[0] - DOOR_HALF_W;
      const doorX2 = r.door[0] + DOOR_HALF_W;
      const leftSegW = Math.max(0, doorX1 - r.x);
      const rightSegW = Math.max(0, (r.x + r.w) - doorX2);

      if (r.row === 'top') {
        // Parede superior fechada (faixa 28px com placa do cômodo)
        walls.push({ id: `wall_${r.id}_top`, roomId: r.id, kind: 'wall', isHeader: true, x: r.x, y: r.y, w: r.w, h: 28 });
        // Parede inferior com VÃO REAL na porta
        if (leftSegW > 0) walls.push({ id: `wall_${r.id}_bot_l`, roomId: r.id, kind: 'wall', x: r.x, y: r.y + r.h - halfT, w: leftSegW, h: WALL_THICK });
        if (rightSegW > 0) walls.push({ id: `wall_${r.id}_bot_r`, roomId: r.id, kind: 'wall', x: doorX2, y: r.y + r.h - halfT, w: rightSegW, h: WALL_THICK });
      } else {
        // Fileira inferior: parede superior (y=342) com VÃO REAL na porta (sem barra fechando o vão!)
        if (leftSegW > 0) walls.push({ id: `wall_${r.id}_top_l`, roomId: r.id, kind: 'wall', x: r.x, y: r.y - halfT, w: leftSegW, h: WALL_THICK });
        if (rightSegW > 0) walls.push({ id: `wall_${r.id}_top_r`, roomId: r.id, kind: 'wall', x: doorX2, y: r.y - halfT, w: rightSegW, h: WALL_THICK });
        // Parede inferior fechada (onde fica a placa discreta do cômodo)
        walls.push({ id: `wall_${r.id}_bot`, roomId: r.id, kind: 'wall', isFooter: true, x: r.x, y: r.y + r.h - 22, w: r.w, h: 22 });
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

  function isPointBlocked(x, y, pad = CHAR_RADIUS) {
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

  // Grade booleana 87x52 (célula 12px) com margem física CHAR_RADIUS para o corpo do morador
  function buildNavigationGrid() {
    const grid = new Uint8Array(GRID_COLS * GRID_ROWS);
    for (let gy = 0; gy < GRID_ROWS; gy += 1) {
      for (let gx = 0; gx < GRID_COLS; gx += 1) {
        const cx = gx * GRID_CELL + GRID_CELL / 2;
        const cy = gy * GRID_CELL + GRID_CELL / 2;
        grid[gy * GRID_COLS + gx] = isPointBlocked(cx, cy, CHAR_RADIUS) ? 0 : 1;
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

  function findNearestWalkableCell(gx, gy, maxRadius = 14) {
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
   * Pathfinding A* em grade 12px com margem física CHAR_RADIUS=10px e checagem exata
   * de segmento contra paredes e móveis em cada aresta.
   */
  function findPathAStar(fromPos, toPos) {
    const startRaw = toCell(fromPos.x, fromPos.y);
    const tx = toPos[0] !== undefined ? toPos[0] : toPos.x;
    const ty = toPos[1] !== undefined ? toPos[1] : toPos.y;
    const goalRaw = toCell(tx, ty);
    const [sx, sy] = findNearestWalkableCell(startRaw[0], startRaw[1]);
    const [gx, gy] = findNearestWalkableCell(goalRaw[0], goalRaw[1]);

    const startIdx = sy * GRID_COLS + sx;
    const goalIdx = gy * GRID_COLS + gx;
    if (startIdx === goalIdx) {
      const targetPt = { x: Math.round(tx), y: Math.round(ty) };
      return isPointBlocked(targetPt.x, targetPt.y, CHAR_RADIUS) ? [cellCenter(gx, gy)] : [targetPt];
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
      const curCenter = cellCenter(cx, cy);

      for (const [dx, dy, cost] of dirs) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (!isCellWalkable(nx, ny)) continue;
        if (dx !== 0 && dy !== 0) {
          if (!isCellWalkable(cx + dx, cy) || !isCellWalkable(cx, cy + dy)) continue;
        }
        const nIdx = ny * GRID_COLS + nx;
        if (closed[nIdx]) continue;
        if (segmentHitsCollider(curCenter, cellCenter(nx, ny), 2)) continue;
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
      return [];
    }

    const rawCells = [];
    let cur = goalIdx;
    while (cur !== -1 && cur !== startIdx) {
      rawCells.push(cellCenter(cur % GRID_COLS, Math.floor(cur / GRID_COLS)));
      cur = cameFrom[cur];
    }
    rawCells.reverse();

    // Suavização por linha de visão livre a partir da posição real de origem (nunca raspa quina de parede)
    const smoothed = [];
    let anchor = !isPointBlocked(fromPos.x, fromPos.y, 4)
      ? { x: fromPos.x, y: fromPos.y }
      : cellCenter(sx, sy);
    let idx = 0;
    while (idx < rawCells.length) {
      let farthest = idx;
      for (let j = rawCells.length - 1; j > idx; j -= 1) {
        if (!segmentHitsCollider(anchor, rawCells[j], CHAR_RADIUS)) {
          farthest = j;
          break;
        }
      }
      smoothed.push(rawCells[farthest]);
      anchor = rawCells[farthest];
      idx = farthest + 1;
    }

    const exactEnd = { x: Math.round(tx), y: Math.round(ty) };
    if (!isPointBlocked(exactEnd.x, exactEnd.y, CHAR_RADIUS - 2)) {
      const prev = smoothed.length > 0 ? smoothed[smoothed.length - 1] : anchor;
      if (!segmentHitsCollider(prev, exactEnd, CHAR_RADIUS - 2)) {
        if (smoothed.length > 0) smoothed[smoothed.length - 1] = exactEnd;
        else smoothed.push(exactEnd);
      }
    }

    return smoothed.length > 0 ? smoothed : [cellCenter(gx, gy)];
  }

  return {
    WORLD_W,
    WORLD_H,
    GRID_CELL,
    GRID_COLS,
    GRID_ROWS,
    DOOR_HALF_W,
    CHAR_RADIUS,
    WALL_THICK,
    ROOM_RECTS,
    ROOM_BY_ID,
    DOOR_OPENINGS,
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
