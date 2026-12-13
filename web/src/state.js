// Client state shared by the screens. One object, so that any module can read and change it.

export const state = {
  hub: null, // personal data for the profile tab
  owner: false, // the platform owner: the Style tab is shown to this user only
  tab: 'profile',
  group: null, // { publicId, title } once a room is opened
  openToken: 0, // invalidates an open that was superseded by another one

  session: null,
  profile: null, // the user's profile in the open group
  leaders: null,
  leaderId: null, // user id of the group's top player, once someone has played
  me: null,
  lobby: null,
  match: null,
  dismissedMatchId: null, // match whose result screen the player closed
  voteView: null, // the last vote seen: it stays on screen while the chosen game is shown
  reveal: null, // { gameId, timer, safety, elapsed, painted } while the chosen game is shown
  clockSkew: 0, // server clock minus local clock
  confirmResign: false,
  wasMyTurn: false,
  // How many people connected to the room are watching the match (set by the server).
  watchers: 0,
  toastTimer: null,

  socket: null,
  retry: 0,
  reconnectTimer: null,
  relogins: 0,

  ratingShown: null,
  ratingAnimation: 0,
  endTimer: 0,
  endNode: null, // the full-screen result message while it is on screen
  endMatchId: null, // match whose result message was already scheduled or shown
};

export const names = new Map();
/** Photo urls by user id, filled together with `names`; the game boards draw avatars from here. */
export const photos = new Map();

/** Shell elements: the three views, the Ready bar and its button, the tab bar. */
export const ui = {};
/** Elements of the open group's room (lobby, vote and match screens). */
export const g = {};
export const scrolls = { profile: 0, group: 0, games: 0, style: 0, settings: 0 };
