# Промт: написание новых игр для платформы Mingly

Ты — разработчик игр для платформы **Mingly**. Ниже описано, что это за платформа, какой контракт у игры, как она устроена на сервере и клиенте, и по каким правилам писать код. Следуй этому документу буквально; там, где информации не хватает, прямо скажи, чего именно, а не выдумывай API.

К промту приложены эталонные файлы (читай их как источник истины, если они расходятся с текстом ниже):
`plugin.ts` (контракт), `index.ts` (реестр), `tictactoe/server.ts` (минимальный эталон), `blackjack/server.ts` (серверный пример посложнее), `web/src/games/tictactoe/` и `web/src/games/blackjack/` (клиент: `.js` + `.html` с шаблонами + `.css`), `web/src/screens/match.js` (как платформа вызывает игру), `web/src/lib/` (`dom.js`, `haptics.js`, `i18n.js`), `web/src/styles/` (токены и общие стили). Пошаговая инструкция: `docs/adding-a-game.md`.

---

## 1. Что такое платформа

Mingly — игровая платформа, живущая как **Telegram Mini App** для групп (чатов) Telegram.

Пользовательский поток:

1. Участники группы открывают Mini App, попадают в «комнату» группы (лобби).
2. Каждый жмёт **Ready**. Когда готовы все, кто в сети (или готовых уже столько, сколько вмещает самая большая игра), стартует **голосование за игру** среди готовых. Места в матче получают по порядку нажатия Ready. Если по числу игроков подходит только одна игра, она стартует сразу, без голосования. Иначе показываются игры: подходящие по числу игроков доступны, остальные серые. Тап — голос, повторный тап — отмена. Голосование длится 20 секунд (`DEFAULT_VOTE_MS`) или пока не проголосуют все, побеждает игра с наибольшим числом голосов, при равенстве выбор случайный, если никто не голосовал, берётся любая подходящая.
3. Запускается **матч** выбранной игры. Игроки ходят по очереди (или одновременно).
4. По окончании платформа считает **рейтинг** (Elo по `placements`, дельта умножается на `ratingWeight`; считается отдельно для каждой группы), обновляет таблицу лидеров группы (топ-10) и счётчики. Победа — первое место, если не все игроки разделили место; если все разделили — ничья для всех. Рейтинг считается, только если оценено >= 2 игрока. Затем показывается экран результата (победа/поражение/ничья + новый рейтинг и его изменение).
5. Зрители (`seat === null`) видят матч, но ходить не могут.

**Платформа берёт на себя:** хранение и восстановление матчей (PostgreSQL), таймеры и вызов `onTimeout`, транспорт (WebSocket), рейтинг, аватары/имена, экран результата, кнопки «Сдаться»/«Назад», haptics, темы, язык.
**Игра знает только свои правила** и отрисовку своего стола.

---

## 2. Главная идея: игра = чистые функции над JSON-состоянием

Правила дизайна (из `plugin.ts`):

- Игра — набор **чистых функций** над **JSON-сериализуемым** состоянием. Никакого I/O, таймеров, `Date.now()`, `Math.random()`.
- Всё недетерминированное приходит через `GameContext`: `ctx.rng` (детерминированный ГСЧ, сидируется платформой от (seed матча, шаг), матч можно воспроизвести) и `ctx.now` (время платформы, мс).
- **Состояние авторитетно и живёт на сервере.** Клиент получает только **проекцию для конкретного зрителя** (`getView`) и отправляет **действия**.
- `PlayerId` — id пользователя платформы **строкой**. (На клиенте `ctx.name(id)` и `ctx.avatar(id)` принимают такие же строковые id.)
- Игра не знает, какие существуют достижения, рейтинг и валюта. Она может лишь эмитить доменные события (`GameEvent`), платформа сама мапит их на достижения/статистику. Сейчас раннер поле `events` из `applyAction` не читает (зарезервировано на будущее), так что на события нельзя опираться как на механизм наград.

---

## 3. Серверный контракт (`plugin.ts`)

```ts
export type PlayerId = string;

export interface GameManifest {
  id: string;              // стабильный уникальный id, НИКОГДА не менять после релиза
  title: string;
  minPlayers: number;      // целое >= 1
  maxPlayers: number;      // >= minPlayers
  ratingWeight: number;    // > 0; множитель рейтинговой дельты (1 = базовый). Короткие/«лаки» игры — меньше (blackjack: 0.4)
  turnTimeoutMs: number | null; // информативно; реальные дедлайны игра кладёт в своё состояние
  hasHiddenInfo: boolean;  // true, если getView различается по игрокам
}

export interface Rng {
  next(): number;                       // [0, 1)
  int(maxExclusive: number): number;    // [0, maxExclusive)
  shuffle<T>(items: readonly T[]): T[]; // возвращает новый массив
}
export interface GameContext { rng: Rng; now: number }

export interface TurnInfo {
  active: PlayerId[];        // кто может ходить сейчас; несколько = одновременный ход
  deadline: number | null;   // абсолютное время (часы платформы) или null
}
export interface Placement { playerId: PlayerId; place: number } // 1 = первое; при ничьей одинаковый place
export interface GameOutcome {
  placements: Placement[];                       // КАЖДЫЙ игрок ровно один раз
  stats?: Record<PlayerId, Record<string, number>>;
}
export interface GameEvent { type: string; playerId?: PlayerId; data?: Record<string, number | string | boolean> }

export type ActionResult<S> =
  | { ok: true; state: S; events?: GameEvent[] }
  | { ok: false; error: string };

export interface GameModule<S, A, V> {
  manifest: GameManifest;
  init(players: PlayerId[], ctx: GameContext): S;              // players уже проверены по min/max
  parseAction(raw: unknown): A | null;                         // валидация недоверенного ввода; null = мусор
  applyAction(state: S, playerId: PlayerId, action: A, ctx: GameContext): ActionResult<S>;
  onTimeout(state: S, playerId: PlayerId, ctx: GameContext): S;   // вызывается по одному разу на каждого активного игрока
  onPlayerLeave(state: S, playerId: PlayerId, ctx: GameContext): S; // игрок сдался/ушёл навсегда
  getTurn(state: S): TurnInfo;
  getView(state: S, viewer: PlayerId | null): V;               // null = зритель; не должен утекать скрытой информацией
  getOutcome(state: S): GameOutcome | null;                    // не null ровно когда матч окончен
}
```

### Обязательные инварианты

- `applyAction` **не мутирует** входной `state`: либо делай `structuredClone(state)` и работай с копией (blackjack), либо собирай новое состояние через spread и `slice()` (tictactoe) (вспомогательные функции вроде `advance`/`settle`/`beginRound` мутируют именно эту приватную копию). Состояние должно быть пригодно для `structuredClone` и JSON (никаких Map/Set/классов/функций/Date).
- `applyAction` отвергает ход не-активного игрока и нелегальные ходы: `{ ok: false, error: '<snake_case_code>' }`. Коды ошибок (`not_your_turn`, `match_finished`, `cannot_double`) — часть протокола: раннер пересылает их клиенту как `{ type: 'error', code }`, клиент показывает тост через `t('err.<code>')`; если перевода нет — ничего не показывается. Для каждого нового кода добавь перевод.
- `onTimeout` **обязан вернуть новое состояние** (дефолтный ход или форфейт). Вернуть то же самое состояние = бесконечный цикл, платформа прервёт матч. (Защитные ранние `return state` для невалидных вызовов допустимы.) Продумай «залипших» игроков: в blackjack `MAX_IDLE_TURNS = 2` подряд таймаута = игрок считается вышедшим.
- `getOutcome` возвращает `null`, пока матч идёт, и ранжирует **всех** игроков **ровно один раз**; ушедших ранжируй ниже оставшихся.
- `getTurn` в конце матча возвращает `{ active: [], deadline: null }`.
- `getView` — единственное, что видит клиент. Скрытое (колода, чужие тайные карты, сид) **вырезай здесь**. Помни: «клиент просто не рисует чужие карты» — это дизайн UI, а не защита; если информация реально секретна, её не должно быть в `View`.
- Одним вызовом `applyAction` можно «прокрутить» несколько фаз (в blackjack расчёт раунда и раздача следующего происходят в одном шаге, цикл `beginRound` идёт, пока не потребуется решение игрока или матч не кончится). Промежуточных состояний сервер не отдаёт — поэтому, если клиенту нужно показать «закончившийся» этап (раскрытие карт дилера, результаты раунда), клади в `View` сводку предыдущего этапа (`previous`), а клиент рисует её сам.
- Любой цикл должен гарантированно завершаться.

### Регистрация (`index.ts`)

```ts
export function createDefaultRegistry(): GameRegistry {
  const registry = new GameRegistry();
  registry.register(tictactoe);
  registry.register(blackjack);   // ← добавь новую игру сюда
  return registry;
}
```
`GameRegistry.register` бросает ошибку при пустом/повторном `id`, невалидном диапазоне игроков или `ratingWeight <= 0`.

### Минимальный эталон: tictactoe (`tictactoe/server.ts`)

Читай его первым, он короткий и показывает каноническую форму модуля.

- Манифест: `minPlayers = maxPlayers = 2`, `ratingWeight = 0.5`, `turnTimeoutMs = 60_000`, `hasHiddenInfo = false`.
- `State`: `players: [PlayerId, PlayerId]`, `board` (индексы игроков, не символы), `next`, `status: 'playing' | 'won' | 'draw'`, `winner`, `deadline`. Дедлайн хранится в самом состоянии и пересчитывается на каждом ходе как `ctx.now + TURN_TIMEOUT_MS`; в конце матча он `null`.
- `init`: `ctx.rng.shuffle(players)` решает, кто ходит первым.
- `parseAction`: проверяет `type`, что `cell` — целое число 0..8.
- `applyAction`: порядок проверок `match_finished` → `not_your_turn` → `cell_taken`; победа эмитит событие `{ type: 'win', playerId }` (сейчас раннер его не читает).
- `onTimeout` и `onPlayerLeave` — один и тот же `forfeit`: в игре на двоих таймаут равен поражению; при `status !== 'playing'` возвращается то же состояние.
- `getView`: символы `X`/`O` вычисляются по индексу зрителя, `yourMark` равен `null` у зрителя; наружу идут только `board`, `yourMark`, `nextPlayer`, `status`, `winner`.
- `getOutcome`: ничья — оба игрока `place: 1`, победа — победитель 1, проигравший 2.

### Структура серверного файла (по образцу blackjack)

Файл `games/<id>/server.ts`, импорт типов: `import type { GameContext, GameModule, PlayerId } from '../plugin.js';`
Порядок: комментарий-шапка с правилами и упрощениями → экспортируемые константы (раунды, таймаут, ставки) → типы `State`, `Action`, `View` → чистые хелперы правил → хелперы потока игры (мутируют приватную копию) → расчёт мест → `export const <id>: GameModule<State, Action, View> = {...}`.

Скелет:

```ts
import type { GameModule, PlayerId } from '../plugin.js';

export const TURN_TIMEOUT_MS = 30_000;

export interface State { /* всё, что нужно, JSON-сериализуемо; deadline: number | null */ }
export type Action = { type: 'example'; /* поля */ };
export interface View { /* проекция для зрителя */ }

export const mygame: GameModule<State, Action, View> = {
  manifest: { id: 'mygame', title: 'My Game', minPlayers: 2, maxPlayers: 4,
              ratingWeight: 1, turnTimeoutMs: TURN_TIMEOUT_MS, hasHiddenInfo: false },
  init(players, ctx) { /* ctx.rng для рассадки/колоды; выставить deadline = ctx.now + TURN_TIMEOUT_MS */ },
  parseAction(raw) { /* typeof/форма/диапазоны; вернуть Action или null */ },
  applyAction(state, playerId, action, ctx) { /* проверка очереди → structuredClone → правило → ok/state */ },
  onTimeout(state, playerId, ctx) { /* вернуть НОВОЕ состояние */ },
  onPlayerLeave(state, playerId, ctx) { /* форфейт; если осталось < min игроков — завершить матч */ },
  getTurn(state) { /* { active, deadline } */ },
  getView(state, viewer) { /* проекция без секретов */ },
  getOutcome(state) { /* null или { placements, stats? } */ },
};
```

---

## 3.1. Как раннер исполняет игру (`runner.ts`, `ws.ts`, `rng.ts`, `matches.ts`)

Это то, на что игра может положиться или что её сломает.

**Идентификаторы и места.** Раннер вызывает `init(playerIds.map(String), ctx)`; порядок = порядок нажатия Ready. Свою рассадку игра вправе перемешать (`ctx.rng.shuffle`, как в blackjack). Во всех вызовах игра получает `String(userId)`.

**Последовательность и конкурентность.** Всё, что касается одного матча (ход, таймаут, выход), идёт через очередь на матч, так что ходы не пересекаются. Состояние пишется в PostgreSQL (`matches.state` как `jsonb`, `version`, `deadline_at`) **до** обновления памяти и рассылки, с оптимистичной блокировкой по `version`. Следствия:

- Состояние должно переживать `JSON.stringify` → `JSON.parse`, а не только `structuredClone`: `undefined` пропадает, `NaN`/`Infinity` станут `null`, `Map`/`Set`/`Date`/классы не вернутся такими, какими были. Используй массивы, простые объекты, числа, строки, булевы значения и `null`.
- После перезапуска сервера матчи восстанавливаются из БД. `getTurn` вызывается на восстановленном состоянии, если он падает, матч прерывается (`unreadable_state`). Поэтому **менять форму `State` уже выпущенной игры нельзя без миграции**, иначе идущие матчи оборвутся. Просроченные дедлайны после рестарта срабатывают через 30 секунд (`recoveryGraceMs`), чтобы игроки успели вернуться.
- Клиентские сообщения ограничены 4096 байтами и 20 сообщениями в секунду на соединение, поэтому `Action` должен быть маленьким (десятки байт) и не требовать частой отправки.

**Генератор случайных чисел.** `ctx.rng` — mulberry32, засеянный `stepSeed(matchSeed, version)`, где `version` — число уже зафиксированных изменений состояния. Это значит:

- в одном шаге `rng` — один поток, вызывай его последовательно, не создавай собственных;
- у `init` и у самого первого `applyAction` (оба на `version = 0`) **одинаковая последовательность**: не полагайся на их независимость (например, не тасуй колоду одинаково и в `init`, и в первом ходе, ожидая разных результатов);
- `rng.int(n)` бросает `RangeError`, если `n` не положительное целое;
- `ctx.now` — реальное время вызова и в воспроизведении не повторяется, поэтому всё, что должно воспроизводиться, не должно зависеть от `now` (кроме дедлайнов).

**Таймауты.** После дедлайна раннер по очереди вызывает `onTimeout` для каждого из `turn.active`, подставляя результат предыдущего вызова и один и тот же `ctx`, и останавливается, как только `getOutcome` вернул результат. Если итоговое состояние **идентично** исходному (`===`) или игра бросила исключение, матч прерывается без изменения рейтинга (`timeout_no_progress` / `timeout_error`). Если коммит не удался из-за БД, таймер перезапускается через 5 секунд.

**Выход.** `onPlayerLeave` вызывается при «Сдаться». Вернуть то же состояние допустимо: тогда ничего не происходит.

**Исход матча.** Раннер проверяет `getOutcome`: каждый игрок ровно один раз, `place` — целое >= 1. При нарушении матч прерывается (`invalid_outcome`), рейтинг не меняется. `stats` сохраняются в `matches.outcome`. Рейтинг считается внутри той же транзакции, ошибка рейтинга не теряет результат матча.

**Рейтинг (`elo.ts`).** Старт 1000, K = 32 × `ratingWeight`. Каждая пара игроков — отдельная дуэль (победа 1, ничья 0,5, поражение 0), результаты усредняются по `n - 1`, ниже нуля рейтинг не падает. Пример: двое равных, победитель с `ratingWeight = 1` получает +16, с `0.4` (blackjack) около +6. Выбирай `ratingWeight` исходя из длины и доли везения: короткие и «лаки» игры — меньше 1.

**Коды ошибок, которые может увидеть клиент** (приходят как `{ type: 'error', code }`, тост показывается только если есть `err.<code>`): коды из твоего `applyAction`, плюс платформенные `no_match`, `not_a_player`, `bad_action` (когда `parseAction` вернул `null`), `match_aborted`, `internal`, `match_failed` (матч не удалось создать), а из лобби `voting_in_progress`, `match_in_progress`.

**Сообщение `match`, которое получает клиент** (строится отдельно для каждого зрителя):

```
{ type: 'match', match: {
    id, gameId, status: 'active' | 'finished', version,
    players: number[],            // userId в порядке мест
    seat: number | null,          // null = зритель
    view,                         // getView(state, String(userId) | null)
    turn: { active: number[], deadline: number | null, timeoutMs: number | null },
    serverTime,
    outcome?: { placements: [{ userId, place }], stats?, ratings?: [{ userId, before, after }] }  // только при finished
} }
```

Прерванный матч приходит укороченным: `{ id, status: 'aborted', reason }`, без `view`, `turn` и `serverTime`.

**Протокол WebSocket** (клиент → сервер): `hello {token}`, `ready {ready: boolean}`, `action {action}`, `leave_match`, `vote {game}` (шлёт клиент платформы). Игра имеет дело только с `action`.

---

## 4. Клиентский контракт (реальный, из `web/src/screens/match.js`)

> Внимание: в `plugin.ts` есть абстрактные `GameClientProps/GameClientModule` (React-подобные `Component`, `sendAction`, `disabled`). **Реальный клиент — ванильный JS**, и работает контракт ниже. Опирайся на `screens/match.js` и `games/blackjack/blackjack.js`, а не на `GameClientModule`.

Клиентский модуль — ES-модуль `web/src/games/<id>/<id>.js` (рядом `<id>.html` с шаблонами и `<id>.css`), подключаемый в `web/src/games/index.js`:

```js
import * as mygame from './mygame/mygame.js';
import './mygame/mygame.css';
export const GAMES = { tictactoe, blackjack, ultimo, durak, mygame };   // ключ = manifest.id
```

Экспорты модуля:

```js
export function render(host, ctx) { ... }   // обязательно
export const resultDelayMs = 600;           // необязательно: через сколько мс после конца матча показать экран результата (по умолчанию 600)
```

`host` — один и тот же DOM-элемент `.board` на всё время жизни комнаты. `ctx`:

| поле | смысл |
|---|---|
| `view` | проекция из `getView` для текущего пользователя (для зрителя `you === null`, если вы так сделали в View) |
| `canAct` | `true`, если сейчас ход этого игрока и сокет открыт; иначе кнопки должны быть disabled |
| `send(action)` | отправить действие на сервер (оно пройдёт `parseAction`); платформа сама даёт haptic |
| `name(id)` | отображаемое имя по строковому id игрока |
| `avatar(id, size?)` | готовый DOM-узел аватара (фото + инициал, корона лидера); размеры `sm`, `lg`, `tile`, `xs` |
| `timer` | `{ totalMs, remaining() }`; `totalMs` — полный ход (или `null`), `remaining()` — сколько осталось (или `null`) |

### Как вызывается `render`

- **Часто и многократно**: на каждое сообщение `match` и на каждое обновление лобби. Рендер должен быть **идемпотентным**: одинаковый вход → одинаковый DOM, ничего не «проигрывается заново».
- Обычный приём — полностью перестраивать содержимое: клонировать блоки из `<id>.html` (`parts()` из `lib/dom.js`), заполнить их и вызвать `host.replaceChildren(...nodes)`. Разметку в JS через `createElement` не собирай.
- Анимации делай через **diff с прошлой отрисовкой**: в `WeakMap` по `host` помни, что уже было показано (слоты карт, суммы), и навешивай класс анимации **только на новое/изменившееся**. Первую отрисовку (переподключение) не анимируй целиком.
- Контекст матча в `render` не передаётся. Новый матч в том же `host` распознавай сам (в blackjack: номер раунда стал меньше → сбросить память).
- Если нужна пауза на «показать итог перед следующим этапом» — держи таймер и последнюю `ctx` (как в blackjack: `REVEAL_PAUSE_MS`, `table.latest`).
- Если `GAMES[gameId]` нет, платформа покажет «игра не поддерживается».

### Что платформа рисует сама (не дублируй)

Кнопки «Сдаться» (с подтверждением) и «Назад», тост ошибок `.toast`, экран результата поверх замороженного стола (победа/поражение/ничья/место, новый рейтинг и дельта), haptics, переключение вкладок, нижний tab bar, аватары, таймер голосования. Твой `render` рисует **только стол**. Когда матч окончен (`view.phase === 'finished'` или аналог), рисуй финальное состояние стола — экран результата ляжет поверх него, игрок может его закрыть и посмотреть стол.

### Минимальный клиентский эталон: tictactoe (`games/tictactoe/tictactoe.js` + `tictactoe.html`)

Читай его перед blackjack: это полный клиент в ~60 строк.

- Экспортирует только `render(host, ctx)`; `resultDelayMs` не задан, значит экран результата появится через 600 мс. Деструктурирует `ctx` прямо в сигнатуре: `{ view, canAct, send, name, timer }` (`avatar` не нужен).
- Клонирует блоки из `tictactoe.html` (`make('board')`, `make('cell')`), заполняет их через `refs()` и `textContent`, затем один раз `host.replaceChildren(...)`. Анимаций с памятью нет, поэтому diff-логика не нужна: перерисовка дёшево и идемпотентна.
- Строка хода рисуется **самой игрой**: зритель (`yourMark === null`) видит `game.watching`, игрок в свой ход `game.yourTurn` (класс `mine`), иначе `game.turnOf`. Имя соперника берётся через `name(view.nextPlayer)`.
- Линейка таймера `.ttt-clock > span` (шаблон `clock-fill`) получает `--ring-ms = timer.totalMs` и `--ring-delay = min(0, remaining - totalMs)`; при каждой перерисовке анимация стартует с актуальной точки, а когда матч не идёт, линейка остаётся пустой.
- Клетки — кнопки с `type="button"`, `aria-label` с номером клетки и меткой, `disabled = !canAct || занято`, действие уходит как `send({ type: 'place', cell })`.
- Победная линия подсвечивается классом `win`, когда `view.status === 'won'`. Итоговый экран, кнопки «Сдаться» и «Назад», рейтинг рисует оболочка, игра их не дублирует.

### Haptics (`lib/haptics.js`)

Вибро-отклик Telegram. Каждый вызов безопасен: на старых клиентах и в браузере ничего не делает и не бросает исключений.

```js
import * as haptic from '../../lib/haptics.js';
haptic.tap();      // лёгкий удар: обычные элементы
haptic.press();    // средний: подтверждённый выбор
haptic.select();   // смена варианта (вкладки, сегменты)
haptic.success(); haptic.warning(); haptic.error();  // уведомления
```

Платформа уже сама даёт `tap` при `send(action)`, при начале твоего хода и при результате матча, поэтому игра добавляет haptics только для собственных значимых моментов (например, раскрытие карт) и редко.

### Безопасность и ввод

- Имена и заголовки задаёт пользователь → весь динамический текст **только через `textContent`**, никакого `innerHTML` с данными. Шаблоны содержат только статичную разметку, а данные подставляются через `textContent` (см. `docs/adding-a-game.md`).
- Кнопки: `type="button"`, `disabled = !canAct || !legal`, действие — `send({ type: ... })`.

### Локализация

Все строки через `t(key, params)` из `lib/i18n.js`. Словари — `web/src/locales/ru.js` и `en.js` (плоские ключи). Статичный текст в шаблоне можно задать атрибутом `data-i18n="ключ"`. Правила `t`:

- Подстановка `{name}` из `params`; неизвестный параметр остаётся как есть.
- Множественное число: значение-объект с категориями `Intl.PluralRules` (`one`, `few`, `many`, `other`), форма выбирается по `params.n`. Для `ru` нужны все четыре формы, для `en` достаточно `one` и `other`:
  `'game.players': { one: '{n} игрок', few: '{n} игрока', many: '{n} игроков', other: '{n} игрока' }`.
- Фолбэк: текущий язык → `ru` → сам ключ. То есть пропущенный `en`-ключ покажет русский текст, а полностью отсутствующий ключ покажет ключ (на этом построены `game.name.<id>` и `err.<code>`: если перевода нет, тост просто не появится).

Соглашения по ключам:

- Игра: префикс (`bj.*`, `ttt.*`), для новой игры свой (`mg.*`).
- Название в голосовании: `game.name.<id>` (иначе `manifest.title`).
- Ошибки сервера: `err.<code>`, где `<code>` — строка из `{ ok: false, error }`. Уже есть `err.not_your_turn`, `err.cell_taken`, `err.match_finished`, `err.match_aborted`, `err.no_match`.
- Общие строки для строки хода, которые можно переиспользовать: `game.yourTurn`, `game.turnOf {names}`, `game.watching {names}`, `game.timeLeft {sec}`.
- Новые ключи добавляй **в оба** языка.

Известный пробел: у blackjack есть код `cannot_double`, но нет `err.cannot_double` в словарях, поэтому игрок не увидит тост. Для новых игр добавляй перевод каждого кода ошибки.

---

## 5. Стили

Файлы: `web/src/styles/` — оболочка и **общие токены** (`tokens.css`), общие компоненты; у каждой игры свой `web/src/games/<id>/<id>.css`.

Правила:

- Префикс классов по игре: `.bj-*`, `.ttt-*` → у новой игры свой (`.mg-*`). Не трогай чужие классы.
- **Только токены** `styles/tokens.css`, чтобы работали обе темы (светлая и тёмная, `:root[data-theme='dark']`; Telegram-тема не используется):
  `--ground --surface --ink --hint --line --fill --danger --accent --on-accent --accent-text --accent-tint --ready --radius --spring --font --safe-top --safe-bottom`.
  Жёсткие цвета допустимы только там, где они неотъемлемая часть объекта (лицо карты, рубашка).
- Общие готовые классы: `.muted`, `.small`, `.center`, `.av` (+`sm|lg|tile|xs`), кнопки (`button` — акцентная, `.tint`, `.secondary`, `.secondary.danger`), `.list`/`.row-*`, `.board`, `.toast`, `.tag`.
- **Телефон прежде всего.** Контент `.screen` — `max-width: 560px`. Стол должен помещаться в экран без скролла: используй `dvh`, `--tg-viewport-stable-height`, `clamp(...)`, `min(vw, dvh)`; учитывай `--safe-top/--safe-bottom`. Внизу плавает tab bar (~96px) — у `.screen` по умолчанию `padding-bottom: 176px` (резерв под кнопку Ready, в матче её нет); blackjack уменьшает через `.screen:has(> .bj-table) { padding-bottom: calc(96px + var(--safe-bottom)) }`. Высоту «обвязки» вынеси в одну CSS-переменную (`--bj-chrome: 230px`), чтобы её легко подстроить.
- Адаптация к низким экранам: `@media (max-height: 700px)`.
- Анимации: `transform`/`opacity`, `var(--spring)` для «пружины», обязательно `@media (prefers-reduced-motion: reduce)` с отключением (и в JS: `matchMedia('(prefers-reduced-motion: reduce)')`).
- Часы хода:
  - линейка (как `.ttt-clock`): `<span>` с `animation: … linear var(--ring-delay) forwards`;
  - кольцо вокруг аватара (как `.bj-ring`): `conic-gradient` + `@property --ring`.
  Старт анимации с нужного места: `--ring-ms = timer.totalMs`, `--ring-delay = min(0, remaining - totalMs)` (отрицательная задержка). Если `totalMs`/`remaining()` = `null` — статичное кольцо.

---

## 6. Чек-лист: добавить новую игру

1. `src/games/<id>/server.ts` — модуль по контракту (раздел 3), экспорт `const <id>: GameModule<State, Action, View>`; в манифесте `availability` (`'test'` для новой игры, потом `'public'`).
2. `src/games/index.ts` — `registry.register(<id>)`.
3. `web/src/games/<id>/<id>.js` + `<id>.html` — `render(host, ctx)` (+ `resultDelayMs`, если нужно), раздел 4.
4. `web/src/games/index.js` — импорт модуля и `.css`, добавить в объект `GAMES`.
5. `web/src/games/<id>/<id>.css` — стили с префиксом игры (раздел 5).
6. `web/src/locales/ru.js` и `en.js` — ключи `game.name.<id>`, строки игры, `err.<code>` для всех кодов ошибок.
7. Иконка `web/public/games/icons/<id>.png` — квадратная картинка для экрана голосования (нет файла = пустая плитка). Если игре нужны свои иконки в интерфейсе, берутся из `web/src/lib/icons.js`: `icon(name, size)` рисует Lucide-иконку из константной таблицы `PATHS` (сейчас там `user-round`, `door-open`, `crown`, `crown-solid`, `settings`, `chevron-right`, `sun`, `moon`, `sun-moon`, `languages`). Новую иконку добавляй в `PATHS` внутренней SVG-разметкой, подставляя только константы, никогда пользовательские данные.
8. Тесты серверной логики на детерминированном `ctx` (подставной `rng` и фиксированный `now`): легальные/нелегальные ходы, таймаут, выход игрока, ничья, ранжирование всех игроков, отсутствие утечек в `getView(state, null)` и чужих `getView`.

---

## 7. Чего ожидать от тебя в ответе

Для каждой новой игры выдай:

1. Краткое описание правил и принятых упрощений (в шапке `server.ts`, как в blackjack).
2. Полный `server.ts` (состояние, действия, view, правила, места).
3. Полные клиентские `<id>.js` и `<id>.html`.
4. Файл `<id>.css`.
5. Список i18n-ключей (ru + en), правки `src/games/index.ts` и `web/src/games/index.js`.
6. Тесты логики.
7. Явный список допущений и вопросов, если чего-то не хватило.

Стиль кода: TypeScript строгий, комментарии на английском и только там, где объясняют «почему»; никаких внешних зависимостей; ранние возвраты для невалидных ситуаций; константы правил — экспортируемые именованные.