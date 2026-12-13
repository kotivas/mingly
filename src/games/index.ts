import { GameRegistry } from './plugin.js';
import { blackjack } from './blackjack/server.js';
import { tictactoe } from './tictactoe/server.js';
import { ultimo } from './ultimo/server.js';
import { durak, durakTransfer } from './durak/server.js';
import { mafia } from './mafia/server.js';
import { liarsDice } from './liars-dice/server.js';
import { telephone } from './telephone/server.js';

/** All games shipped with the platform. Add new games here. */
export function createDefaultRegistry(): GameRegistry {
  const registry = new GameRegistry();
  registry.register(tictactoe);
  registry.register(blackjack);
  registry.register(ultimo);
  registry.register(durak);
  registry.register(durakTransfer);
  registry.register(mafia);
  registry.register(liarsDice);
  registry.register(telephone);
  return registry;
}
