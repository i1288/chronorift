// Chronorift rules engine. Pure functions over plain objects, shared by the page and the Node tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Rift = api;
  // Loaded as a Web Worker, the engine picks bot turns off the page's main thread.
  if (typeof WorkerGlobalScope !== 'undefined' && root instanceof WorkerGlobalScope) {
    // A position sent once with a search id is kept, so the plans of one search don't resend it.
    let kept = null;
    root.onmessage = e => {
      const { id, op, sid, level } = e.data;
      if (e.data.state) kept = { sid, state: e.data.state };
      const state = kept && kept.sid === sid ? kept.state : e.data.state;
      if (op === 'root') root.postMessage({ id, root: api.searchRoot(state, level) });
      else if (op === 'plan') root.postMessage({ id, plan: api.searchPlan(state, level, e.data.first, e.data.budgetMs) });
      else root.postMessage({ id, moves: api.chooseTurn(state, level) });
    };
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SIZE = 8;
  const VALUE = { P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0 };
  // Tunable rules. Black's extra starting charge offsets White's first move.
  const RULES = { startCharges: { w: 1, b: 2 }, maxCharges: 2, echo: true, comeback: true, turnLimit: 40 };
  const BACK_RANK = ['R', 'N', 'B', 'Q', 'K', 'B', 'N', 'R'];

  const colorAt = h => (h % 2 === 0 ? 'w' : 'b');
  const other = c => (c === 'w' ? 'b' : 'w');
  const turnOf = h => Math.floor(h / 2) + 1;
  const lastH = t => t.start + t.boards.length - 1;
  const tip = t => t.boards[t.boards.length - 1];

  // Movement vectors are [dx, dy, dt, dl]; one step of dt is one full turn (two boards).
  const DIRS = { R: [], B: [], Q: [], N: [] };
  for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let d = -1; d <= 1; d++) {
    const v = [a, b, c, d];
    const axes = v.filter(n => n !== 0).length;
    if (!axes) continue;
    DIRS.Q.push(v);
    if (axes === 1) DIRS.R.push(v);
    if (axes === 2) DIRS.B.push(v);
  }
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) {
    if (i === j) continue;
    for (const si of [-2, 2]) for (const sj of [-1, 1]) {
      const v = [0, 0, 0, 0];
      v[i] = si; v[j] = sj;
      DIRS.N.push(v);
    }
  }
  DIRS.K = DIRS.Q;
  const SLIDES = { R: true, B: true, Q: true };
  // A board is an array of AREA squares plus two metadata slots that travel with every copy.
  const AREA = SIZE * SIZE;
  const CASTLE = AREA;     // castling rights still open on this board, e.g. 'KQkq'
  const EP = AREA + 1;     // square the side to move may capture en passant onto, or null
  const CORNER_RIGHT = { [0]: 'Q', [SIZE - 1]: 'K', [AREA - SIZE]: 'q', [AREA - 1]: 'k' };

  function initialBoard() {
    const b = new Array(AREA + 2).fill(null);
    b[CASTLE] = 'KQkq';
    for (let x = 0; x < SIZE; x++) {
      b[x] = 'w' + BACK_RANK[x];
      b[SIZE + x] = 'wP';
      b[SIZE * (SIZE - 2) + x] = 'bP';
      b[SIZE * (SIZE - 1) + x] = 'b' + BACK_RANK[x];
    }
    return b;
  }

  function newGame() {
    const s = {
      timelines: { 0: { l: 0, start: 0, boards: [initialBoard()], parent: null, creator: null } },
      minL: 0, maxL: 0,
      charges: { ...RULES.startCharges },
      winner: null, result: null, decisive: null, held: [],
      turnCount: 0, thisTurn: [], lastTurn: [], log: [], events: [],
    };
    startTurn(s);
    return s;
  }

  // Shallow copy: timelines are shared until `own` copies the ones a change touches.
  function clone(s) {
    return {
      ...s, timelines: { ...s.timelines },
      charges: { ...s.charges },
      held: (s.held || []).slice(),
      turn: { ...s.turn, mandatory: s.turn.mandatory.slice() },
      thisTurn: s.thisTurn.slice(), log: s.log.slice(), events: [],
    };
  }

  function own(s, l) {
    const t = s.timelines[l];
    s.timelines[l] = { ...t, boards: t.boards.slice() };
    return s.timelines[l];
  }

  function timelineIds(s) {
    const ids = [];
    for (let l = s.minL; l <= s.maxL; l++) if (s.timelines[l]) ids.push(l);
    return ids;
  }

  function board(s, l, h) {
    const t = s.timelines[l];
    if (!t) return null;
    const i = h - t.start;
    return i >= 0 && i < t.boards.length ? t.boards[i] : null;
  }

  const isTip = (s, l, h) => !!s.timelines[l] && lastH(s.timelines[l]) === h;

  function present(s) {
    let p = Infinity;
    for (const k in s.timelines) p = Math.min(p, lastH(s.timelines[k]));
    return p;
  }

  function startTurn(s) {
    const p = present(s);
    s.turn = {
      present: p,
      color: colorAt(p),
      mandatory: timelineIds(s).filter(l => lastH(s.timelines[l]) === p),
    };
    // A king taken ahead of the present wins once the present reaches that board. At the turn
    // limit, a king taken but not yet reached still beats counting material.
    const held = (s.held || []).slice().sort((a, b) => a.h - b.h);
    const due = held.find(d => d.h <= p) || (turnOf(p) > RULES.turnLimit && held[0]);
    if (!s.winner && due) {
      s.winner = due.winner;
      s.result = 'held';
      s.decisive = due.rec;
    }
    if (!s.winner && turnOf(p) > RULES.turnLimit) {
      const sc = score(s);
      s.winner = sc.w > sc.b ? 'w' : sc.b > sc.w ? 'b' : 'draw';
      s.result = 'entropy';
    }
  }

  // Timelines that still need a move from the current player this turn.
  function pending(s) {
    return s.turn.mandatory.filter(l => lastH(s.timelines[l]) === s.turn.present);
  }

  function canMoveOn(s, l) {
    const t = s.timelines[l];
    return !!t && !s.winner && colorAt(lastH(t)) === s.turn.color;
  }

  // Moves for the piece on `sq` of timeline l's tip board. opts.ignoreCharges is used for threat scans.
  function genMoves(s, l, sq, opts) {
    const t = s.timelines[l];
    return genMovesAt(s, l, lastH(t), tip(t), sq, opts);
  }

  // Where a piece on any board could go: it moves as if at h, the next board where its side is to move.
  // Used to preview opponent pieces and pieces in the past; these moves are never played.
  // Moves within the board are reported on the piece's own board, since the board they would
  // really land on may not exist yet; jumps through time keep their real target boards.
  function previewMoves(s, l, h, sq) {
    const b = board(s, l, h);
    const p = b && b[sq];
    if (!p) return [];
    return genMovesAt(s, l, colorAt(h) === p[0] ? h : h + 1, b, sq)
      .map(m => (m.travel ? m : { ...m, to: { ...m.to, h }, branch: false }));
  }

  // The present `side` will move in: now if it's their turn, otherwise once the current turn ends,
  // when every required board has moved on to their color.
  function presentFor(s, side) {
    if (side === s.turn.color) return s.turn.present;
    let p = Infinity;
    for (const k in s.timelines) {
      const h = lastH(s.timelines[k]);
      if (colorAt(h) === side) p = Math.min(p, h);
      else if (h === s.turn.present) p = Math.min(p, h + 1);
    }
    return p;
  }

  function genMovesAt(s, l, h, b, sq, opts) {
    opts = opts || {};
    const p = b[sq];
    if (!p) return [];
    const c = p[0], kind = p[1];
    const canBranch = opts.ignoreCharges || s.charges[c] > 0;
    // Kings in the past are out of reach: history can't be rewritten to remove a king.
    const kingOk = (tl, th) => isTip(s, tl, th);
    const x0 = sq % SIZE, y0 = (sq / SIZE) | 0;
    const out = [];
    const make = (tl, th, tsq, captured, travel) => {
      const branch = !isTip(s, tl, th);
      return { from: { l, h, sq }, to: { l: tl, h: th, sq: tsq }, piece: p, captured: captured || null, travel, branch };
    };

    if (kind === 'P') {
      const dir = c === 'w' ? 1 : -1;
      const y = y0 + dir;
      if (y < 0 || y >= SIZE) return out;
      if (!b[y * SIZE + x0]) {
        if (!opts.capturesOnly) out.push(make(l, h, y * SIZE + x0, null, false));
        const y2 = y + dir;
        if (!opts.capturesOnly && y0 === (c === 'w' ? 1 : SIZE - 2) && !b[y2 * SIZE + x0]) out.push(make(l, h, y2 * SIZE + x0, null, false));
      }
      for (const dx of [-1, 1]) {
        const x = x0 + dx;
        if (x < 0 || x >= SIZE) continue;
        const tsq = y * SIZE + x;
        const o = b[tsq];
        if (o && o[0] !== c && (o[1] !== 'K' || kingOk(l, h))) out.push(make(l, h, tsq, o, false));
        else if (!o && b[EP] === tsq) {
          const m = make(l, h, tsq, other(c) + 'P', false);
          m.epSq = tsq - dir * SIZE;
          out.push(m);
        }
      }
      return out;
    }

    const slide = !!SLIDES[kind];
    for (const [dx, dy, dt, dl] of DIRS[kind]) {
      const travel = dt !== 0 || dl !== 0;
      if (opts.spatialOnly && travel) continue;
      for (let k = 1; ; k++) {
        const x = x0 + dx * k, y = y0 + dy * k;
        if (x < 0 || x >= SIZE || y < 0 || y >= SIZE) break;
        const tl = l + dl * k, th = h + 2 * dt * k;
        const tb = travel ? board(s, tl, th) : b;
        if (!tb) break;
        const tsq = y * SIZE + x;
        const occ = tb[tsq];
        if (occ && occ[0] === c) break;
        const branch = travel && !isTip(s, tl, th);
        const legal = (!branch || canBranch) && !(occ && occ[1] === 'K' && !kingOk(tl, th));
        if (legal && (occ || !opts.capturesOnly)) out.push(make(tl, th, tsq, occ, travel));
        if (occ || !slide) break;
      }
    }
    if (kind === 'K' && !opts.spatialOnly && !opts.capturesOnly) for (const cm of castles(b, c, sq)) out.push({ ...make(l, h, cm.kingTo, null, false), castle: cm });
    return out;
  }

  // Castling on its own board: king and rook unmoved on this timeline, the squares between empty,
  // and no enemy piece on this same board attacking the king's start, path or landing square.
  function castles(b, c, sq) {
    const home = c === 'w' ? 4 : AREA - SIZE + 4;
    const rights = b[CASTLE] || '';
    if (sq !== home || SIZE !== 8) return [];
    const foe = other(c);
    const sides = [
      { flag: c === 'w' ? 'K' : 'k', rookFrom: home + 3, rookTo: home + 1, kingTo: home + 2, empty: [home + 1, home + 2], safe: [home, home + 1, home + 2] },
      { flag: c === 'w' ? 'Q' : 'q', rookFrom: home - 4, rookTo: home - 1, kingTo: home - 2, empty: [home - 1, home - 2, home - 3], safe: [home, home - 1, home - 2] },
    ];
    return sides.filter(o => rights.includes(o.flag) && b[o.rookFrom] === c + 'R'
      && o.empty.every(i => !b[i]) && o.safe.every(i => !defendedSpatially(b, i, foe)));
  }

  // Castling rights left after something leaves or lands on these squares.
  function updateRights(b, squares, piece) {
    let r = b[CASTLE] || '';
    if (piece && piece[1] === 'K') r = r.replace(piece[0] === 'w' ? /[KQ]/g : /[kq]/g, '');
    for (const sq of squares) if (CORNER_RIGHT[sq]) r = r.replace(CORNER_RIGHT[sq], '');
    b[CASTLE] = r;
  }

  function movesForTimeline(s, l, opts) {
    const b = tip(s.timelines[l]);
    const c = colorAt(lastH(s.timelines[l]));
    const out = [];
    for (let sq = 0; sq < AREA; sq++) {
      if (b[sq] && b[sq][0] === c) for (const m of genMoves(s, l, sq, opts)) out.push(m);
    }
    return out;
  }

  function hasAnyMove(s, l) {
    const b = tip(s.timelines[l]);
    const c = colorAt(lastH(s.timelines[l]));
    for (let sq = 0; sq < AREA; sq++) {
      if (b[sq] && b[sq][0] === c && genMoves(s, l, sq).length) return true;
    }
    return false;
  }

  function applyMove(s0, m) {
    const s = clone(s0);
    const c = m.piece[0];
    const foe = other(c);
    const toY = (m.to.sq / SIZE) | 0;
    let piece = m.piece;
    if (piece[1] === 'P' && toY === (c === 'w' ? SIZE - 1 : 0)) piece = c + 'Q';

    const from = own(s, m.from.l);
    const fb = tip(from).slice();
    fb[m.from.sq] = null;
    fb[EP] = null;
    let newL = null;
    if (!m.travel) {
      fb[m.to.sq] = piece;
      updateRights(fb, [m.from.sq, m.to.sq], m.piece);
      if (m.castle) {
        fb[m.castle.rookFrom] = null;
        fb[m.castle.rookTo] = c + 'R';
      }
      if (m.epSq != null) fb[m.epSq] = null;
      if (m.piece[1] === 'P' && Math.abs(m.to.sq - m.from.sq) === 2 * SIZE) fb[EP] = (m.from.sq + m.to.sq) / 2;
      from.boards.push(fb);
    } else {
      updateRights(fb, [m.from.sq], m.piece);
      const tb = board(s, m.to.l, m.to.h).slice();
      tb[m.to.sq] = piece;
      tb[EP] = null;
      updateRights(tb, [m.to.sq], null);
      from.boards.push(fb);
      if (!m.branch) {
        own(s, m.to.l).boards.push(tb);
      } else {
        newL = c === 'w' ? s.maxL + 1 : s.minL - 1;
        if (c === 'w') s.maxL = newL; else s.minL = newL;
        s.timelines[newL] = { l: newL, start: m.to.h + 1, boards: [tb], parent: { l: m.to.l, h: m.to.h }, creator: c };
        s.charges[c] -= 1;
        const before = s.charges[foe];
        if (RULES.echo) s.charges[foe] = Math.min(RULES.maxCharges, before + 1);
        s.events.push({ type: 'branch', color: c, l: newL, echo: s.charges[foe] > before });
      }
    }

    let heldWin = null;
    if (m.captured) {
      if (m.captured[1] === 'K' && m.to.h === s.turn.present) {
        s.winner = c;
        s.result = 'regicide';
      } else if (m.captured[1] === 'K') {
        // Taken on a timeline ahead of the present: the win waits until the present gets there.
        heldWin = { winner: c, l: m.travel ? m.to.l : m.from.l, h: m.to.h + 1, rec: null };
        s.held = [...s.held, heldWin];
        s.events.push({ type: 'held', color: c, l: heldWin.l, h: heldWin.h });
      } else if (m.captured[1] !== 'P' && RULES.comeback) {
        const before = s.charges[foe];
        s.charges[foe] = Math.min(RULES.maxCharges, before + 1);
        if (s.charges[foe] > before) s.events.push({ type: 'comeback', color: foe, piece: m.captured });
      }
    }
    if (piece !== m.piece) s.events.push({ type: 'promote', color: c });

    if (m.castle) s.events.push({ type: 'castle', color: c, long: m.castle.rookFrom < m.from.sq });
    const rec = { from: m.from, to: m.to, piece: m.piece, captured: m.captured, travel: m.travel, branch: m.branch, promoted: piece !== m.piece, castle: m.castle || null, epSq: m.epSq ?? null, newL, color: c };
    s.thisTurn.push(rec);
    s.log.push(rec);
    if (heldWin) heldWin.rec = rec;
    if (s.winner === c) s.decisive = rec;
    return s;
  }

  function canSubmit(s) {
    return !s.winner && pending(s).every(l => !hasAnyMove(s, l));
  }

  function submitTurn(s0) {
    const s = clone(s0);
    for (const l of pending(s)) {
      // A board with no legal move at all simply passes.
      const t = own(s, l);
      const nb = tip(t).slice();
      nb[EP] = null;
      t.boards.push(nb);
      s.events.push({ type: 'pass', color: s.turn.color, l });
    }
    s.lastTurn = s.thisTurn;
    s.thisTurn = [];
    s.turnCount++;
    startTurn(s);
    return s;
  }

  // Every way `attacker` could take a king on their next turn, given the boards as they stand.
  function kingThreats(s, attacker) {
    const out = [];
    const now = presentFor(s, attacker);
    for (const l of timelineIds(s)) {
      if (colorAt(lastH(s.timelines[l])) !== attacker) continue;
      for (const m of movesForTimeline(s, l, { ignoreCharges: true, capturesOnly: true })) {
        // `held` marks a capture ahead of the present: it wins only once the present arrives.
        if (m.captured && m.captured[1] === 'K') out.push({ ...m, held: m.to.h !== now });
      }
    }
    return out;
  }

  function score(s) {
    const sc = { w: 0, b: 0 };
    for (const l of timelineIds(s)) {
      const b = tip(s.timelines[l]);
      for (let sq = 0; sq < AREA; sq++) if (b[sq]) sc[b[sq][0]] += VALUE[b[sq][1]];
    }
    return sc;
  }

  // ---------- Rift Bot: greedy one-ply search with a threat-aware evaluation ----------

  function defendedSpatially(b, sq, c) {
    const x0 = sq % SIZE, y0 = (sq / SIZE) | 0;
    for (let i = 0; i < AREA; i++) {
      const p = b[i];
      if (!p || p[0] !== c || i === sq) continue;
      const x = i % SIZE, y = (i / SIZE) | 0;
      const dx = x0 - x, dy = y0 - y;
      const ax = Math.abs(dx), ay = Math.abs(dy);
      switch (p[1]) {
        case 'P': if (ax === 1 && dy === (c === 'w' ? 1 : -1)) return true; break;
        case 'N': if ((ax === 1 && ay === 2) || (ax === 2 && ay === 1)) return true; break;
        case 'K': if (Math.max(ax, ay) === 1) return true; break;
        default: {
          const straight = dx === 0 || dy === 0, diag = ax === ay;
          const ok = (p[1] === 'R' && straight) || (p[1] === 'B' && diag) || (p[1] === 'Q' && (straight || diag));
          if (!ok) break;
          const sx = Math.sign(dx), sy = Math.sign(dy);
          let cx = x + sx, cy = y + sy, clear = true;
          while (cx !== x0 || cy !== y0) {
            if (b[cy * SIZE + cx]) { clear = false; break; }
            cx += sx; cy += sy;
          }
          if (clear) return true;
        }
      }
    }
    return false;
  }

  // What a king taken ahead of the present is worth to the bot: nearly a win, but the opponent
  // can still win first or pull the present back.
  const HELD_WIN = 40;

  // Material, pawn advance, centralized minor pieces and spare rift charges, from `me`'s side.
  // Kings taken ahead of the present count as HELD_WIN each.
  function materialEval(s, me) {
    const foe = other(me);
    let v = 0;
    for (const l of timelineIds(s)) {
      const b = tip(s.timelines[l]);
      for (let sq = 0; sq < AREA; sq++) {
        const p = b[sq];
        if (!p) continue;
        const y = (sq / SIZE) | 0;
        let val = VALUE[p[1]];
        const x = sq % SIZE;
        if (p[1] === 'P') val += 0.1 * (p[0] === 'w' ? y - 1 : SIZE - 2 - y);
        if ((p[1] === 'N' || p[1] === 'B') && x >= 2 && x <= SIZE - 3 && y >= 2 && y <= SIZE - 3) val += 0.15;
        v += p[0] === me ? val : -val;
      }
    }
    for (const d of s.held || []) v += d.winner === me ? HELD_WIN : -HELD_WIN;
    return v + 0.8 * (s.charges[me] - s.charges[foe]);
  }

  // The most `attacker` can win with one capture from the boards where it is to move,
  // discounted when the target is defended on its own board. Infinity means a king is takeable.
  function bestCapture(s, attacker) {
    const victim = other(attacker);
    const now = presentFor(s, attacker);
    let best = 0;
    for (const l of timelineIds(s)) {
      if (colorAt(lastH(s.timelines[l])) !== attacker) continue;
      for (const m of movesForTimeline(s, l, { capturesOnly: true })) {
        if (!m.captured) continue;
        if (m.captured[1] === 'K' && m.to.h === now) return Infinity;
        let gain = m.captured[1] === 'K' ? HELD_WIN : VALUE[m.captured[1]];
        if (m.branch) gain *= 0.5;
        else if (defendedSpatially(board(s, m.to.l, m.to.h), m.to.sq, victim)) gain = Math.max(0, gain - VALUE[m.piece[1]] - 0.2);
        best = Math.max(best, gain);
      }
    }
    return best;
  }

  // Like bestCapture, but adds up the best capture on every board `attacker` moves on, since it
  // gets a move on each of them in a single turn. Infinity means a king is takeable in the present.
  function threatSum(s, attacker) {
    const victim = other(attacker);
    const now = presentFor(s, attacker);
    let total = 0;
    for (const l of timelineIds(s)) {
      if (colorAt(lastH(s.timelines[l])) !== attacker) continue;
      let best = 0;
      for (const m of movesForTimeline(s, l, { capturesOnly: true })) {
        if (!m.captured) continue;
        if (m.captured[1] === 'K' && m.to.h === now) return Infinity;
        let gain = m.captured[1] === 'K' ? HELD_WIN : VALUE[m.captured[1]];
        if (m.branch) gain *= 0.5;
        else if (defendedSpatially(board(s, m.to.l, m.to.h), m.to.sq, victim)) gain = Math.max(0, gain - VALUE[m.piece[1]] - 0.2);
        best = Math.max(best, gain);
      }
      total += best;
    }
    return total;
  }

  // Master's evaluation: every board's worst threat counts, not just the single worst one.
  function evaluateSharp(s, me) {
    if (s.winner === me) return 1e6;
    if (s.winner && s.winner !== 'draw') return -1e6;
    const t = threatSum(s, other(me));
    return t === Infinity ? materialEval(s, me) - 5e5 : materialEval(s, me) - 0.8 * t;
  }

  function evaluate(s, me) {
    if (s.winner === me) return 1e6;
    if (s.winner && s.winner !== 'draw') return -1e6;
    const v = materialEval(s, me);
    const worst = bestCapture(s, other(me));
    return worst === Infinity ? v - 5e5 : v - 0.9 * worst;
  }

  const BOT = { forkCost: 1.5, castleBonus: 0.6, optionalMargin: 1.5 };
  const moveBias = m => (m.branch ? -BOT.forkCost : 0) + (m.castle ? BOT.castleBonus : 0);

  // Greedy turn: on each required board in turn, play the move that scores best right away,
  // then take any clearly good moves on optional boards.
  // Easy plays `shallow`: it counts material but never looks at what the opponent can take back,
  // and with chance `blunder` it plays a random move instead.
  // With `prune`, moves are first sorted by a cheap material check and only the best `prune` per
  // step get the full threat-aware score; Master's search uses this to look at more turns.
  function rankMoves(cur, moves, me, prune, full) {
    if (!prune || moves.length <= prune) return moves.map(m => { const next = applyMove(cur, m); return { m, next, v: full(next) }; });
    const cheap = moves.map(m => { const next = applyMove(cur, m); return { m, next, c: next.winner === me ? 1e6 : materialEval(next, me) + moveBias(m) }; });
    cheap.sort((a, b) => b.c - a.c);
    return cheap.slice(0, prune).map(x => ({ m: x.m, next: x.next, v: full(x.next) }));
  }

  // `hardStop` (a clock time) makes the bot fall back to quick material-only choices once passed,
  // so Master's turns stay bounded in very large multiverses.
  function botMoves(s, rng, noise, blunder, shallow, prune, ev, hardStop) {
    ev = ev || evaluate;
    const rushed = () => hardStop && clock() > hardStop;
    rng = rng || Math.random;
    noise = noise == null ? 0.35 : noise;
    const me = s.turn.color;
    const moves = [];
    let cur = s;
    for (let guard = 0; guard < 64 && !cur.winner; guard++) {
      const todo = pending(cur).filter(l => hasAnyMove(cur, l));
      if (!todo.length) break;
      const scored = [];
      const full = next => (shallow || rushed() ? (next.winner === me ? 1e6 : materialEval(next, me)) : ev(next, me));
      for (const l of todo) {
        for (const r of rankMoves(cur, movesForTimeline(cur, l), me, prune, full)) {
          // Forking duplicates a whole board, so plain material sums overrate it; make the bot pay for it.
          scored.push({ m: r.m, next: r.next, sc: r.v + moveBias(r.m) + rng() * noise });
        }
      }
      let pick = scored.reduce((a, b) => (b.sc > a.sc ? b : a));
      if (blunder && rng() < blunder && pick.sc < 1e5) {
        const safe = scored.filter(x => x.sc > -1e5);
        if (safe.length) pick = safe[Math.floor(rng() * safe.length)];
      }
      moves.push(pick.m);
      cur = pick.next;
    }

    // Then the optional boards, on timelines ahead of the present, each looked at once. The bot
    // plays there only when a move clearly beats leaving the board alone, such as taking a king
    // (a held win) or material.
    const score = next => (shallow || rushed() ? (next.winner === me ? 1e6 : materialEval(next, me)) : ev(next, me));
    const optional = timelineIds(cur).filter(l => canMoveOn(cur, l) && lastH(cur.timelines[l]) !== cur.turn.present);
    for (const l of optional) {
      if (cur.winner || !canMoveOn(cur, l)) continue;
      const stay = score(cur);
      let pick = null;
      for (const r of rankMoves(cur, movesForTimeline(cur, l), me, prune, score)) {
        const sc = r.v + moveBias(r.m) + rng() * noise;
        if (!pick || sc > pick.sc) pick = { m: r.m, next: r.next, sc };
      }
      if (!pick || pick.sc < stay + BOT.optionalMargin) continue;
      moves.push(pick.m);
      cur = pick.next;
    }
    return moves;
  }

  const zero = () => 0;
  const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  // With `deep`, the bot also plays out its own greedy follow-up before judging the position.
  // Past `hardStop` (a clock time), those greedy turns fall back to quick material-only choices.
  function scoreTurn(s, seq, me, foe, deep, hardStop) {
    const greedy = t => botMoves(t, zero, 0, 0, false, 0, null, hardStop);
    let t = s;
    for (const m of seq) t = applyMove(t, m);
    if (t.winner === me) return 1e7;
    t = submitTurn(t);
    if (bestCapture(t, foe) === Infinity) return -1e6; // a king would hang: the reply takes it
    let r = t;
    for (const m of greedy(t)) r = applyMove(r, m);
    if (r.winner === foe) return -1e6;
    r = submitTurn(r);
    if (r.winner && r.winner !== 'draw') return r.winner === me ? 1e6 : -1e6;
    const chance = r.turn.color === me ? bestCapture(r, me) : 0;
    if (chance === Infinity) return 5e4;
    if (deep && r.turn.color === me) {
      let f = r;
      for (const m of greedy(r)) f = applyMove(f, m);
      if (f.winner === me) return 5e4;
      f = submitTurn(f);
      const risk = bestCapture(f, foe);
      return materialEval(f, me) - (risk === Infinity ? 20 : 0.6 * risk);
    }
    return materialEval(r, me) + 0.35 * chance;
  }

  // ---------- Master: turn search against the opponent's best replies ----------
  // A "turn" here is a whole turn: one move on every required board plus any optional ones.
  // For each of its candidate turns, Master works out the opponent's strongest replies, plays its
  // own follow-up to each, and keeps the turn whose worst case is best.

  const turnKey = t => t.map(m => `${m.from.l},${m.from.h},${m.from.sq}>${m.to.l},${m.to.h},${m.to.sq}`).join('|');

  // The side to move's first moves on its required boards, best first. Returns { win } when one
  // takes a king on the spot. Forks are ranked in their own pool so pruning never drops them all.
  function openingMoves(s, prune, ev) {
    const me = s.turn.color;
    const firsts = [];
    for (const l of pending(s).filter(l => hasAnyMove(s, l))) {
      const all = movesForTimeline(s, l);
      for (const pool of [all.filter(m => !m.branch), all.filter(m => m.branch)]) {
        for (const r of rankMoves(s, pool, me, prune && prune * 2, next => ev(next, me))) {
          if (r.next.winner === me) return { win: r.m };
          firsts.push({ m: r.m, next: r.next, v: r.v + moveBias(r.m) });
        }
      }
    }
    return { firsts: firsts.sort((a, b) => b.v - a.v) };
  }

  // The first moves of the plans worth weighing: the best openings, always including the best two
  // forks (forking pulls the present back, which can delay a win the opponent is holding ahead
  // of the present).
  function planOpenings(firsts, width) {
    const forks = firsts.filter(f => f.m.branch).slice(0, 2);
    const picks = firsts.slice(0, Math.max(1, width - forks.length));
    return [...new Set([...picks, ...forks])];
  }

  // Candidate turns for the side to move: the greedy turn, plus greedy completions of the best
  // opening moves.
  function candidateTurns(s, width, prune, ev, until, hardStop) {
    ev = ev || evaluate;
    const open = openingMoves(s, prune, ev);
    if (open.win) return [[open.win]];
    const out = [], seen = new Set();
    const add = t => { const k = turnKey(t); if (!seen.has(k)) { seen.add(k); out.push(t); } };
    add(botMoves(s, zero, 0, 0, false, prune, ev, hardStop));
    for (const f of planOpenings(open.firsts, width)) {
      if (out.length >= width || (until && clock() > until)) break;
      add([f.m, ...botMoves(f.next, zero, 0, 0, false, prune, ev, hardStop)]);
    }
    return out;
  }

  // Play a whole turn. Stops early if a move ends the game; otherwise ends the turn.
  function playTurn(s, turn) {
    let t = s;
    for (const m of turn) {
      t = applyMove(t, m);
      if (t.winner) return t;
    }
    return submitTurn(t);
  }

  // How `turn` holds up: the worst result over the opponent's strongest replies, each followed by
  // our own greedy answer.
  function worstCase(s, turn, me, foe, opts, until, hardStop) {
    const t = playTurn(s, turn);
    if (t.winner) return t.winner === me ? 1e7 : t.winner === 'draw' ? 0 : -1e7;
    if (bestCapture(t, foe) === Infinity) return -1e6; // a king would hang in the present
    let worst = Infinity;
    const ev = opts.sharp ? evaluateSharp : evaluate;
    for (const reply of candidateTurns(t, opts.replies, opts.prune, ev, until, hardStop)) {
      const r = playTurn(t, reply);
      let v;
      if (r.winner) v = r.winner === me ? 1e6 : r.winner === 'draw' ? 0 : -1e6;
      else {
        const f = playTurn(r, botMoves(r, zero, 0, 0, false, opts.prune, ev, hardStop));
        if (f.winner) v = f.winner === me ? 5e4 : f.winner === 'draw' ? 0 : -1e6;
        else {
          const risk = opts.sharp ? threatSum(f, foe) : bestCapture(f, foe);
          v = materialEval(f, me) - (risk === Infinity ? 60 : 0.6 * risk);
        }
      }
      if (v < worst) worst = v;
      if (worst <= -1e6 || (until && clock() > until)) break;
    }
    return worst;
  }

  // ---------- Custom: a turn search the player tunes ----------
  // `depth` counts whole turns: 1 judges each plan right after the bot's own turn, 2 also checks the
  // opponent's replies, 3 plans the bot's answer to those, and so on. Once the time limit passes,
  // the search stops going deeper and judges positions as they stand.

  const CUSTOM_DEFAULTS = { depth: 3, width: 12, replies: 3, followups: 1, timeMs: 8000, sharp: true, noise: 0 };

  function customSettings(o) {
    const c = { ...CUSTOM_DEFAULTS, ...(o || {}) };
    const clamp = (v, lo, hi, d) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : d);
    return {
      depth: Math.round(clamp(c.depth, 1, 6, 3)),
      width: Math.round(clamp(c.width, 1, 30, 12)),
      replies: Math.round(clamp(c.replies, 1, 8, 3)),
      followups: Math.round(clamp(c.followups, 1, 4, 1)),
      timeMs: clamp(c.timeMs, 500, 60000, 8000),
      sharp: !!c.sharp,
      noise: clamp(c.noise, 0, 3, 0),
    };
  }

  // How good a position is for `me`. If `me` is about to move, what it can take counts for it;
  // otherwise what the opponent can take counts against it.
  function leafValue(s, me, sharp) {
    if (s.winner) return s.winner === me ? 1e6 : s.winner === 'draw' ? 0 : -1e6;
    const v = materialEval(s, me);
    if (s.turn.color === me) {
      const gain = sharp ? threatSum(s, me) : bestCapture(s, me);
      return gain === Infinity ? 5e4 : v + 0.35 * gain;
    }
    const foe = other(me);
    const risk = sharp ? threatSum(s, foe) : bestCapture(s, foe);
    return risk === Infinity ? v - 5e4 : v - 0.8 * risk;
  }

  function customValue(s, me, depth, o, X) {
    if (s.winner || depth <= 0 || clock() > X.deadline) return leafValue(s, me, o.sharp);
    const mine = s.turn.color === me;
    let best = mine ? -Infinity : Infinity;
    for (const t of candidateTurns(s, mine ? o.followups : o.replies, 0, X.ev, X.deadline, X.hardStop)) {
      const c = playTurn(s, t);
      const v = c.winner ? (c.winner === me ? 1e6 : c.winner === 'draw' ? 0 : -1e6) : customValue(c, me, depth - 1, o, X);
      if (mine ? v > best : v < best) best = v;
      if (mine ? best >= 1e6 : best <= -1e6) break;
    }
    return best;
  }

  // Difficulty levels. Easy and Normal play greedily; Hard and Expert search each turn;
  // Master searches against the opponent's best replies.
  const LEVELS = {
    easy: { noise: 1.5, blunder: 0.2, shallow: true },
    normal: { noise: 0.35 },
    hard: { search: true, deep: true, width: 6, timeMs: 1500, noise: 0.3 },
    expert: { search: true, deep: true, width: 14, timeMs: 4000, noise: 0.1 },
    master: { master: true, sharp: true, rootWidth: 12, replies: 3, timeMs: 8000 },
  };

  // ---------- The searching levels, split so plans can be weighed in parallel ----------
  // `searchRoot` lists the plans worth weighing, each named by its first move (null is the plain
  // greedy turn), or returns a turn outright when there is nothing to weigh. `searchPlan` finishes
  // one plan and scores it. Plans don't depend on each other, so the page hands them to several
  // workers at once; `chooseTurn` weighs them one after another. Either way, the highest score
  // wins and ties go to the plan listed first.

  // `level` is a level name, or an object of custom search settings.
  function searchSetup(level) {
    if (level && typeof level === 'object') {
      const o = customSettings(level);
      return { kind: 'custom', o, timeMs: o.timeMs, ev: o.sharp ? evaluateSharp : evaluate };
    }
    const L = LEVELS[level] || LEVELS.normal;
    if (L.master) return { kind: 'master', o: L, timeMs: L.timeMs, ev: L.sharp ? evaluateSharp : evaluate };
    if (L.search) return { kind: 'search', o: L, timeMs: L.timeMs, ev: evaluate };
    return null;
  }

  function searchRoot(s, level) {
    const S = searchSetup(level);
    if (!S) return null;
    // Hard and Expert rank every opening without pruning, and also weigh the greedy turn itself,
    // so searching never does worse than it by the search's own judgment.
    const open = openingMoves(s, S.kind === 'search' ? 0 : S.o.prune, S.ev);
    if (open.win) return { turn: [open.win] };
    if (!open.firsts.length) return { turn: botMoves(s, zero, 0) };
    const items = S.kind === 'search'
      ? [null, ...open.firsts.slice(0, S.o.width).map(f => f.m)]
      : planOpenings(open.firsts, S.kind === 'custom' ? S.o.width : S.o.rootWidth).map(f => f.m);
    return items.length === 1 && items[0] ? { turn: completeTurn(s, items[0], S) } : { items, timeMs: S.timeMs };
  }

  // The turn a plan stands for: its first move, then greedy moves on the rest of the boards.
  function completeTurn(s, first, S, hardStop) {
    const greedy = t => botMoves(t, zero, 0, 0, false, S.o.prune, S.kind === 'search' ? null : S.ev, hardStop);
    return first ? [first, ...greedy(applyMove(s, first))] : greedy(s);
  }

  // Score one plan within `budgetMs` (the search's remaining time). Returns { turn, v }.
  function searchPlan(s, level, first, budgetMs, rng) {
    rng = rng || Math.random;
    const S = searchSetup(level);
    const me = s.turn.color, foe = other(me);
    const deadline = clock() + Math.max(0, budgetMs), hardStop = deadline + S.timeMs * 0.5;
    const turn = completeTurn(s, first, S, hardStop);
    let v;
    if (S.kind === 'search') {
      v = scoreTurn(s, turn, me, foe, S.o.deep, hardStop);
      if (first) v += moveBias(first) + (rng() - 0.5) * S.o.noise;
    } else if (S.kind === 'master') {
      v = worstCase(s, turn, me, foe, S.o, deadline, hardStop) + rng() * 1e-3;
    } else {
      const c = playTurn(s, turn);
      v = c.winner ? (c.winner === me ? 1e7 : c.winner === 'draw' ? 0 : -1e7)
        : customValue(c, me, S.o.depth - 1, S.o, { deadline, hardStop, ev: S.ev });
      v += rng() * S.o.noise;
    }
    return { turn, v };
  }

  // A plan scoring this much wins outright, so the search can stop there.
  const WINNING_PLAN = 1e7;

  function chooseTurn(s, level, rng) {
    rng = rng || Math.random;
    const start = clock();
    const root = searchRoot(s, level);
    if (!root) {
      const L = LEVELS[level] || LEVELS.normal;
      return botMoves(s, rng, L.noise, L.blunder, L.shallow);
    }
    if (root.turn) return root.turn;
    const end = start + root.timeMs;
    let best = null;
    for (const first of root.items) {
      if (best && clock() > end) break;
      const r = searchPlan(s, level, first, end - clock(), rng);
      if (!best || r.v > best.v) best = r;
      if (best.v >= WINNING_PLAN) break;
    }
    return best.turn;
  }

  // Frozen so code typed into the browser console can't swap out rules or functions.
  const deepFreeze = o => {
    for (const v of Object.values(o)) if (v && typeof v === 'object' && !Object.isFrozen(v)) deepFreeze(v);
    return Object.freeze(o);
  };
  [RULES, LEVELS, BOT, CUSTOM_DEFAULTS, VALUE].forEach(deepFreeze);
  return Object.freeze({
    SIZE, AREA, VALUE, RULES,
    colorAt, other, turnOf, lastH, tip,
    newGame, clone, timelineIds, board, isTip, present, pending, canMoveOn,
    genMoves, previewMoves, movesForTimeline, hasAnyMove, applyMove, canSubmit, submitTurn,
    kingThreats, presentFor, score, evaluate, botMoves, chooseTurn, searchRoot, searchPlan, WINNING_PLAN, LEVELS, BOT, CUSTOM_DEFAULTS, customSettings,
  });
});
