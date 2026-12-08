'use strict';
/* One-armed bandit: 5 reels × 3 rows, up to 5 pay lines. A line pays for 3+ identical symbols next to each other anywhere on it. RTP ≈ 96 %. */
const crypto = require('crypto');

const SYMBOLS = ['cherry', 'lemon', 'bell', 'bar', 'diamond', 'seven'];
const WEIGHTS = [36, 26, 18, 12, 9, 8]; // cherries come up a little more often: more small wins
/** PAY[symbol][run of the same symbol next to each other on a line] = multiplier of the bet */
const PAY = {
  cherry: { 3: 3, 4: 10, 5: 30 },
  lemon: { 3: 4, 4: 15, 5: 60 },
  bell: { 3: 6, 4: 30, 5: 120 },
  bar: { 3: 10, 4: 60, 5: 250 },
  diamond: { 3: 20, 4: 100, 5: 500 },
  seven: { 3: 30, 4: 200, 5: 1000 },
};
const BETS = [100, 200, 500, 1000, 2000]; // grosze: 1, 2, 5, 10, 20 zł
const TOTAL = WEIGHTS.reduce((a, b) => a + b, 0);
/** LINES[line][reel] = row. 1 middle, 2 top, 3 bottom, 4 "V", 5 "Λ" */
const LINES = [[1, 1, 1, 1, 1], [0, 0, 0, 0, 0], [2, 2, 2, 2, 2], [0, 1, 2, 1, 0], [2, 1, 0, 1, 2]];

function symbol(rnd) {
  let r = rnd(TOTAL);
  for (let i = 0; i < WEIGHTS.length; i++) { if (r < WEIGHTS[i]) return i; r -= WEIGHTS[i]; }
  return 0;
}

/** grid[reel][row] (row 1 = pay line) → { grid, mult, run, symbol } */
function spin(lines = 1, rnd = (n) => crypto.randomInt(n)) {
  const grid = Array.from({ length: 5 }, () => [symbol(rnd), symbol(rnd), symbol(rnd)]);
  const wins = [];
  for (let l = 0; l < lines; l++) { const e = evaluate(grid, l); if (e.mult) wins.push({ line: l, start: e.start, run: e.run, mult: e.mult }); }
  return { grid, wins, mult: wins.reduce((a, w) => a + w.mult, 0) };
}

/** best run of identical neighbours anywhere on the line → { mult, start, run, symbol } */
function evaluate(grid, line = 0) {
  const rows = LINES[line];
  const at = (i) => grid[i][rows[i]];
  let best = { mult: 0, start: 0, run: 0, symbol: at(0) };
  for (let i = 0; i < 5;) {
    let j = i + 1;
    while (j < 5 && at(j) === at(i)) j++;
    const mult = PAY[SYMBOLS[at(i)]][j - i] || 0;
    if (mult > best.mult) best = { mult, start: i, run: j - i, symbol: at(i) };
    i = j;
  }
  return best;
}

/** exact return to player of one line (all 6^5 outcomes) */
function rtp() {
  let r = 0;
  const g = [0, 0, 0, 0, 0];
  const walk = (i, p) => {
    if (i === 5) { r += p * evaluate(g.map((s) => [s, s, s])).mult; return; }
    for (let s = 0; s < SYMBOLS.length; s++) { g[i] = s; walk(i + 1, p * WEIGHTS[s] / TOTAL); }
  };
  walk(0, 1);
  return r;
}

module.exports = { SYMBOLS, WEIGHTS, PAY, BETS, LINES, spin, evaluate, rtp };
