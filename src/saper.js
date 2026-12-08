'use strict';
// Minesweeper played on the server: the mines are laid and every move is checked here, the phone only shows the board.
// That is what makes the time of a won game worth a place in the ranking.
const crypto = require('crypto');

/** columns, rows, mines – the same boards as on the phone */
const LEVELS = [{ cols: 10, rows: 7, mines: 10 }, { cols: 14, rows: 8, mines: 22 }, { cols: 18, rows: 9, mines: 46 }];

function around(lv, i) {
  const x = i % lv.cols; const y = Math.floor(i / lv.cols); const out = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if ((dx || dy) && x + dx >= 0 && x + dx < lv.cols && y + dy >= 0 && y + dy < lv.rows) out.push((y + dy) * lv.cols + x + dx);
  }
  return out;
}

class Game {
  constructor(level, rnd = () => crypto.randomInt(1 << 30) / (1 << 30)) {
    this.id = crypto.randomBytes(6).toString('hex');
    this.level = level; this.lv = LEVELS[level]; this.n = this.lv.cols * this.lv.rows;
    this.mine = null; this.near = null; this.open = new Array(this.n).fill(false);
    this.startedAt = 0; this.lost = false; this.won = false; this.timeMs = 0; this.rnd = rnd;
  }

  get over() { return this.lost || this.won; }

  /** mines go down at the first move, away from it: the first move never loses */
  lay(first) {
    const keep = new Set(around(this.lv, first).concat(first));
    const free = []; for (let i = 0; i < this.n; i++) if (!keep.has(i)) free.push(i);
    for (let i = free.length - 1; i > 0; i--) { const j = Math.floor(this.rnd() * (i + 1)); [free[i], free[j]] = [free[j], free[i]]; }
    this.mine = new Array(this.n).fill(false);
    for (const i of free.slice(0, this.lv.mines)) this.mine[i] = true;
    this.near = this.mine.map((_, i) => around(this.lv, i).filter((k) => this.mine[k]).length);
    this.startedAt = Date.now();
  }

  /**
   * Uncover the given fields (one tap, or the neighbours of a number). Returns what the phone has to show:
   * { opened: [[field, minesAround]…], lost, blown, mines (when lost), won, timeMs (when won) }
   */
  openCells(cells, now = Date.now()) {
    const out = { opened: [], lost: false, won: false };
    if (this.over) return out;
    const list = [...new Set(cells)].filter((i) => Number.isInteger(i) && i >= 0 && i < this.n).slice(0, 8);
    if (!list.length) return out;
    if (!this.mine) this.lay(list[0]);
    const todo = [...list];
    while (todo.length) {
      const i = todo.shift();
      if (this.open[i]) continue;
      if (this.mine[i]) {
        this.lost = true; out.lost = true; out.blown = i;
        out.mines = []; this.mine.forEach((m, k) => { if (m) out.mines.push(k); });
        return out;
      }
      this.open[i] = true; out.opened.push([i, this.near[i]]);
      if (this.near[i] === 0) for (const k of around(this.lv, i)) if (!this.open[k]) todo.push(k);
    }
    if (this.open.every((o, i) => o || this.mine[i])) { this.won = true; this.timeMs = Math.max(1, now - this.startedAt); out.won = true; out.timeMs = this.timeMs; }
    return out;
  }
}

/** one game in progress per account */
const games = new Map();
function start(accountId, level) {
  const lv = Number(level);
  if (!Number.isInteger(lv) || !LEVELS[lv]) return null;
  const g = new Game(lv); games.set(accountId, g);
  return g;
}
const current = (accountId, gameId) => { const g = games.get(accountId); return g && g.id === gameId ? g : null; };

module.exports = { LEVELS, Game, around, start, current };
