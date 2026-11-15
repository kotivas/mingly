import { GameRegistry } from './plugin.js';
import { blackjack } from './blackjack/server.js';
import { tictactoe } from './tictactoe/server.js';

/** All games shipped with the platform. Add new games here. */
export function createDefaultRegistry(): GameRegistry {
  const registry = new GameRegistry();
  registry.register(tictactoe);
  registry.register(blackjack);
  return registry;
}
