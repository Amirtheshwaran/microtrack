// Copies non-TypeScript renderer assets (HTML/CSS/JS) into dist/ after tsc runs.
const fs = require('node:fs');
const path = require('node:path');

const from = path.join(__dirname, '..', 'src', 'renderer');
const to = path.join(__dirname, '..', 'dist', 'renderer');
fs.rmSync(to, { recursive: true, force: true });
fs.cpSync(from, to, { recursive: true });
