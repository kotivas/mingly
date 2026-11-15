import { GameRegistry } from './plugin.js';
import { tictactoe } from './tictactoe/server.js';

/** All games shipped with the platform. Add new games here. */
export function createDefaultRegistry(): GameRegistry {
  const registry = new GameRegistry();
  registry.register(tictactoe);
  return registry;
}
