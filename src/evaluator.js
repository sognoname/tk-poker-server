'use strict';
const { RANKS } = require('./cards');

const CATEGORY_NAMES = [
  'Wysoka karta', 'Para', 'Dwie pary', 'Trójka', 'Strit',
  'Kolor', 'Full', 'Kareta', 'Poker', 'Poker królewski',
];

const RANK_NAMES_PL = {
  2: 'dwójki', 3: 'trójki', 4: 'czwórki', 5: 'piątki', 6: 'szóstki', 7: 'siódemki',
  8: 'ósemki', 9: 'dziewiątki', 10: 'dziesiątki', 11: 'walety', 12: 'damy', 13: 'króle', 14: 'asy',
};
const RANK_SINGLE_PL = {
  2: 'dwójka', 3: 'trójka', 4: 'czwórka', 5: 'piątka', 6: 'szóstka', 7: 'siódemka',
  8: 'ósemka', 9: 'dziewiątka', 10: 'dziesiątka', 11: 'walet', 12: 'dama', 13: 'król', 14: 'as',
};

const rv = (c) => RANKS.indexOf(c[0]) + 2;

/** Score exactly 5 cards. Returns array [category, tiebreakers...] – compare lexicographically. */
function score5(cards) {
  const vals = cards.map(rv).sort((a, b) => b - a);
  const flush = cards.every((c) => c[1] === cards[0][1]);
  const uniq = [...new Set(vals)];
  let straightHigh = 0;
  if (uniq.length === 5) {
    if (vals[0] - vals[4] === 4) straightHigh = vals[0];
    else if (vals[0] === 14 && vals[1] === 5) straightHigh = 5; // wheel A-2-3-4-5
  }
  const counts = {};
  for (const v of vals) counts[v] = (counts[v] || 0) + 1;
  const groups = Object.entries(counts)
    .map(([v, n]) => [Number(v), n])
    .sort((a, b) => b[1] - a[1] || b[0] - a[0]);

  if (straightHigh && flush) return [straightHigh === 14 ? 9 : 8, straightHigh];
  if (groups[0][1] === 4) return [7, groups[0][0], groups[1][0]];
  if (groups[0][1] === 3 && groups[1][1] === 2) return [6, groups[0][0], groups[1][0]];
  if (flush) return [5, ...vals];
  if (straightHigh) return [4, straightHigh];
  if (groups[0][1] === 3) return [3, groups[0][0], ...groups.slice(1).map((g) => g[0])];
  if (groups[0][1] === 2 && groups[1][1] === 2) return [2, groups[0][0], groups[1][0], groups[2][0]];
  if (groups[0][1] === 2) return [1, groups[0][0], ...groups.slice(1).map((g) => g[0])];
  return [0, ...vals];
}

function compare(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** Best 5 of 5-7 cards. Returns { score, cards, name }. */
function bestHand(cards) {
  let best = null;
  const n = cards.length;
  const idx = [];
  const rec = (start) => {
    if (idx.length === 5) {
      const five = idx.map((i) => cards[i]);
      const s = score5(five);
      if (!best || compare(s, best.score) > 0) best = { score: s, cards: five };
      return;
    }
    for (let i = start; i < n; i++) { idx.push(i); rec(i + 1); idx.pop(); }
  };
  rec(0);
  best.name = describe(best.score);
  return best;
}

function describe(s) {
  const c = s[0];
  switch (c) {
    case 0: return `Wysoka karta: ${RANK_SINGLE_PL[s[1]]}`;
    case 1: return `Para: ${RANK_NAMES_PL[s[1]]}`;
    case 2: return `Dwie pary: ${RANK_NAMES_PL[s[1]]} i ${RANK_NAMES_PL[s[2]]}`;
    case 3: return `Trójka: ${RANK_NAMES_PL[s[1]]}`;
    case 4: return `Strit do: ${RANK_SINGLE_PL[s[1]]}`;
    case 5: return `Kolor do: ${RANK_SINGLE_PL[s[1]]}`;
    case 6: return `Full: ${RANK_NAMES_PL[s[1]]} na ${RANK_NAMES_PL[s[2]]}`;
    case 7: return `Kareta: ${RANK_NAMES_PL[s[1]]}`;
    case 8: return `Poker do: ${RANK_SINGLE_PL[s[1]]}`;
    default: return 'Poker królewski';
  }
}

module.exports = { bestHand, compare, score5, CATEGORY_NAMES };
