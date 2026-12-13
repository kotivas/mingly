// Telephone table. Game modules export `render(host, ctx)`. Markup: telephone.html.
// ctx: { view, canAct, send(action), name(id), avatar(id), timer: { totalMs, remaining() } }
//
// Write phase: the previous entry of my chain (a phrase or a drawing), and below it a text box or a drawing
// pad, depending on the step. Reveal: every chain, entry by entry, with a vote button on each entry.
//
// The host is rebuilt on every paint, but the half-drawn picture and the half-typed phrase must survive
// other players handing in, so the compose block (input or pad) is kept per host and step and moved into
// each new paint instead of being recreated.

import html from './telephone.html?raw';
import { parts, refs, reduceMotion } from '../../lib/dom.js';
import { t } from '../../lib/i18n.js';

const make = parts(html);

/** Drawing limits; they mirror src/games/telephone/server.ts. */
const GRID = 255;
const MAX_STROKES = 120;
const MAX_POINTS = 1200;
const COLORS = ['#1c1c1e', '#d70015', '#ff9500', '#ffcc00', '#34c759', '#0a84ff', '#af52de', '#8e5a2b'];
/** Brush size (slider step 0..15) in grid units; mirrors WIDTHS in the server module. */
const brush = (w) => 2 + w * 1.6;
/** A new point is added only when the finger moved this far (grid units), which keeps drawings small. */
const MIN_STEP = 3;
const MAX_TEXT = 60;

/** The result screen waits so that the final votes can be seen. */
export const resultDelayMs = 2500;

/** host -> { key, node, strokes?, ... } the compose block of the current step. */
const composers = new WeakMap();

// --- Drawing ---------------------------------------------------------------

export function paintStrokes(canvas, strokes) {
  const g = canvas.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.lineCap = 'round';
  g.lineJoin = 'round';
  for (const s of strokes) {
    g.strokeStyle = COLORS[s.c] ?? COLORS[0];
    g.fillStyle = g.strokeStyle;
    g.lineWidth = brush(s.w);
    const p = s.p;
    if (p.length === 4 && p[0] === p[2] && p[1] === p[3]) {
      g.beginPath();
      g.arc(p[0], p[1], g.lineWidth / 2, 0, Math.PI * 2);
      g.fill();
      continue;
    }
    g.beginPath();
    g.moveTo(p[0], p[1]);
    for (let i = 2; i < p.length; i += 2) g.lineTo(p[i], p[i + 1]);
    g.stroke();
  }
}

const pointCount = (strokes) => strokes.reduce((n, s) => n + s.p.length / 2, 0);

function padNode(send) {
  const node = make('pad');
  const r = refs(node);
  const state = { strokes: [], color: 0, width: 4, drawing: null };
  const canvas = r.canvas;

  const redraw = () => paintStrokes(canvas, state.strokes);
  const toGrid = (e) => {
    const box = canvas.getBoundingClientRect();
    const x = Math.round(((e.clientX - box.left) / box.width) * GRID);
    const y = Math.round(((e.clientY - box.top) / box.height) * GRID);
    return [Math.min(GRID, Math.max(0, x)), Math.min(GRID, Math.max(0, y))];
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (state.strokes.length >= MAX_STROKES || pointCount(state.strokes) >= MAX_POINTS - 2) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const [x, y] = toGrid(e);
    state.drawing = { c: state.color, w: state.width, p: [x, y, x, y] };
    state.strokes.push(state.drawing);
    redraw();
  });
  canvas.addEventListener('pointermove', (e) => {
    const d = state.drawing;
    if (!d) return;
    e.preventDefault();
    const [x, y] = toGrid(e);
    const n = d.p.length;
    if (Math.hypot(x - d.p[n - 2], y - d.p[n - 1]) < MIN_STEP) return;
    if (pointCount(state.strokes) >= MAX_POINTS) return;
    // The first move turns the tap dot into a line.
    if (n === 4 && d.p[0] === d.p[2] && d.p[1] === d.p[3]) d.p.length = 2;
    d.p.push(x, y);
    redraw();
  });
  const end = () => {
    const d = state.drawing;
    state.drawing = null;
    // A stroke that never moved after the dot was replaced still needs two points.
    if (d && d.p.length === 2) d.p.push(d.p[0], d.p[1]);
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);

  for (let i = 0; i < COLORS.length; i++) {
    const sw = make('swatch');
    sw.style.background = COLORS[i];
    sw.setAttribute('aria-label', String(i + 1));
    sw.addEventListener('click', () => {
      state.color = i;
      mark();
    });
    r.colors.append(sw);
  }
  const showSize = () => {
    // The dot is drawn at the size of the stroke as the canvas shows it.
    const px = (brush(state.width) / GRID) * canvas.getBoundingClientRect().width;
    r.dot.style.setProperty('--d', `${Math.max(4, px || brush(state.width))}px`);
  };
  r.size.addEventListener('input', () => {
    state.width = Number(r.size.value);
    showSize();
  });
  requestAnimationFrame(showSize);
  const mark = () => {
    [...r.colors.children].forEach((c, i) => c.classList.toggle('on', i === state.color));
    r.dot.style.setProperty('--c', COLORS[state.color]);
  };
  mark();

  r.undo.addEventListener('click', () => {
    state.strokes.pop();
    redraw();
  });
  r.clear.addEventListener('click', () => {
    state.strokes.length = 0;
    redraw();
  });
  r.send.addEventListener('click', () => {
    r.send.disabled = true;
    send({ type: 'draw', strokes: state.strokes.map((s) => ({ c: s.c, w: s.w, p: [...s.p] })) });
  });
  redraw();
  return node;
}

function textNode(step, send) {
  const node = make('text-box');
  const r = refs(node);
  r.input.maxLength = MAX_TEXT;
  r.input.placeholder = step === 0 ? t('tp.phraseHint') : t('tp.describeHint');
  const submit = () => {
    const text = r.input.value.trim();
    if (!text) return;
    r.send.disabled = true;
    send({ type: 'text', text });
  };
  r.send.addEventListener('click', submit);
  r.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  });
  return node;
}

// --- Views -------------------------------------------------------------------

function entryBody(entry) {
  if (entry.auto) {
    const n = make('phrase');
    n.classList.add('blank');
    n.textContent = t('tp.blank');
    return n;
  }
  if (entry.kind === 'text') {
    const n = make('phrase');
    n.textContent = entry.text;
    return n;
  }
  const canvas = make('canvas-ro');
  paintStrokes(canvas, entry.strokes);
  return canvas;
}

function writeScreen(host, ctx) {
  const { view, send } = ctx;
  const nodes = [];
  const head = make('head');
  const hr = refs(head);
  hr.step.textContent = t('tp.step', { n: view.step + 1, total: view.steps });
  hr.task.textContent = view.step === 0 ? t('tp.task.phrase') : view.kind === 'draw' ? t('tp.task.draw') : t('tp.task.describe');
  const live = view.seats.filter((s) => !s.left);
  hr.count.textContent = `${live.filter((s) => s.done).length}/${live.length}`;
  hr.count.setAttribute('aria-label', t('tp.ready'));
  nodes.push(head);

  if (view.you === null) {
    const w = make('waiting');
    w.textContent = t('game.spectating');
    return [...nodes, w];
  }

  // The previous entry is anonymous: only the content is shown, never who made it.
  if (view.prompt) {
    const p = make('prompt');
    refs(p).body.replaceWith(entryBody(view.prompt));
    nodes.push(p);
  }

  if (view.submitted) {
    composers.delete(host);
    const w = make('waiting');
    w.textContent = t('tp.waiting');
    nodes.push(w);
  } else {
    const key = `${view.step}|${view.kind}`;
    let c = composers.get(host);
    if (!c || c.key !== key) {
      c = { key, node: view.kind === 'draw' ? padNode(send) : textNode(view.step, send) };
      composers.set(host, c);
    }
    nodes.push(c.node);
  }
  return nodes;
}

// --- Reveal ------------------------------------------------------------------

/** How long each entry stays alone on screen before the next one drops in. */
const TEXT_MS = 1500;
const DRAW_MS = 2200;

/** host -> { start, all, shown, timer, ctx } of the reveal being played. */
const reveals = new WeakMap();

/** Every entry in the order it is shown: chain by chain, step by step. */
function sequence(chains) {
  const items = [];
  chains.forEach((chain, c) => chain.forEach((entry, s) => entry && items.push({ c, s, entry })));
  return items;
}

/** When (ms after the start) each item appears. */
function schedule(items) {
  let at = 0;
  return items.map((item) => {
    const when = at;
    at += item.entry.kind === 'draw' ? DRAW_MS : TEXT_MS;
    return when;
  });
}

function revealScreen(host, ctx) {
  const { view, send } = ctx;
  const finished = view.phase === 'finished';
  const items = sequence(view.chains);
  const times = schedule(items);

  let play = reveals.get(host);
  if (!play) {
    play = { start: Date.now(), all: false, shown: 0, timer: 0, ctx };
    reveals.set(host, play);
  }
  play.ctx = ctx;
  clearTimeout(play.timer);

  const elapsed = Date.now() - play.start;
  const count = finished || play.all ? items.length : Math.max(1, times.filter((at) => at <= elapsed).length);
  const before = play.shown;
  play.shown = count;
  if (count < items.length) {
    play.timer = setTimeout(() => host.isConnected && render(host, play.ctx), (times[count] ?? 0) - elapsed + 20);
  }

  const nodes = [];
  const head = make('head');
  const hr = refs(head);
  hr.step.textContent = finished ? t('tp.over') : t('tp.reveal');
  hr.task.textContent = finished ? '' : view.submitted ? t('tp.waiting') : t('tp.voteHint');
  hr.count.remove();
  nodes.push(head);

  if (finished && view.tally) {
    const w = make('waiting');
    w.classList.add('chips');
    for (const s of view.seats) {
      const chip = make('chip');
      chip.textContent = `${ctx.name(s.id)} · ${view.tally[s.id] ?? 0} ★`;
      w.append(chip);
    }
    nodes.push(w);
  } else if (view.you !== null && !view.submitted) {
    const row = make('actions');
    if (count < items.length) {
      const all = make('show-all');
      all.textContent = t('tp.showAll');
      all.addEventListener('click', () => {
        play.all = true;
        render(host, play.ctx);
      });
      row.append(all);
    }
    const skip = make('skip');
    skip.textContent = t('tp.skip');
    skip.addEventListener('click', () => send({ type: 'skip' }));
    row.append(skip);
    nodes.push(row);
  }

  const chainNodes = new Map();
  let newest = null;
  items.slice(0, count).forEach(({ c, s, entry }, i) => {
    let chain = chainNodes.get(c);
    if (!chain) {
      chain = make('chain');
      const cr = refs(chain);
      const first = view.chains[c].find(Boolean);
      cr.title.textContent = finished && first?.by ? t('tp.chainOf', { name: ctx.name(first.by) }) : t('tp.chainN', { n: c + 1 });
      chain.entries = cr.entries;
      chainNodes.set(c, chain);
      nodes.push(chain);
    }
    const e = make('entry');
    const er = refs(e);
    er.by.textContent = finished && entry.by ? ctx.name(entry.by) : t('tp.stepN', { n: s + 1 });
    er.body.replaceWith(entryBody(entry));
    const mine = view.myVote && view.myVote.chain === c && view.myVote.step === s;
    const canVote = view.you !== null && !view.submitted && !finished && !entry.auto && !entry.mine;
    if (!canVote && !mine) er.vote.remove();
    else {
      er.vote.textContent = mine ? '★' : '☆';
      er.vote.disabled = !canVote;
      er.vote.setAttribute('aria-label', t('tp.vote'));
      er.vote.classList.toggle('on', Boolean(mine));
      er.vote.addEventListener('click', () => send({ type: 'vote', chain: c, step: s }));
    }
    if (i >= before && !reduceMotion() && !finished) {
      e.classList.add('enter');
      newest = e;
    }
    chain.entries.append(e);
  });

  // Keep the entry that has just dropped in on screen.
  if (newest) {
    setTimeout(() => {
      const box = newest.getBoundingClientRect();
      if (box.bottom > window.innerHeight - 100) window.scrollBy({ top: box.bottom - window.innerHeight + 120, behavior: 'smooth' });
    }, 60);
  }
  return nodes;
}

export function render(host, ctx) {
  const { view } = ctx;
  host.classList.add('tp-table');
  let nodes;
  if (view.phase === 'write') {
    const play = reveals.get(host);
    if (play) clearTimeout(play.timer);
    reveals.delete(host);
    nodes = writeScreen(host, ctx);
  } else {
    composers.delete(host);
    nodes = revealScreen(host, ctx);
  }
  host.replaceChildren(...nodes);
}
