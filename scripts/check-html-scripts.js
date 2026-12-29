'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const FILES = ['drawer.html', 'renderer.html', 'pipeline.html', 'casa.html'];

for (const file of FILES) {
  const fullPath = path.join(ROOT, file);
  const html = fs.readFileSync(fullPath, 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  if (!match) {
    console.error(`Bloco <script> não encontrado em ${file}`);
    process.exit(1);
  }
  new vm.Script(match[1], { filename: file });
  console.log(`HTML script OK: ${file}`);
}
