// A stand-in for the lobby WebSocket (/ws). It speaks the same messages as src/server/ws.ts, but the
// "server" is the Room below, running in the browser: ready up, vote, and play tic-tac-toe against Bob.
// Only tic-tac-toe has a match here; whichever game wins the vote, tic-tac-toe is played. The
// turn timer is drawn but never runs out. To preview another game's board, add its views to Room.
import { ME, OTHERS, GAMES, GROUPS } from './data.js';
import { wornNameplate } from './api.js';

const VOTE_MS = 12_000;
const TURN_MS = 30_000;
const LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];

class Room {
  constructor(send, group) {
    this.send = send;
    this.group = group;
    this.timers = new Set();
    this.version = 0;
    this.phase = 'lobby';
    this.voting = null;
    this.match = null;
    this.players = [ME, ...OTHERS].map((p) => ({
      userId: p.id, firstName: p.firstName, lastName: p.lastName ?? null, username: p.username ?? null,
      photoUrl: null, tag: p.tag ?? null, isAdmin: p.isAdmin ?? false,
      online: p.online ?? true, ready: false, inMatch: false, vote: null,
      nameplate: p.id === ME.id ? wornNameplate() : null,
    }));
  }

  later(ms, fn) {
    const id = setTimeout(() => { this.timers.delete(id); fn(); }, ms);
    this.timers.add(id);
  }

  stop() {
    for (const id of this.timers) clearTimeout(id);
    this.timers.clear();
  }

  player = (id) => this.players.find((p) => p.userId === id);

  pushState() {
    const lobbyMatch = this.phase === 'playing'
      ? { id: 'preview-match', gameId: 'tictactoe', players: [1, 2], votes: this.players.filter((p) => p.vote).map((p) => ({ userId: p.userId, gameId: p.vote })) }
      : null;
    this.send({ type: 'state', serverTime: Date.now(), watching: 2, state: { phase: this.phase, voting: this.voting, match: lobbyMatch, players: this.players } });
  }

  hello() {
    this.send({ type: 'welcome', you: ME.id });
    this.pushState();
  }

  receive(msg) {
    if (msg.type === 'ready') this.setReady(Boolean(msg.ready));
    else if (msg.type === 'vote') this.setVote(msg.game ?? null);
    else if (msg.type === 'action') this.place(msg.action);
    else if (msg.type === 'leave_match') this.finish('resign');
  }

  // Preview rule: the vote opens when you and Bob are ready; Bob follows you.
  setReady(ready) {
    if (this.phase !== 'lobby') return;
    this.player(ME.id).ready = ready;
    this.pushState();
    this.later(500, () => {
      if (this.phase !== 'lobby') return;
      this.player(2).ready = ready;
      this.pushState();
      if (ready) this.later(300, () => this.openVote());
    });
  }

  openVote() {
    if (this.phase !== 'lobby' || !this.player(ME.id).ready) return;
    this.phase = 'voting';
    for (const p of this.players) p.vote = null;
    const count = 2;
    this.voting = {
      deadline: Date.now() + VOTE_MS, durationMs: VOTE_MS, players: [1, 2],
      games: GAMES.map((g) => ({ ...g, eligible: count >= g.min && count <= g.max })),
    };
    this.pushState();
    this.later(1200, () => this.setBobVote());
    this.later(VOTE_MS, () => this.closeVote());
  }

  setBobVote() {
    if (this.phase !== 'voting') return;
    this.player(2).vote = GAMES[Math.floor(Math.random() * GAMES.length)].id;
    this.pushState();
    this.checkVotes();
  }

  setVote(game) {
    if (this.phase !== 'voting' || (game !== null && !GAMES.some((g) => g.id === game))) return;
    this.player(ME.id).vote = game;
    this.pushState();
    this.checkVotes();
  }

  checkVotes() {
    if (this.player(1).vote && this.player(2).vote) this.later(400, () => this.closeVote());
  }

  closeVote() {
    if (this.phase !== 'voting') return;
    this.phase = 'playing';
    this.voting = null;
    this.player(1).inMatch = this.player(2).inMatch = true;
    this.board = Array(9).fill(null);
    this.turn = 1; // you are X and start
    this.over = false;
    this.pushState();
    this.sendMatch();
  }

  winner() {
    const line = LINES.find(([a, b, c]) => this.board[a] && this.board[a] === this.board[b] && this.board[a] === this.board[c]);
    return line ? this.board[line[0]] : null;
  }

  sendMatch(outcome) {
    let status = this.winner() ? 'won' : this.board.every(Boolean) ? 'draw' : 'playing';
    if (this.over && status === 'playing') status = 'won'; // somebody resigned: Bob wins
    this.send({
      type: 'match',
      match: {
        id: 'preview-match', gameId: 'tictactoe', version: ++this.version, status: this.over ? 'finished' : 'active',
        players: [1, 2], seat: 0, watchers: 2, serverTime: Date.now(),
        view: { board: this.board, status, yourMark: 'X', nextPlayer: String(this.turn), winner: status !== 'won' ? null : this.winner() === 'X' ? '1' : '2' },
        turn: { active: this.over ? [] : [this.turn], deadline: this.over ? null : Date.now() + TURN_MS, timeoutMs: TURN_MS },
        ...(outcome ? { outcome } : {}),
      },
    });
  }

  place(action) {
    if (this.over || this.turn !== 1 || action?.type !== 'place' || this.board[action.cell] !== null) return;
    this.board[action.cell] = 'X';
    if (this.advance()) return;
    this.later(700, () => {
      const free = this.board.flatMap((v, i) => (v === null ? [i] : []));
      this.board[free[Math.floor(Math.random() * free.length)]] = 'O';
      if (!this.advance()) this.sendMatch();
    });
    this.sendMatch();
  }

  /** Sets the turn and ends the match when somebody has won or the board is full. */
  advance() {
    this.turn = this.turn === 1 ? 2 : 1;
    const won = this.winner();
    if (won || this.board.every(Boolean)) {
      this.finish(won === 'X' ? 'win' : won === 'O' ? 'lose' : 'draw');
      return true;
    }
    return false;
  }

  finish(result) {
    if (this.over) return;
    this.over = true;
    const group = this.group;
    const delta = result === 'win' ? 12 : result === 'draw' ? 0 : -12;
    const before = group.rating;
    group.rating += delta;
    group.gamesPlayed += 1;
    if (result === 'win') group.wins += 1;
    const place = (win) => (result === 'draw' ? 1 : win ? 1 : 2);
    this.sendMatch({
      placements: [{ userId: 1, place: place(result === 'win') }, { userId: 2, place: place(result === 'lose' || result === 'resign') }],
      ratings: [{ userId: 1, before, after: group.rating }, { userId: 2, before: 1000, after: 1000 - delta }],
    });
    this.phase = 'lobby';
    for (const p of this.players) { p.ready = false; p.inMatch = false; p.vote = null; }
    this.pushState();
  }
}

class PreviewSocket extends EventTarget {
  readyState = 0;

  constructor() {
    super();
    setTimeout(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    }, 150);
  }

  emit(message) {
    if (this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }

  send(raw) {
    if (this.readyState !== 1) return;
    const msg = JSON.parse(raw);
    if (msg.type === 'hello') {
      const group = GROUPS.find((g) => `preview-token:${g.publicId}` === msg.token) ?? GROUPS[0];
      this.room = new Room((m) => this.emit(m), group);
      this.room.hello();
    } else {
      this.room?.receive(msg);
    }
  }

  close(code = 1000) {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    this.room?.stop();
    this.dispatchEvent(new CloseEvent('close', { code }));
  }
}

/** Replace WebSocket for the app's own /ws; Vite's hot-reload socket keeps the real one. */
export function installSocket() {
  const Native = window.WebSocket;
  function PreviewWebSocket(url, protocols) {
    const own = protocols === undefined && new URL(url, location.href).pathname === '/ws';
    return own ? new PreviewSocket() : new Native(url, protocols);
  }
  Object.assign(PreviewWebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  PreviewWebSocket.prototype = Native.prototype;
  window.WebSocket = PreviewWebSocket;
}
