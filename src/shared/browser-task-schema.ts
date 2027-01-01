// The TypeBox schema for one browser-task command. Kept apart from `browser-task.ts` so the
// renderer can use the shared constants and types without bundling TypeBox into its startup chunk:
// only the agent host (tool definition) and the main process (command validation) need the schema.
import { Type, type Static } from 'typebox';

const ID = Type.String({ minLength: 1, maxLength: 64 });
const COORD = Type.Number({ minimum: 0, maximum: 100000 });
const Point = Type.Object({ x: COORD, y: COORD });
const PointerButton = Type.Union([Type.Literal('left'), Type.Literal('right'), Type.Literal('middle')]);
const SecondaryAction = Type.Union([Type.Literal('contextmenu'), Type.Literal('expand'), Type.Literal('collapse')]);
const ScrollDirection = Type.Union([
  Type.Literal('up'),
  Type.Literal('down'),
  Type.Literal('left'),
  Type.Literal('right'),
]);
const ContentFormat = Type.Union([
  Type.Literal('html'),
  Type.Literal('markdown'),
  Type.Literal('text'),
  Type.Literal('json'),
]);
const MaxChars = Type.Integer({ minimum: 256, maximum: 40_000 });
const TAB_SCOPE = {
  tab: ID,
  tabId: Type.Optional(ID),
  privateMode: Type.Optional(Type.Boolean()),
};
const TextInput = {
  ...TAB_SCOPE,
  ref: Type.Optional(ID),
  text: Type.String({ maxLength: 4000 }),
  clear: Type.Optional(Type.Boolean()),
  submit: Type.Optional(Type.Boolean()),
};

export const BrowserTaskCommand = Type.Union([
  Type.Object({
    action: Type.Literal('open'),
    url: Type.String({ maxLength: 2048 }),
    format: Type.Optional(ContentFormat),
    maxChars: Type.Optional(MaxChars),
    newTab: Type.Optional(Type.Boolean()),
    tabId: Type.Optional(ID),
    privateMode: Type.Optional(Type.Boolean()),
  }),
  Type.Object({ action: Type.Literal('listTabs'), tab: ID }),
  Type.Object({ action: Type.Literal('getTab'), ...TAB_SCOPE }),
  Type.Object({ action: Type.Literal('switchTab'), ...TAB_SCOPE }),
  Type.Object({
    action: Type.Literal('newTab'),
    tab: ID,
    url: Type.String({ maxLength: 2048 }),
    privateMode: Type.Optional(Type.Boolean()),
    format: Type.Optional(ContentFormat),
    maxChars: Type.Optional(MaxChars),
  }),
  Type.Object({ action: Type.Literal('closeTab'), ...TAB_SCOPE }),
  Type.Object({ action: Type.Literal('reset'), ...TAB_SCOPE }),
  Type.Object({ action: Type.Literal('close'), tab: ID }),
  Type.Object({ action: Type.Literal('goBack'), ...TAB_SCOPE }),
  Type.Object({ action: Type.Literal('goForward'), ...TAB_SCOPE }),
  Type.Object({ action: Type.Literal('snapshot'), ...TAB_SCOPE }),
  Type.Object({ action: Type.Literal('screenshot'), ...TAB_SCOPE, ref: Type.Optional(ID) }),
  Type.Object({
    action: Type.Literal('fetch'),
    ...TAB_SCOPE,
    url: Type.Optional(Type.String({ maxLength: 2048 })),
    format: Type.Optional(ContentFormat),
    maxChars: Type.Optional(MaxChars),
  }),
  Type.Object({
    action: Type.Literal('execute'),
    ...TAB_SCOPE,
    code: Type.String({ minLength: 1, maxLength: 20_000 }),
  }),
  Type.Object({
    action: Type.Literal('click'),
    ...TAB_SCOPE,
    ref: ID,
    button: Type.Optional(PointerButton),
    clickCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
  }),
  Type.Object({ action: Type.Literal('hover'), ...TAB_SCOPE, ref: ID }),
  Type.Object({ action: Type.Literal('setValue'), ...TAB_SCOPE, ref: ID, value: Type.String({ maxLength: 2000 }) }),
  Type.Object({ action: Type.Literal('fill'), ...TAB_SCOPE, ref: ID, text: Type.String({ maxLength: 2000 }) }),
  Type.Object({
    action: Type.Literal('performSecondaryAction'),
    ...TAB_SCOPE,
    ref: ID,
    secondaryAction: SecondaryAction,
  }),
  Type.Object({ action: Type.Literal('clickAt'), ...TAB_SCOPE, x: COORD, y: COORD }),
  Type.Object({ action: Type.Literal('drag'), ...TAB_SCOPE, from: Point, to: Point }),
  Type.Object({ action: Type.Literal('type'), ...TextInput }),
  Type.Object({ action: Type.Literal('typeText'), ...TextInput }),
  Type.Object({
    action: Type.Literal('pressKey'),
    ...TAB_SCOPE,
    key: Type.String({ minLength: 1, maxLength: 32 }),
  }),
  Type.Object({
    action: Type.Literal('scroll'),
    ...TAB_SCOPE,
    direction: Type.Optional(ScrollDirection),
    amount: Type.Optional(Type.Number({ minimum: 1, maximum: 5000 })),
    pages: Type.Optional(Type.Number({ minimum: -20, maximum: 20 })),
    ref: Type.Optional(ID),
  }),
  Type.Object({
    action: Type.Literal('selectOption'),
    ...TAB_SCOPE,
    ref: ID,
    values: Type.Array(Type.String({ maxLength: 500 }), { minItems: 1, maxItems: 20 }),
  }),
  Type.Object({
    action: Type.Literal('handleDialog'),
    ...TAB_SCOPE,
    accept: Type.Boolean(),
    promptText: Type.Optional(Type.String({ maxLength: 2000 })),
  }),
  Type.Object({ action: Type.Literal('listWebTools'), ...TAB_SCOPE }),
  Type.Object({
    action: Type.Literal('callWebTool'),
    ...TAB_SCOPE,
    toolId: Type.String({ minLength: 1, maxLength: 256 }),
    args: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  }),
  Type.Object({
    action: Type.Literal('handoff'),
    tab: ID,
    instructions: Type.String({ minLength: 1, maxLength: 400 }),
  }),
]);
export type BrowserTaskCommand = Static<typeof BrowserTaskCommand>;
