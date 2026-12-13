'use strict';
/*
 * European roulette (one zero). A bet: { k, v, a } – kind, its number where it needs one, amount in grosze.
 *   n     one number 0–36            pays 35 to 1
 *   red / black / even / odd / low (1–18) / high (19–36)   pay 1 to 1
 *   dozen v = 1..3 (1–12, 13–24, 25–36)   pays 2 to 1
 *   col   v = 1..3 (numbers with n % 3 = 1, 2, 0)   pays 2 to 1
 * Zero loses everything except the bet on zero itself. The same rules are in the app (engine/Roulette.kt).
 */
const crypto = require('crypto');

const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const MAX_BETS = 60;
const MAX_TOTAL = 1000000;   // 10 000 chips on one spin
const MIN_BET = 100;

/** what a bet pays on top of the stake when [n] comes up, or -1 when it loses */
function pays(b, n) {
  switch (b.k) {
    case 'n': return n === b.v ? 35 : -1;
    case 'red': return n !== 0 && RED.has(n) ? 1 : -1;
    case 'black': return n !== 0 && !RED.has(n) ? 1 : -1;
    case 'even': return n !== 0 && n % 2 === 0 ? 1 : -1;
    case 'odd': return n % 2 === 1 ? 1 : -1;
    case 'low': return n >= 1 && n <= 18 ? 1 : -1;
    case 'high': return n >= 19 ? 1 : -1;
    case 'dozen': return n !== 0 && Math.ceil(n / 12) === b.v ? 2 : -1;
    case 'col': return n !== 0 && ((n - 1) % 3) + 1 === b.v ? 2 : -1;
    default: return -1;
  }
}

/** Checks a list of bets from a player; returns { bets, total } or { error }. */
function clean(list) {
  if (!Array.isArray(list) || !list.length) return { error: 'Najpierw postaw żetony na stole.' };
  if (list.length > MAX_BETS) return { error: 'Za dużo zakładów naraz.' };
  const bets = []; let total = 0;
  for (const x of list) {
    const k = String(x && x.k), a = Number(x && x.a), v = Number(x && x.v);
    if (!Number.isInteger(a) || a < MIN_BET || a % 100 !== 0) return { error: 'Nieprawidłowa stawka.' };
    if (k === 'n') { if (!Number.isInteger(v) || v < 0 || v > 36) return { error: 'Nieprawidłowy zakład.' }; bets.push({ k, v, a }); }
    else if (k === 'dozen' || k === 'col') { if (![1, 2, 3].includes(v)) return { error: 'Nieprawidłowy zakład.' }; bets.push({ k, v, a }); }
    else if (['red', 'black', 'even', 'odd', 'low', 'high'].includes(k)) bets.push({ k, a });
    else return { error: 'Nieprawidłowy zakład.' };
    total += a;
  }
  if (total > MAX_TOTAL) return { error: 'Za wysoka łączna stawka (najwyżej 10 000 żetonów na jedno kręcenie).' };
  return { bets, total };
}

/** everything the bets give back when [n] comes up (stakes of the winning bets included) */
function back(bets, n) { let s = 0; for (const b of bets) { const p = pays(b, n); if (p >= 0) s += b.a * (p + 1); } return s; }

const spin = () => crypto.randomInt(37);

module.exports = { RED, pays, clean, back, spin, MAX_TOTAL };
