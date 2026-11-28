// What the French-suited card games (blackjack, durak) share: the suit symbols in the order of their
// server-side numbering (spades, hearts, diamonds, clubs) and their colour.

export const SUITS = ['♠', '♥', '♦', '♣'];

/** Hearts and diamonds. */
export const isRedSuit = (suit) => suit === 1 || suit === 2;
