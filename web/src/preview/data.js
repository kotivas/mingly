// Demo data for Preview Mode. Nothing here is real.

export const ME = { id: 1, firstName: 'Alex', lastName: 'Morgan', username: 'alex_m', photoUrl: null };

/** The other people in the demo room. Bob is the one who plays against you. */
export const OTHERS = [
  { id: 2, firstName: 'Bob', lastName: 'Stone', username: 'bob', online: true, isAdmin: false, tag: null },
  { id: 3, firstName: 'Carol', lastName: null, username: null, online: true, isAdmin: false, tag: 'designer' },
  { id: 4, firstName: 'Dave', lastName: 'Kim', username: 'dave_k', online: false, isAdmin: false, tag: null },
  { id: 5, firstName: 'Eve', lastName: 'Lopez', username: 'eve', online: true, isAdmin: true, tag: null },
];

/** Your numbers per group; a finished preview match changes them, so the rating animation can be seen. */
export const GROUPS = [
  { publicId: 'preview-friends', title: 'Friends', memberCount: 5, rating: 1042, rank: 2, gamesPlayed: 12, wins: 7 },
  { publicId: 'preview-work', title: 'Work chat', memberCount: 18, rating: 1130, rank: 1, gamesPlayed: 31, wins: 20 },
  { publicId: 'preview-new', title: 'Board game night', memberCount: 4, rating: 1000, rank: 3, gamesPlayed: 0, wins: 0 },
];

export const groupById = (publicId) => GROUPS.find((g) => g.publicId === publicId) ?? GROUPS[0];

/** The same four games as the server; availability does not matter in the preview. */
export const GAMES = [
  { id: 'tictactoe', title: 'Tic-tac-toe', min: 2, max: 2 },
  { id: 'blackjack', title: 'Blackjack', min: 2, max: 5 },
  { id: 'ultimo', title: 'Ultimo', min: 2, max: 10 },
  { id: 'durak', title: 'Durak', min: 2, max: 6 },
  { id: 'liars-dice', title: "Liar's Dice", min: 2, max: 6 },
  { id: 'telephone', title: 'Telephone', min: 3, max: 8 },
  { id: 'durak-transfer', title: 'Transfer Durak', min: 2, max: 6 },
];

/** A little picture for a group, so that avatars with a photo can be seen as well. */
export function groupPhoto(url) {
  const hue = [...url].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="hsl(${hue} 55% 52%)"/>` +
    `<circle cx="32" cy="25" r="11" fill="rgba(255,255,255,.75)"/><rect x="13" y="41" width="38" height="30" rx="15" fill="rgba(255,255,255,.75)"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
