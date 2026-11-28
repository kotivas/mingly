// Client renderers per game id. Each module exports `render(host, ctx)` and may export
// `resultDelayMs`; see games/tictactoe/tictactoe.js for the smallest one. To add a game: create
// games/<id>/<id>.js, <id>.html and <id>.css, import the module and the css here and add the module to GAMES.

import * as tictactoe from './tictactoe/tictactoe.js';
import * as blackjack from './blackjack/blackjack.js';
import * as ultimo from './ultimo/ultimo.js';
import * as durak from './durak/durak.js';
import * as mafia from './mafia/mafia.js';

import './tictactoe/tictactoe.css';
import './blackjack/blackjack.css';
import './ultimo/ultimo.css';
import './durak/durak.css';
import './mafia/mafia.css';

export const GAMES = { tictactoe, blackjack, ultimo, durak, 'durak-transfer': durak, mafia };
