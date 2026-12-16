// usage: node measure.cjs <source-root> ; simulates a host that stacks every openScreen as a new mounted screen.
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { createRequire } = require("node:module");
const tools = createRequire("/private/tmp/wb-tools/package.json");
const React = tools("react");
const { act, create } = tools("react-test-renderer");
global.IS_REACT_ACT_ENVIRONMENT = true;
const source = path.resolve(process.argv[2], "paseo");
const WINDOW = Number(process.env.WINDOW_MS || 12000);
const req = createRequire(path.join(source, "package.json"));
const ts = req("typescript");
const ops = { kanban: 0, counts: 0, other: 0 };
const kanbanBody = { projects: [], cards: [], visible_roots: [] };
const call = async ({ op }) => {
  if (op === "board.kanban") { ops.kanban++; return kanbanBody; }
  if (op === "board.counts") { ops.counts++; return { stages: { todo: 1, planning: 1, ready: 1, running: 1, review: 1, awaiting: 1 }, total: 6 }; }
  ops.other++; return null;
};
const S = (n) => n;
const mocks = {
  react: React, "react/jsx-runtime": tools("react/jsx-runtime"),
  "react-native": new Proxy({}, { get: (_, k) => k === "StyleSheet" ? { create: S } : String(k) }),
  "@getpaseo/plugin": { defineRpc: (x) => x, defineSettings: (x) => x },
  "@getpaseo/plugin/client": {
    useRpc: () => call,
    useSettings: () => ({ status: "ready", values: { hosts: {} }, revision: 0, save: async () => {} }),
    getPaseoClient: () => ({}),
  },
  "@getpaseo/plugin/client/ui": new Proxy({ copyText() {} }, { get: (t, k) => k in t ? t[k] : String(k) }),
};
const cache = {};
function load(file) {
  if (cache[file]) return cache[file];
  const out = {}; cache[file] = out;
  const local = (name) => {
    if (name in mocks) return mocks[name];
    if (!name.startsWith(".")) return req(name);
    const base = path.resolve(path.dirname(file), name);
    for (const e of [".ts", ".tsx", ".js", ""]) if (fs.existsSync(base + e) && fs.statSync(base + e).isFile()) return load(base + e);
    throw Error("cannot resolve " + name);
  };
  const js = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function("exports", "require", js)(out, local);
  return out;
}
const { Board } = load(path.join(source, "client/board.tsx"));
const { BoardCounts } = load(path.join(source, "client/board-counts.tsx"));
const { createCounts } = load(path.join(source, "shared/board-counts.ts"));
const { boardCounts } = load(path.join(source, "shared/board.ts"));
const { newRequestId } = load(path.join(source, "shared/stage-focus.ts"));
const store = createCounts(async () => boardCounts.parse(await call({ op: "board.counts" })));
const theme = { colors: new Proxy({}, { get: () => "#000" }) };
const host = { id: "H" };
const layout = { compact: false };
const navigation = { openAgent() {} };
const stack = []; // mounted screens, newest last
let away = false;
let tree;
function render() {
  const top = stack[stack.length - 1];
  const currentScreen = away || !top ? null : { screenId: "board", params: top.params };
  const openScreen = ({ params }) => { stack.push({ key: stack.length, params: params || {} }); away = false; render(); };
  tree.update(React.createElement(React.Fragment, null,
    React.createElement(BoardCounts, { currentScreen, openScreen, theme, store, host }),
    ...stack.map((s) => React.createElement(Board, { key: s.key, theme, layout, navigation, host, params: s.params, openModelSettings() {} }))));
}
const textOf = (n) => n.children.map((c) => typeof c === "string" ? c : textOf(c)).join("");
const press = async (pred) => act(async () => {
  const p = tree.root.findAllByType("Pressable").filter(pred)[0] || tree.root.findAllByType("SidebarRow").filter(pred)[0];
  assert(p, "control not found"); p.props.onPress();
});
const title = (n) => n.props.label === "작업 보드";
const countCard = (n) => /^(검토|사용자 판단 대기|실행 대기|할 일) /.test(n.props.accessibilityLabel || "");
const sleep = (ms) => act(() => new Promise((r) => setTimeout(r, ms)));
const snap = () => ({ ...ops });
const diff = (a) => ({ kanban: ops.kanban - a.kanban, counts: ops.counts - a.counts });
(async () => {
  const result = {};
  await act(async () => { tree = create(React.createElement(React.Fragment)); });
  await act(async () => { stack.push({ key: 0, params: {} }); render(); });
  await sleep(300);
  const measure = async (name, n, f) => {
    for (let i = 0; i < n; i++) { await f(); await sleep(50); }
    await sleep(100);
    const a = snap(); await sleep(WINDOW);
    result[name] = { screens: stack.length, ...diff(a) };
  };
  await measure("title x8", 8, () => press(title));
  await measure("count card x8", 8, () => press(countCard));
  // away / return
  away = true; await act(async () => render()); await sleep(200);
  let a = snap(); await sleep(WINDOW); result["away"] = diff(a);
  a = snap(); away = false; await act(async () => render()); await sleep(300);
  result["return (immediate)"] = diff(a);
  console.log(JSON.stringify(result, null, 1));
  process.exit(0);
})();
