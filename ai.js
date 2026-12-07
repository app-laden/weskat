/* WeSkat – Copyright (C) 2026 app-laden – GPL-3.0-or-later, siehe LICENSE
   Computer-Gegner: Doppel-Dummy-Löser (Alpha-Beta mit Transpositionstabelle)
   + Monte-Carlo-Stichproben (PIMC) für Kartenspiel, Reizen, Drücken und Spielwahl.
   Läuft als Web Worker (new Worker('ai.js')) oder in Node (Tests). */
(function (root) {
  'use strict';
  const SUITS = 'cshd';
  const RANKS = ['7', '8', '9', 'Q', 'K', 'T', 'A', 'J'];
  const RPTS = [0, 0, 0, 3, 4, 10, 11, 2];
  const PTS = new Array(32);
  for (let i = 0; i < 32; i++) PTS[i] = RPTS[i & 7];
  const BASE = { c: 12, s: 11, h: 10, d: 9, grand: 24 };
  const idx = c => SUITS.indexOf(c[0]) * 8 + RANKS.indexOf(c.slice(1));
  const cardOf = i => SUITS[i >> 3] + RANKS[i & 7];
  const maskOf = cards => { let m = 0; for (const c of cards) m |= 1 << idx(c); return m; };
  const cardsOf = m => { const a = []; for (let x = m; x; x &= x - 1) a.push(cardOf(31 - Math.clz32(x & -x))); return a; };
  const bitIdx = b => 31 - Math.clz32(b);
  const popcnt = m => { let n = 0; for (let x = m; x; x &= x - 1) n++; return n; };
  function ptsOf(m) { let s = 0; for (let x = m; x; x &= x - 1) s += PTS[bitIdx(x & -x)]; return s; }

  // ---------- Tabellen je Spielart ----------
  const TABLES = {};
  function tables(type) {
    if (TABLES[type]) return TABLES[type];
    const eff = new Int8Array(32), pow = new Int16Array(32), effMask = [0, 0, 0, 0, 0];
    const trump = SUITS.indexOf(type);
    for (let i = 0; i < 32; i++) {
      const s = i >> 3, r = i & 7;
      if (type === 'null') {
        eff[i] = s; pow[i] = [0, 1, 2, 5, 6, 3, 7, 4][r]; // 7 8 9 D K 10 A B -> Null-Reihenfolge
      } else if (r === 7) { eff[i] = 4; pow[i] = 100 + (3 - s); }
      else { eff[i] = (s === trump) ? 4 : s; pow[i] = r; }
      effMask[eff[i]] |= 1 << i;
    }
    const order = [0, 1, 2, 3, 4].map(e => { const a = []; for (let i = 0; i < 32; i++) if (eff[i] === e) a.push(i); return a.sort((x, y) => pow[y] - pow[x]); });
    return (TABLES[type] = { eff, pow, effMask, order });
  }

  // ---------- Doppel-Dummy-Löser ----------
  // mode: 'normal' (Alleinspieler O maximiert seine Augen), 'null' (Gegner maximieren Stiche von O),
  //       'ramsch' (O minimiert eigene Augen, die anderen maximieren sie – paranoid)
  // Transpositionstabelle (direkt adressiert, mit Generationszähler statt Löschen)
  const TT_BITS = 19, TT_SIZE = 1 << TT_BITS;
  const ttK0 = new Int32Array(TT_SIZE), ttK1 = new Int32Array(TT_SIZE), ttK2 = new Int32Array(TT_SIZE);
  const ttGen = new Int32Array(TT_SIZE), ttLo = new Int16Array(TT_SIZE), ttHi = new Int16Array(TT_SIZE);
  let curGen = 0;
  const ABORT = { abort: true };
  function Solver(type, mode, O) {
    const T = tables(type), eff = T.eff, pow = T.pow, effMask = T.effMask, order = T.order;
    const isMax = [false, false, false];
    for (let s = 0; s < 3; s++) isMax[s] = mode === 'normal' ? s === O : s !== O;
    const H = [0, 0, 0];
    const tc = [0, 0, 0], ts = [0, 0, 0];
    let tlen = 0, leader = 0, nodes = 0, gen = 0, hard = 0;
    const unit = mode === 'null';
    const salt = (mode === 'normal' ? 1 : mode === 'null' ? 2 : 3) * 7 + O;

    function winnerOf() {
      let best = 0;
      for (let k = 1; k < 3; k++) {
        const a = tc[k], b = tc[best];
        const ea = eff[a], eb = eff[b];
        if (ea === eb) { if (pow[a] > pow[b]) best = k; }
        else if (ea === 4) best = k;
      }
      return ts[best];
    }
    function genMoves(p) {
      const hand = H[p]; let L = hand;
      if (tlen > 0) { const f = hand & effMask[eff[tc[0]]]; if (f) L = f; }
      let present = H[0] | H[1] | H[2];
      for (let k = 0; k < tlen; k++) present |= 1 << tc[k];
      const res = [];
      for (let e = 0; e < 5; e++) {
        if (!(L & effMask[e])) continue;
        const ord = order[e];
        let prevMine = -1;
        for (let k = 0; k < ord.length; k++) {
          const c = ord[k], b = 1 << c;
          if (!(present & b)) continue;
          if (L & b) {
            if (prevMine >= 0 && PTS[prevMine] === PTS[c]) continue;
            res.push(c); prevMine = c;
          } else prevMine = -1;
        }
      }
      if (res.length < 2) return res;
      const sc = new Array(res.length);
      if (tlen === 0) {
        for (let i = 0; i < res.length; i++) { const c = res[i]; sc[i] = pow[c] + (eff[c] === 4 ? 50 : 0) + PTS[c] * 0.3; }
      } else {
        let best = 0; for (let k = 1; k < tlen; k++) { const a = tc[k], bb = tc[best]; if ((eff[a] === eff[bb] && pow[a] > pow[bb]) || (eff[a] === 4 && eff[bb] !== 4)) best = k; }
        const wc = tc[best], friend = isMax[ts[best]] === isMax[p];
        for (let i = 0; i < res.length; i++) {
          const c = res[i];
          const beats = (eff[c] === eff[wc] && pow[c] > pow[wc]) || (eff[c] === 4 && eff[wc] !== 4);
          sc[i] = friend ? PTS[c] * 10 - pow[c] * 0.01 : beats ? 1000 - pow[c] : -PTS[c] * 10 - pow[c] * 0.01;
        }
      }
      // Einfügesortieren (kleine Listen)
      for (let i = 1; i < res.length; i++) {
        const c = res[i], v = sc[i]; let j = i - 1;
        while (j >= 0 && sc[j] < v) { res[j + 1] = res[j]; sc[j + 1] = sc[j]; j--; }
        res[j + 1] = c; sc[j + 1] = v;
      }
      return res;
    }
    function search(alpha, beta) {
      if ((++nodes & 2047) === 0 && hard && now() > hard) throw ABORT;
      let slot = -1, a0 = alpha;
      if (tlen === 0) {
        const all = H[0] | H[1] | H[2];
        if (all === 0) return 0;
        const rem = unit ? 1 : ptsOf(all);
        if (rem <= alpha) return rem;
        if (beta <= 0) return 0;
        const h0 = H[0], h1 = H[1], h2 = H[2];
        slot = ((Math.imul(h0, 0x9E3779B1) ^ Math.imul(h1 + leader, 0x85EBCA77) ^ Math.imul(h2 ^ salt, 0xC2B2AE3D)) >>> (32 - TT_BITS));
        if (ttGen[slot] === gen && ttK0[slot] === h0 && ttK1[slot] === h1 && ttK2[slot] === (h2 ^ (leader << 30))) {
          const lo = ttLo[slot], hi = ttHi[slot];
          if (lo >= beta) return lo;
          if (hi <= alpha) return hi;
          if (lo === hi) return lo;
          if (lo > alpha) alpha = lo;
          if (hi < beta) beta = hi;
          a0 = alpha;
        } else { ttLo[slot] = -1; ttHi[slot] = 1000; }
      }
      const p = (leader + tlen) % 3;
      const moves = genMoves(p);
      const max = isMax[p];
      let best = max ? -1e9 : 1e9;
      for (let k = 0; k < moves.length; k++) {
        const c = moves[k], b = 1 << c;
        H[p] &= ~b; tc[tlen] = c; ts[tlen] = p; tlen++;
        let v;
        if (tlen === 3) {
          const w = winnerOf();
          const gain = w === O ? (unit ? 1 : PTS[tc[0]] + PTS[tc[1]] + PTS[tc[2]]) : 0;
          const c0 = tc[0], c1 = tc[1], c2 = tc[2], s0 = ts[0], s1 = ts[1], s2 = ts[2], l0 = leader;
          tlen = 0; leader = w;
          v = (unit && gain) ? 1 : gain + search(alpha - gain, beta - gain);
          leader = l0; tlen = 3; tc[0] = c0; tc[1] = c1; tc[2] = c2; ts[0] = s0; ts[1] = s1; ts[2] = s2;
        } else v = search(alpha, beta);
        tlen--; H[p] |= b;
        if (max) { if (v > best) best = v; if (best > alpha) alpha = best; }
        else { if (v < best) best = v; if (best < beta) beta = best; }
        if (alpha >= beta) break;
      }
      if (slot >= 0) {
        const h0 = H[0], h1 = H[1], h2k = H[2] ^ (leader << 30);
        let lo = -1, hi = 1000;
        if (ttGen[slot] === gen && ttK0[slot] === h0 && ttK1[slot] === h1 && ttK2[slot] === h2k) { lo = ttLo[slot]; hi = ttHi[slot]; }
        if (best <= a0) hi = Math.min(hi, best);
        else if (best >= beta) lo = Math.max(lo, best);
        else { lo = hi = best; }
        ttGen[slot] = gen; ttK0[slot] = h0; ttK1[slot] = h1; ttK2[slot] = h2k; ttLo[slot] = lo; ttHi[slot] = hi;
      }
      return best;
    }
    function playThen(c, fn) {
      const p = (leader + tlen) % 3, b = 1 << c;
      H[p] &= ~b; tc[tlen] = c; ts[tlen] = p; tlen++;
      let v;
      if (tlen === 3) {
        const w = winnerOf();
        const gain = w === O ? (unit ? 1 : PTS[tc[0]] + PTS[tc[1]] + PTS[tc[2]]) : 0;
        const c0 = tc[0], c1 = tc[1], c2 = tc[2], s0 = ts[0], s1 = ts[1], s2 = ts[2], l0 = leader;
        tlen = 0; leader = w;
        v = gain + fn(gain);
        leader = l0; tlen = 3; tc[0] = c0; tc[1] = c1; tc[2] = c2; ts[0] = s0; ts[1] = s1; ts[2] = s2;
      } else v = fn(0);
      tlen--; H[p] |= b;
      return v;
    }
    return {
      setup(hands, trick, ld, hardDeadline) {
        hard = hardDeadline || 0;
        H[0] = hands[0]; H[1] = hands[1]; H[2] = hands[2];
        tlen = trick.length; leader = ld;
        for (let k = 0; k < tlen; k++) { tc[k] = trick[k].card; ts[k] = trick[k].seat; }
        gen = ++curGen; nodes = 0;
      },
      // exakter Wert nach Karte c (aus Sicht O)
      valueAfter(c) { return playThen(c, g => (unit && g) ? 0 : search(-1e9, 1e9)); },
      // true, wenn O nach Karte c mindestens 'need' erreicht (Nullfenster-Suche, schnell)
      reachAfter(c, need) {
        return playThen(c, g => (unit && g) ? 0 : search(need - 1 - g, need - g)) >= need;
      },
      value() { return search(-1e9, 1e9); },
      reach(need) { return search(need - 1, need) >= need; },
      legal() {
        const p = (leader + tlen) % 3; let L = H[p];
        if (tlen > 0) { const f = L & effMask[eff[tc[0]]]; if (f) L = f; }
        return L;
      },
      nodes: () => nodes
    };
  }

  // ---------- Zufall ----------
  let seed = (Date.now() ^ 0x9e3779b9) >>> 0;
  function rnd() { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 4294967296; }
  function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; } return a; }
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  // ---------- Stichprobe der unbekannten Karten ----------
  // slots: [{id, need, voidMask (verbotene Karten)}]; cards: Liste von Indizes
  function sampleDeal(cards, slots, tries) {
    for (let t = 0; t < (tries || 60); t++) {
      const cs = shuffle(cards.slice());
      const allowed = cs.map(c => slots.filter(s => !(s.voidMask & (1 << c))).length);
      const ordIdx = cs.map((c, i) => i).sort((a, b) => allowed[a] - allowed[b]);
      const need = slots.map(s => s.need), out = slots.map(() => 0);
      let ok = true;
      for (const i of ordIdx) {
        const c = cs[i];
        let tot = 0;
        for (let k = 0; k < slots.length; k++) if (need[k] > 0 && !(slots[k].voidMask & (1 << c))) tot += need[k];
        if (!tot) { ok = false; break; }
        let r = rnd() * tot;
        for (let k = 0; k < slots.length; k++) {
          if (need[k] > 0 && !(slots[k].voidMask & (1 << c))) { r -= need[k]; if (r < 0) { out[k] |= 1 << c; need[k]--; break; } }
        }
      }
      if (ok) return out;
    }
    // Notlösung: Fehlfarben ignorieren
    const cs = shuffle(cards.slice()), out = slots.map(() => 0); let i = 0;
    slots.forEach((s, k) => { for (let n = 0; n < s.need; n++) out[k] |= 1 << cs[i++]; });
    return out;
  }

  // ---------- Kartenspiel (PIMC) ----------
  // know: {seat, hand[], type, declarer, tricks:[[{seat,card}]...] (fertige Stiche), trick:[{seat,card}],
  //        counts:[3], skatKnown:[]|null, openHand:[]|null (Ouvert), declPts (Augen des Alleinspielers aus fertigen Stichen)}
  const LEVEL = {
    2: { time: 350, min: 6, max: 14, bidK: 0, discK: 0 },
    3: { time: 900, min: 12, max: 40, bidK: 10, discK: 0 },
    4: { time: 1800, min: 20, max: 90, bidK: 16, discK: 5, fine: true },
    5: { time: 2800, min: 30, max: 220, bidK: 24, discK: 7, bias: true, fine: true, infer: true }
  };
  const RAMSCH_TH = [16, 31, 46, 61];
  function voidsFrom(know, T) {
    const v = [0, 0, 0];
    const all = know.tricks.concat(know.trick.length ? [know.trick] : []);
    for (const tr of all) {
      if (!tr.length) continue;
      const led = T.eff[idx(tr[0].card)];
      for (let k = 1; k < tr.length; k++) if (T.eff[idx(tr[k].card)] !== led) v[tr[k].seat] |= T.effMask[led];
    }
    return v;
  }
  // ---------- Schlussfolgerungen aus Reizen und Spielverlauf (Stufe 5) ----------
  // Grobe Schätzung, bis zu welchem Wert ein Spieler mit diesen 10 Karten reizen würde (wie ein typischer Mensch)
  function bidStrength(mask) {
    const jacks = popcnt(mask & 0x80808080);
    let aces = 0, tens = 0;
    for (let s = 0; s < 4; s++) { if (mask & (1 << (s * 8 + 6))) aces++; if ((mask & (1 << (s * 8 + 5))) && (mask & (1 << (s * 8 + 6)))) tens++; }
    let best = 0;
    for (let s = 0; s < 4; s++) {
      const tr = jacks + popcnt(mask & (0xFF << (s * 8)) & ~(1 << (s * 8 + 7)));
      const side = aces - ((mask & (1 << (s * 8 + 6))) ? 1 : 0);
      const score = tr + jacks * 0.6 + side * 0.9 + tens * 0.4;
      if (score >= 5.6) best = Math.max(best, (matadors(mask, SUITS[s]) + 1) * BASE[SUITS[s]]);
    }
    if (jacks >= 2 && jacks * 3.2 + aces * 2.2 + tens * 1 >= 11) best = Math.max(best, (matadors(mask, 'grand') + 1) * 24);
    let low = 0; for (let x = mask; x; x &= x - 1) if ((bitIdx(x & -x) & 7) <= 2) low++;
    if (low >= 6 && popcnt(mask & 0x60606060) <= 1) best = Math.max(best, 23);
    return best;
  }
  // Gewicht (0..1): wie gut passt die gezogene Verteilung zu dem, was die anderen bisher verraten haben?
  function makeInfer(know, T, type, mode) {
    const played = [0, 0, 0];
    for (const tr of know.tricks.concat([know.trick])) for (const t of tr) played[t.seat] |= 1 << idx(t.card);
    // „Blanke Zehn“: wer bedient eine Zehn in einen Stich, den der Gegner gewinnt, hatte in der Farbe meist nichts anderes
    const blank = [0, 0, 0];
    if (mode === 'normal') for (const tr of know.tricks) {
      if (tr.length < 3) continue;
      const cs = tr.map(t => idx(t.card)); let w = 0;
      for (let k = 1; k < 3; k++) { const a = cs[k], b = cs[w]; if ((T.eff[a] === T.eff[b] && T.pow[a] > T.pow[b]) || (T.eff[a] === 4 && T.eff[b] !== 4)) w = k; }
      const ws = tr[w].seat;
      for (let k = 0; k < 3; k++) {
        const c = cs[k], p = tr[k].seat;
        if (k === w || (c & 7) !== 5 || T.eff[c] === 4 || T.eff[c] !== T.eff[cs[0]]) continue;
        const partner = p !== know.declarer && ws !== know.declarer;
        if (!partner) blank[p] |= T.effMask[T.eff[c]];
      }
    }
    const hi = know.bidHi, pa = know.bidPass, d = know.declarer;
    const others = [0, 1, 2].filter(s => s !== know.seat);
    return function weight(hands, skatM) {
      let w = 1;
      for (const s of others) {
        const now = hands[s]; if (now == null) continue;
        if (blank[s] && (now & blank[s])) w *= 0.3;
        if (!hi) continue;
        if (s === d && mode === 'normal' && !know.grandInRamsch) {
          // Alleinspieler: das Spiel muss den Reizwert erreichen (Spitzen!)
          const orig = now | played[s] | (know.tookSkat ? skatM : 0) | (know.declHand ? skatM : 0);
          const v = (matadors(orig, type) + 1 + (know.declHand ? 1 : 0)) * BASE[type];
          if (v < (know.bid || 18)) w *= 0.05;
          if (popcnt(orig & T.effMask[4]) < (type === 'grand' ? 2 : 5)) w *= 0.3;
          continue;
        }
        if (s === d) continue;
        const orig = now | played[s];
        if (popcnt(orig) !== 10) continue;
        const st = bidStrength(orig);
        if (hi[s] > 0) { if (st < hi[s]) w *= st >= hi[s] * 0.75 ? 0.45 : 0.12; }
        else if (pa && pa[s] != null && st >= Math.max(18, pa[s])) w *= 0.35;
      }
      return w;
    };
  }

  function choosePlay(know, level) {
    const L = LEVEL[level] || LEVEL[3];
    const type = know.type === 'ramsch' ? 'grand' : know.type;
    const T = tables(type);
    const me = know.seat;
    const mode = know.type === 'ramsch' ? 'ramsch' : know.type === 'null' ? 'null' : 'normal';
    const O = mode === 'ramsch' ? me : know.declarer;
    const myMask = maskOf(know.hand);
    const trick = know.trick.map(t => ({ seat: t.seat, card: idx(t.card) }));
    let legal = myMask;
    if (trick.length) { const f = myMask & T.effMask[T.eff[trick[0].card]]; if (f) legal = f; }
    const legalList = []; for (let x = legal; x; x &= x - 1) legalList.push(bitIdx(x & -x));
    if (legalList.length === 1) return cardOf(legalList[0]);
    const ld = trick.length ? trick[0].seat : (know.leader != null ? know.leader : me);
    // bekannt / unbekannt
    let known = myMask;
    for (const tr of know.tricks) for (const t of tr) known |= 1 << idx(t.card);
    for (const t of know.trick) known |= 1 << idx(t.card);
    const skatKnown = know.skatKnown ? maskOf(know.skatKnown) : 0;
    known |= skatKnown;
    const openSeat = know.openHand ? know.declarer : -1;
    const openMask = know.openHand ? maskOf(know.openHand) : 0;
    known |= openMask;
    const unknown = []; for (let i = 0; i < 32; i++) if (!(known & (1 << i))) unknown.push(i);
    const voids = voidsFrom(know, T);
    const others = [0, 1, 2].filter(s => s !== me);
    const slots = [];
    for (const s of others) { if (s === openSeat) continue; slots.push({ id: s, need: know.counts[s], voidMask: voids[s] }); }
    if (!skatKnown) slots.push({ id: 'skat', need: 2, voidMask: 0 });
    const solver = Solver(type, mode, O);
    const sum = new Float64Array(32), cnt = new Int32Array(32);
    const t0 = now(), hard = t0 + L.time * 1.2 + 300;
    let n = 0;
    let declPts = 0; // Augen des Alleinspielers aus abgeschlossenen Stichen
    for (const tr of know.tricks) {
      let b = 0; for (let k = 1; k < tr.length; k++) { const a = idx(tr[k].card), w = idx(tr[b].card); if ((T.eff[a] === T.eff[w] && T.pow[a] > T.pow[w]) || (T.eff[a] === 4 && T.eff[w] !== 4)) b = k; }
      if (tr[b].seat === know.declarer) for (const t of tr) declPts += PTS[idx(t.card)];
    }
    let declPlayedTrumps = 0;
    for (const tr of know.tricks.concat([know.trick])) for (const t of tr) if (t.seat === know.declarer && T.eff[idx(t.card)] === 4) declPlayedTrumps++;
    const declTrumpMin = L.bias && !L.infer && mode === 'normal' && me !== know.declarer ? (type === 'grand' ? 2 : 5) : 0;
    const infer = L.infer && know.tricks ? makeInfer(know, T, type, mode) : null;
    while (n < L.max && (n < L.min || now() - t0 < L.time)) {
      let deal = sampleDeal(unknown, slots);
      if (infer) { // Verteilungen verwerfen, die nicht zu Reizen und Spielverlauf passen
        let bestD = deal, bestW = -1;
        for (let r = 0; r < 25; r++) {
          const hs = [null, null, null]; let sk = skatKnown;
          slots.forEach((s, k) => { if (s.id === 'skat') sk = deal[k]; else hs[s.id] = deal[k]; });
          const w = infer(hs, sk);
          if (w > bestW) { bestW = w; bestD = deal; }
          if (rnd() < w) break;
          deal = sampleDeal(unknown, slots);
        }
        deal = bestD;
      }
      if (declTrumpMin) { // Stufe 5: Alleinspieler hat meist viele Trümpfe
        const di = slots.findIndex(s => s.id === know.declarer);
        for (let r = 0; r < 4 && di >= 0; r++) {
          if (popcnt(deal[di] & T.effMask[4]) + declPlayedTrumps >= declTrumpMin) break;
          deal = sampleDeal(unknown, slots);
        }
      }
      const hands = [0, 0, 0]; hands[me] = myMask; let skatM = skatKnown;
      slots.forEach((s, k) => { if (s.id === 'skat') skatM = deal[k]; else hands[s.id] = deal[k]; });
      if (openSeat >= 0) hands[openSeat] = openMask;
      solver.setup(hands, trick, ld, hard);
      const extra = mode === 'normal' ? declPts + ptsOf(skatM) : 0;
      const loc = [];
      try {
      for (const c of legalList) {
        let u = 0;
        if (mode === 'normal') {
          const w = solver.reachAfter(c, 61 - extra) ? 1 : 0;
          u = w * 100;
          if (L.fine) { // Schneider-Grenzen als Feinabstufung
            if (w) u += solver.reachAfter(c, 90 - extra) ? 15 : 0;
            else u += solver.reachAfter(c, 31 - extra) ? 15 : 0;
          }
          if (me !== know.declarer) u = -u;
        } else if (mode === 'null') {
          const declTakes = solver.reachAfter(c, 1);
          u = (me === know.declarer) ? (declTakes ? 0 : 100) : (declTakes ? 100 : 0);
        } else { // Ramsch: möglichst wenig Augen
          for (const th of RAMSCH_TH) if (solver.reachAfter(c, th)) u -= 25; else break;
        }
        loc.push(u);
      }
      } catch (e) { if (e !== ABORT) throw e; break; }
      legalList.forEach((c, k) => { sum[c] += loc[k]; cnt[c]++; });
      n++;
    }
    let best = legalList[0], bv = -1e18;
    for (const c of legalList) {
      const a = sum[c] / Math.max(1, cnt[c]) + tieBreak(c, know, T, mode, me) * 0.3 - riskPenalty(c, know, T, mode, me, known, myMask);
      if (a > bv) { bv = a; best = c; }
    }
    return cardOf(best);
  }

  // Strafpunkte für typische Fehler, die die Doppel-Dummy-Rechnung nicht sieht (sie kennt in jeder Verteilung alle Karten):
  // eine Zehn hergeben, deren Ass noch draußen ist, und Trumpf-Ass/-Zehn spielen, solange höhere Trümpfe (Buben) draußen sind.
  // Gemessen in Prozentpunkten Gewinnchance: nur wenn die Rechnung klar mehr verspricht, wird so gespielt.
  function riskPenalty(c, know, T, mode, me, known, myMask) {
    if (mode !== 'normal') return 0;
    const out = ~known & ~myMask; // Karten, die ich nicht kenne (bei anderen oder im Skat)
    const tr = know.trick, n = tr.length, last = n === 2;
    const rank = c & 7, trump = T.eff[c] === 4;
    // Wer gewinnt den Stich gerade?
    let wi = -1;
    for (let k = 0; k < n; k++) { const a = idx(tr[k].card); if (wi < 0) { wi = k; continue; } const b = idx(tr[wi].card); if ((T.eff[a] === T.eff[b] && T.pow[a] > T.pow[b]) || (T.eff[a] === 4 && T.eff[b] !== 4)) wi = k; }
    const friendWins = wi >= 0 && me !== know.declarer && tr[wi].seat !== know.declarer;
    const beatsNow = wi < 0 || (() => { const b = idx(tr[wi].card); return (T.eff[c] === T.eff[b] && T.pow[c] > T.pow[b]) || (trump && T.eff[b] !== 4); })();
    // höhere Karten derselben (effektiven) Farbe, die noch draußen sind
    let higherOut = 0;
    for (let x = T.effMask[T.eff[c]] & out; x; x &= x - 1) { const h = bitIdx(x & -x); if (T.pow[h] > T.pow[c]) higherOut++; }
    if (!trump && rank === 5) { // Zehn in einer Farbe
      if (!higherOut) return 0;                  // Ass ist weg oder bei mir
      if (n === 0) return 60;                    // Zehn ausspielen, Ass noch draußen
      if (last) return friendWins || beatsNow ? 0 : (myMask & T.effMask[T.eff[c]] & ~(1 << c) ? 50 : 0);
      if (friendWins) return 35;                 // schmieren, aber der Alleinspieler kommt noch und kann das Ass haben
      if (!beatsNow) {                           // Zehn geht verloren – nur ok, wenn nichts anderes in der Farbe
        const lower = myMask & T.effMask[T.eff[c]] & ~(1 << c);
        return lower ? 50 : 0;
      }
      return 40;                                 // Zehn kann noch vom Ass überstochen werden
    }
    if (trump && (rank === 6 || rank === 5) && T.eff[c] === 4 && know.type !== 'grand') { // Trumpf-Ass oder -Zehn
      if (!higherOut) return 0;                  // keine höheren Trümpfe mehr draußen
      if (n === 0) return 50;                    // ausspielen, solange Buben draußen sind
      if (last) return 0;
      return friendWins ? 25 : 30;               // kann noch von einem Buben überstochen werden
    }
    return 0;
  }

  // Gleichstand auflösen: Augen sparen, Partner schmieren, billig stechen
  function tieBreak(c, know, T, mode, me) {
    const tr = know.trick;
    if (!tr.length) return -PTS[c] * 0.5 + (T.eff[c] === 4 && me === know.declarer ? 1 : 0);
    let best = 0;
    for (let k = 1; k < tr.length; k++) { const a = idx(tr[k].card), b = idx(tr[best].card); if ((T.eff[a] === T.eff[b] && T.pow[a] > T.pow[b]) || (T.eff[a] === 4 && T.eff[b] !== 4)) best = k; }
    const wc = idx(tr[best].card), ws = tr[best].seat;
    const friend = mode === 'normal' && ((ws === know.declarer) === (me === know.declarer));
    const beats = (T.eff[c] === T.eff[wc] && T.pow[c] > T.pow[wc]) || (T.eff[c] === 4 && T.eff[wc] !== 4);
    if (mode === 'ramsch' || mode === 'null') return beats ? -5 - PTS[c] : PTS[c] * 0.2 - T.pow[c] * 0.01;
    if (friend) return PTS[c];
    if (beats) return 3 - T.pow[c] * 0.01;
    return -PTS[c];
  }

  // ---------- Spielbewertung (Reizen / Spielwahl / Drücken) ----------
  function matadors(mask, type) {
    const ord = type === 'grand' ? [24, 16, 8, 0].map(s => s + 7) : [7, 15, 23, 31].concat([6, 5, 4, 3, 2, 1, 0].map(r => SUITS.indexOf(type) * 8 + r));
    // Reihenfolge: Kreuz-B, Pik-B, Herz-B, Karo-B, dann Trumpf A 10 K D 9 8 7
    const jacks = [7, 15, 23, 31];
    const list = type === 'grand' ? jacks : jacks.concat([6, 5, 4, 3, 2, 1, 0].map(r => SUITS.indexOf(type) * 8 + r));
    const has = !!(mask & (1 << list[0]));
    let n = 0; for (const c of list) { if (!!(mask & (1 << c)) === has) n++; else break; }
    return n;
  }
  function gameValue(mask, type, hand) {
    if (type === 'null') return hand ? 35 : 23;
    return (matadors(mask, type) + 1 + (hand ? 1 : 0)) * BASE[type];
  }
  // schnelles Drücken (Heuristik): keine Trümpfe, keine Asse; kurze Farben, blanke Zehnen
  function quickDiscard(mask12, type) {
    const T = tables(type === 'null' ? 'null' : type);
    const cand = []; for (let x = mask12; x; x &= x - 1) cand.push(bitIdx(x & -x));
    const len = e => popcnt(mask12 & T.effMask[e]);
    const score = c => {
      if (type === 'null') return -(T.pow[c] * 3) + len(T.eff[c]) * 2; // hohe Karten weg
      if (T.eff[c] === 4) return 1000;
      if ((c & 7) === 6) return 500;
      const blankTen = (c & 7) === 5 && !(mask12 & (1 << ((c & ~7) | 6)));
      return len(T.eff[c]) * 10 - PTS[c] - (blankTen ? 15 : 0);
    };
    cand.sort((a, b) => score(a) - score(b));
    return (1 << cand[0]) | (1 << cand[1]);
  }
  // Kandidaten für Spielarten nach Handstärke
  function candidateTypes(mask) {
    const out = [];
    const jacks = popcnt(mask & 0x80808080);
    for (let s = 0; s < 4; s++) {
      const tr = jacks + popcnt(mask & (0xff << (s * 8)) & ~0x80808080);
      out.push({ type: SUITS[s], h: tr * 2 + jacks });
    }
    const aces = popcnt(mask & 0x40404040);
    out.push({ type: 'grand', h: jacks * 3.2 + aces * 2.2 });
    // Null: wenige hohe Karten
    let low = 0; for (let x = mask; x; x &= x - 1) { const r = bitIdx(x & -x) & 7; if (r <= 2) low++; }
    out.push({ type: 'null', h: low * 1.6 - (popcnt(mask & 0x60606060)) * 2 });
    return out.sort((a, b) => b.h - a.h);
  }
  // Gewinnchance eines Spiels mit Skataufnahme (oder Hand), Stichprobe über unbekannte Karten
  function winRate(myMask, type, opts, K, deadline) {
    const unknownAll = []; for (let i = 0; i < 32; i++) if (!(myMask & (1 << i))) unknownAll.push(i);
    const me = opts.seat, ld = opts.leader;
    const others = [0, 1, 2].filter(s => s !== me);
    let wins = 0, n = 0, ptsSum = 0;
    const mode = type === 'null' ? 'null' : 'normal';
    const solver = Solver(type, mode, me);
    for (; n < K; n++) {
      if (deadline && now() > deadline && n >= 3) break;
      const deal = sampleDeal(unknownAll, [{ id: others[0], need: 10, voidMask: 0 }, { id: others[1], need: 10, voidMask: 0 }, { id: 'skat', need: 2, voidMask: 0 }]);
      let mine = myMask, skat = deal[2];
      if (!opts.hand) { const m12 = mine | skat; skat = opts.discard != null ? opts.discard : quickDiscard(m12, type); mine = m12 & ~skat; }
      const hands = [0, 0, 0]; hands[me] = mine; hands[others[0]] = deal[0]; hands[others[1]] = deal[1];
      solver.setup(hands, [], ld, deadline ? deadline + 150 : 0);
      try {
        if (mode === 'null') { if (!solver.reach(1)) wins++; }
        else { const sp = ptsOf(skat); if (solver.reach(61 - sp)) wins++; ptsSum += sp; }
      } catch (e) { if (e !== ABORT) throw e; break; }
    }
    return { rate: n ? wins / n : 0, n, avg: n ? ptsSum / n : 0 };
  }
  const THRESH = { 2: 0.4, 3: 0.38, 4: 0.36, 5: 0.35 };
  // Reizgrenze bestimmen: {maxBid, type}
  function evalBid(know, level) {
    const L = LEVEL[level] || LEVEL[3];
    const mask = maskOf(know.hand);
    const t0 = now(), deadline = t0 + L.time;
    const cands = candidateTypes(mask).slice(0, level >= 5 ? 3 : 2);
    let best = { maxBid: 0, type: null, rate: 0, rates: {} };
    const want = know.heurType ? [know.heurType] : [];
    for (const c0 of cands) if (!want.includes(c0.type)) want.push(c0.type);
    for (const t of want.slice(0, level >= 5 ? 3 : 2)) {
      const c = { type: t };
      const K = Math.max(4, Math.round(L.bidK / (c.type === 'null' ? 1.5 : 1)));
      const r = winRate(mask, c.type, { seat: know.seat, leader: know.leader }, K, deadline);
      const val = c.type === 'null' ? 23 : gameValue(mask, c.type, false);
      best.rates[c.type] = r.rate;
      if (r.rate >= (THRESH[level] || 0.7) && val > best.maxBid) Object.assign(best, { maxBid: val, type: c.type, rate: r.rate });
    }
    return best;
  }
  // Nach Skataufnahme: beste Kombination aus Spielart und Drücken
  function evalDiscard(know, level) {
    const L = LEVEL[level] || LEVEL[3];
    const mask12 = maskOf(know.hand); // 12 Karten
    const t0 = now(), deadline = t0 + Math.min(4000, L.time * 1.2);
    const bid = know.bid || 18;
    let cands = candidateTypes(mask12).slice(0, 3).map(c => c.type);
    let best = null;
    for (const type of cands) {
      // Drück-Kandidaten
      const pairs = discardCandidates(mask12, type, L.discK ? (level >= 5 ? 10 : 6) : 1);
      for (const d of pairs) {
        const rest = mask12 & ~d;
        let value = type === 'null' ? 23 : gameValue(mask12, type, false); // Spitzen inkl. Skat
        if (value < bid) continue;
        const K = L.discK ? L.discK : 0;
        let score;
        if (K) {
          const r = winRateFixed(rest, d, type, know, K, deadline);
          score = r.rate * 1000 + r.avg + value * 0.5;
        } else score = heurScore(rest, type) + ptsOf(d) * 0.5 + value * 0.2;
        if (!best || score > best.score) best = { score, type, discard: cardsOf(d) };
        if (now() > deadline) break;
      }
      if (now() > deadline && best) break;
    }
    if (!best) { const t = cands[0]; best = { type: t, discard: cardsOf(quickDiscard(mask12, t)) }; }
    return best;
  }
  function heurScore(mask, type) {
    if (type === 'null') return -popcnt(mask & 0x60606060) * 10;
    const T = tables(type);
    const tr = popcnt(mask & T.effMask[4]), jacks = popcnt(mask & 0x80808080), aces = popcnt(mask & 0x40404040 & ~T.effMask[4]);
    let voids = 0; for (let e = 0; e < 4; e++) if (!(mask & T.effMask[e])) voids++;
    return tr * 10 + jacks * 4 + aces * 6 + voids * 5;
  }
  function discardCandidates(mask12, type, n) {
    if (n <= 1) return [quickDiscard(mask12, type)];
    const T = tables(type);
    const cs = []; for (let x = mask12; x; x &= x - 1) cs.push(bitIdx(x & -x));
    const pairs = [];
    for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) {
      const d = (1 << cs[i]) | (1 << cs[j]);
      const rest = mask12 & ~d;
      pairs.push({ d, s: heurScore(rest, type) + ptsOf(d) * 0.6 });
    }
    pairs.sort((a, b) => b.s - a.s);
    const q = quickDiscard(mask12, type);
    const out = [q];
    for (const p of pairs) { if (out.length >= n) break; if (p.d !== q) out.push(p.d); }
    return out;
  }
  function winRateFixed(rest, skat, type, know, K, deadline) {
    const me = know.seat;
    const known = rest | skat;
    const unknown = []; for (let i = 0; i < 32; i++) if (!(known & (1 << i))) unknown.push(i);
    const others = [0, 1, 2].filter(s => s !== me);
    const mode = type === 'null' ? 'null' : 'normal';
    const solver = Solver(type, mode, me);
    let wins = 0, n = 0, sum = 0;
    for (; n < K; n++) {
      if (deadline && now() > deadline && n >= 2) break;
      const deal = sampleDeal(unknown, [{ id: others[0], need: 10, voidMask: 0 }, { id: others[1], need: 10, voidMask: 0 }]);
      const hands = [0, 0, 0]; hands[me] = rest; hands[others[0]] = deal[0]; hands[others[1]] = deal[1];
      solver.setup(hands, [], know.leader, deadline ? deadline + 150 : 0);
      try {
        if (mode === 'null') { if (!solver.reach(1)) wins++; }
        else { const sp = ptsOf(skat); if (solver.reach(61 - sp)) wins++; sum += sp; }
      } catch (e) { if (e !== ABORT) throw e; break; }
    }
    return { rate: n ? wins / n : 0, avg: n ? sum / n : 0 };
  }
  // Grand Hand in der Ramschrunde?
  function evalGrandHand(know, level) {
    const L = LEVEL[level] || LEVEL[3];
    const mask = maskOf(know.hand);
    if (popcnt(mask & 0x80808080) < 2) return false;
    const r = winRate(mask, 'grand', { seat: know.seat, leader: know.seat, hand: true }, Math.max(6, L.bidK), now() + L.time);
    return r.rate >= (THRESH[level] || 0.7) + 0.05;
  }

  function handle(msg) {
    const { kind, know, level } = msg;
    if (kind === 'play') return { card: choosePlay(know, level) };
    if (kind === 'bid') return evalBid(know, level);
    if (kind === 'discard') return evalDiscard(know, level);
    if (kind === 'grandask') return { yes: evalGrandHand(know, level) };
    return {};
  }
    function setScale(f) { for (const k in LEVEL) { const L = LEVEL[k]; L._t = L._t || L.time; L.time = Math.round(L._t * f); } }
  const api = { setScale, handle, choosePlay, evalBid, evalDiscard, evalGrandHand, Solver, tables, maskOf, cardsOf, idx, cardOf, ptsOf, winRate, LEVEL };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else if (typeof WorkerGlobalScope !== 'undefined' && root instanceof WorkerGlobalScope) {
    root.onmessage = e => {
      const t0 = now();
      let res;
      try { res = handle(e.data); } catch (err) { res = { error: String(err && err.message || err) }; }
      root.postMessage({ id: e.data.id, res, ms: Math.round(now() - t0) });
    };
  } else root.SkatAI = api;
})(typeof self !== 'undefined' ? self : globalThis);
