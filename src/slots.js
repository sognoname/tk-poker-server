'use strict';
/* One-armed bandit: 5 reels × 3 rows, pays on the middle line from the left. RTP ≈ 97 %. */
const crypto = require('crypto');

const SYMBOLS = ['cherry', 'lemon', 'bell', 'bar', 'diamond', 'seven'];
const WEIGHTS = [30, 26, 18, 12, 9, 8];
/** PAY[symbol][run of the same symbol from the left on the middle line] = multiplier of the bet */
const PAY = {
  cherry: { 1: 1, 2: 3, 3: 6, 4: 12, 5: 30 },
  lemon: { 3: 6, 4: 15, 5: 50 },
  bell: { 3: 10, 4: 30, 5: 100 },
  bar: { 3: 20, 4: 60, 5: 200 },
  diamond: { 3: 30, 4: 100, 5: 400 },
  seven: { 3: 60, 4: 250, 5: 1000 },
};
const BETS = [100, 200, 500, 1000, 2000]; // grosze: 1, 2, 5, 10, 20 zł
const TOTAL = WEIGHTS.reduce((a, b) => a + b, 0);

function symbol(rnd) {
  let r = rnd(TOTAL);
  for (let i = 0; i < WEIGHTS.length; i++) { if (r < WEIGHTS[i]) return i; r -= WEIGHTS[i]; }
  return 0;
}

/** grid[reel][row] (row 1 = pay line) → { grid, mult, run, symbol } */
function spin(rnd = (n) => crypto.randomInt(n)) {
  const grid = Array.from({ length: 5 }, () => [symbol(rnd), symbol(rnd), symbol(rnd)]);
  return { grid, ...evaluate(grid) };
}

function evaluate(grid) {
  const first = grid[0][1];
  let run = 1;
  while (run < 5 && grid[run][1] === first) run++;
  const mult = PAY[SYMBOLS[first]][run] || 0;
  return { mult, run: mult ? run : 0, symbol: first };
}

/** exact return to player of the pay table */
function rtp() {
  let r = 0;
  WEIGHTS.forEach((w, i) => {
    const p = w / TOTAL;
    for (const [n, m] of Object.entries(PAY[SYMBOLS[i]])) r += p ** n * (Number(n) < 5 ? 1 - p : 1) * m;
  });
  return r;
}

module.exports = { SYMBOLS, WEIGHTS, PAY, BETS, spin, evaluate, rtp };
