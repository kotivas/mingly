// Mafia table. Game modules export `render(host, ctx)`.
// ctx: { view, canAct, send(action), name(id), avatar(id, size?), timer: { totalMs, remaining() } }
//
// What is on the table: a banner with the phase and its clock, my role (and my partners, for the
// mafia), the players as buttons, a line telling what to do now, a few buttons, the sheriff's
// notebook and the public journal. Everything secret comes from `view`: the server decides who may
// see what, and `view.moves` tells what I may do, so the client holds no rules.
//
// While the town sleeps every living player looks the same way: a role that does not act at the
// current step gets "the town sleeps", nobody's screen shows that somebody else is acting.
//
// Interaction: a tap on a player picks him at night (a second tap takes the pick back) and votes
// for him during the vote. Votes are open, everybody sees them.

import html from './mafia.html?raw';
import { parts, refs } from '../../lib/dom.js';
import { t } from '../../lib/i18n.js';

const make = parts(html);

/** The last phase stays on the screen a little longer before the result covers it. */
export const resultDelayMs = 1500;

/** How many journal lines are shown. */
const LOG_SHOWN = 6;
const ROLES = ['mafia', 'sheriff', 'doctor', 'civilian'];

/** host -> what the previous paint showed, to animate only what is new. */
const memory = new WeakMap();

function chip(text, className) {
  const node = make('chip');
  node.textContent = text;
  if (className) node.classList.add(className);
  return node;
}

function button(label, enabled, onClick, className) {
  const node = make('btn');
  node.textContent = label;
  node.disabled = !enabled;
  if (className) node.classList.add(className);
  node.addEventListener('click', onClick);
  return node;
}

// --- Texts ----------------------------------------------------------------------------------

function titleOf(view) {
  if (view.phase === 'finished') return t(`mf.win.${view.winner ?? 'draw'}`);
  if (view.phase === 'intro') return t('mf.intro');
  if (view.phase === 'night') return t('mf.night', { n: view.day });
  return t('mf.day', { n: view.day });
}

function subOf(view) {
  if (view.phase === 'finished') return t('mf.over', { n: view.day });
  if (view.phase === 'intro') return t('mf.introSub');
  if (view.phase === 'night') return t(`mf.step.${view.step}`);
  return t(view.phase === 'vote' ? 'mf.voting' : 'mf.talk');
}

function lineOf(view, ctx) {
  const me = view.you === null ? null : view.seats[view.you];
  if (view.phase === 'finished') return t(`mf.win.${view.winner ?? 'draw'}`);
  if (me && me.status !== 'alive') return t('mf.line.out');
  const moves = ctx.canAct ? view.moves : null;
  if (view.phase === 'intro') return t('mf.line.intro');
  if (view.phase === 'night') {
    if (moves?.night) return t(`mf.line.${moves.night.step}`);
    return t(view.you === null ? 'mf.line.watch' : 'mf.line.sleep');
  }
  if (view.phase === 'day') return t('mf.line.talk');
  if (moves?.vote) return t(me && me.vote !== null ? 'mf.line.voted' : 'mf.line.vote');
  return t('mf.line.watch');
}

function logText(entry, name, view) {
  const who = entry.seat === null ? '' : name(view.seats[entry.seat].id);
  if (entry.kind === 'night') return entry.seat === null ? t('mf.log.nightNone', { day: entry.day }) : t('mf.log.night', { day: entry.day, name: who });
  if (entry.kind === 'exec') return entry.seat === null ? t('mf.log.execNone', { day: entry.day }) : t('mf.log.exec', { day: entry.day, name: who });
  return t('mf.log.left', { name: who });
}

// --- Clock ------------------------------------------------------------------------------------

// A bar that drains over the phase. Phases differ in length, so the total is the phase's own
// (`view.phaseMs`); a negative delay starts the animation at the right point after a repaint.
function paintClock(r, view, timer) {
  const total = view.phaseMs;
  const left = timer?.remaining?.() ?? null;
  if (view.phase === 'finished' || !total || left === null) {
    r.clock.classList.add('idle');
    return;
  }
  r.clockFill.style.setProperty('--ring-ms', `${total}ms`);
  r.clockFill.style.setProperty('--ring-delay', `${Math.min(0, left - total)}ms`);
}

// --- Players ----------------------------------------------------------------------------------

function tagOf(view, seat, i) {
  if (view.phase === 'finished' && seat.role) return { text: t(`mf.role.${seat.role}`), kind: seat.role };
  const check = view.checks.find((c) => c.target === i);
  if (check) return { text: t(check.mafia ? 'mf.tag.mafia' : 'mf.tag.clean'), kind: check.mafia ? 'mafia' : 'clean' };
  if (view.role === 'mafia' && seat.role === 'mafia' && i !== view.you) return { text: t('mf.tag.partner'), kind: 'partner' };
  if (seat.status === 'dead') return { text: t('mf.status.dead'), kind: 'out' };
  if (seat.status === 'left') return { text: t('mf.status.left'), kind: 'out' };
  return { text: '', kind: '' };
}

function seatNode(view, ctx, i, memo, first) {
  const seat = view.seats[i];
  const node = make('seat');
  const r = refs(node);
  r.avatar.replaceWith(ctx.avatar(seat.id, 'sm'));
  r.name.textContent = ctx.name(seat.id);
  node.setAttribute('aria-label', ctx.name(seat.id));

  const out = seat.status !== 'alive';
  node.classList.toggle('dead', seat.status === 'dead');
  node.classList.toggle('left', seat.status === 'left');
  if (i === view.you) node.classList.add('me');
  if (!first && memo.status[i] === 'alive' && out) node.classList.add('mf-fall');

  const tag = tagOf(view, seat, i);
  r.tag.textContent = tag.text;
  if (tag.kind) node.classList.add(`tag-${tag.kind}`);

  // Open voting: who voted for whom, and how many votes each one has.
  const received = view.seats.filter((s) => s.vote === i).length;
  r.votes.textContent = received > 0 ? String(received) : '';
  if (received > 0) r.votes.setAttribute('aria-label', t('mf.votes', { n: received }));
  if (seat.vote !== null) r.arrow.textContent = seat.vote < 0 ? t('mf.abstained') : `→ ${ctx.name(view.seats[seat.vote].id)}`;
  if (!first && memo.votes[i] !== received) r.votes.classList.add('mf-bump');

  // Night: my pick, and what my partners picked (for the mafia only).
  if (view.myPick === i) node.classList.add('pick');
  const aimed = view.matePicks.filter((p) => p.pick === i).length;
  if (aimed > 0) node.classList.add('aimed');

  // Whom I may pick or vote for.
  const moves = ctx.canAct ? view.moves : null;
  const nightOk = moves?.night?.targets.includes(i) ?? false;
  const voteOk = moves?.vote?.targets.includes(i) ?? false;
  node.disabled = !(nightOk || voteOk);
  if (!node.disabled) node.classList.add('selectable');
  if (voteOk && view.seats[view.you]?.vote === i) node.classList.add('pick');
  node.addEventListener('click', () => {
    if (nightOk) ctx.send({ type: 'night', target: view.myPick === i ? null : i });
    else if (voteOk) ctx.send({ type: 'vote', target: i });
  });
  return node;
}

// --- Entry ------------------------------------------------------------------------------------

export function render(host, ctx) {
  const { view, timer, name } = ctx;
  const prev = memory.get(host);
  // The first paint (a reconnect) animates nothing; a new match on the same host starts afresh.
  const first = !prev || view.day < prev.day || (prev.finished && view.phase !== 'finished');
  const memo = first ? { status: view.seats.map((s) => s.status), votes: view.seats.map(() => 0), log: view.log.length, phase: '', step: '' } : prev;

  const board = make('board');
  const r = refs(board);
  host.className = 'board mf-table';
  host.dataset.phase = view.phase;

  r.title.textContent = titleOf(view);
  r.sub.textContent = subOf(view);
  if (!first && (memo.phase !== view.phase || memo.step !== (view.step ?? ''))) r.head.classList.add('mf-flip');
  paintClock(r, view, timer);

  // My role. A spectator has none; everybody sees what the table is made of.
  if (view.role) {
    r.role.hidden = false;
    r.role.dataset.role = view.role;
    r.roleName.textContent = t('mf.you', { role: t(`mf.role.${view.role}`) });
    r.roleHint.textContent = t(`mf.hint.${view.role}`);
    if (view.role === 'mafia') {
      const mates = view.seats.map((s, i) => (s.role === 'mafia' && i !== view.you ? ctx.name(s.id) : null)).filter(Boolean);
      r.mates.textContent = mates.length ? t('mf.partners', { names: mates.join(', ') }) : t('mf.alone');
    }
  }
  for (const role of ROLES) if (view.composition[role] > 0) r.comp.append(chip(t('mf.compChip', { role: t(`mf.role.${role}`), n: view.composition[role] })));

  r.line.textContent = lineOf(view, ctx);
  view.seats.forEach((_, i) => r.grid.append(seatNode(view, ctx, i, memo, first)));

  // Buttons: abstain while voting, take the pick back at night.
  const moves = ctx.canAct ? view.moves : null;
  if (moves?.vote) {
    r.actions.hidden = false;
    const mine = view.seats[view.you]?.vote;
    r.actions.append(button(t('mf.abstain'), mine !== -1, () => ctx.send({ type: 'vote', target: null })));
  } else if (moves?.night) {
    r.actions.hidden = false;
    r.actions.append(button(t('mf.clear'), view.myPick !== null, () => ctx.send({ type: 'night', target: null })));
    if (view.role === 'doctor' && view.lastHeal !== null) {
      const note = make('noterow');
      note.textContent = t('mf.lastHeal', { name: name(view.seats[view.lastHeal].id) });
      r.actions.append(note);
    }
  }

  // The sheriff's notebook.
  if (view.checks.length > 0) {
    r.notes.hidden = false;
    for (const c of view.checks) {
      const row = make('noterow');
      row.textContent = t(c.mafia ? 'mf.check.mafia' : 'mf.check.clean', { name: name(view.seats[c.target].id), day: c.day });
      r.noteRows.append(row);
    }
  }

  // The journal, newest first.
  const shown = view.log.slice(-LOG_SHOWN).reverse();
  shown.forEach((entry, k) => {
    const row = make('logrow');
    row.textContent = logText(entry, name, view);
    if (!first && view.log.length - k > memo.log) row.classList.add('mf-new');
    r.log.append(row);
  });

  memory.set(host, {
    day: view.day,
    finished: view.phase === 'finished',
    phase: view.phase,
    step: view.step ?? '',
    status: view.seats.map((s) => s.status),
    votes: view.seats.map((_, i) => view.seats.filter((s) => s.vote === i).length),
    log: view.log.length,
  });
  host.replaceChildren(board);
}
