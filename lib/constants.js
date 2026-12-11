'use strict';

// Limites de arquivos e mídia compartilhados entre main, storage e supabase-sync
const MAX_DROPPED_FILE_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_AUDIO_SECONDS = 90;

// Extensões perigosas bloqueadas para abertura direta via shell.openPath
const BLOCKED_OPEN_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.pif', '.ps1', '.psm1', '.psd1',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.hta', '.lnk',
  '.msc', '.msi', '.msp', '.scr', '.cpl', '.reg', '.jar', '.appref-ms',
  '.url', '.iso', '.img', '.msix', '.appx'
]);

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm', 'audio/ogg', 'audio/mp3', 'audio/mpeg',
  'audio/wav', 'audio/mp4', 'audio/aac', 'audio/x-m4a'
]);

const VALID_AVATAR_STATES = new Set(['idle', 'working', 'making', 'celebrate']);

module.exports = {
  MAX_DROPPED_FILE_BYTES,
  MAX_AUDIO_BYTES,
  MAX_AUDIO_SECONDS,
  BLOCKED_OPEN_EXTS,
  ALLOWED_AUDIO_MIMES,
  VALID_AVATAR_STATES
};
