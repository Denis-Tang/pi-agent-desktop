import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Script, createContext } from "node:vm";
import ts from "typescript";

const source = ts.createSourceFile("AppShell.tsx", await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const nodes = [];
function visit(node) { nodes.push(node); ts.forEachChild(node, visit); }
visit(source);
function script(text) {
  return new Script(ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText);
}
function setup(collapsed = false) {
  const preference = nodes.find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === "desktopSidebarOpenRef");
  assert.ok(preference, "desktop preference must be independent of drawer state");
  const effect = nodes.find((node) => ts.isCallExpression(node) && node.expression.getText(source) === "useEffect" && node.arguments[1]?.getText(source) === "[isMobile]" && node.arguments[0].getText(source).includes("setSidebarOpen"));
  const toggle = nodes.find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === "handleSidebarToggle");
  const context = createContext({
    initialNavigation: { sidebarCollapsed: collapsed }, isMobile: false, sidebarOpen: !collapsed,
    useRef: (current) => ({ current }), setActiveTopPanel() {}, setMobileToolbarMoreOpen() {},
  });
  context.desktopSidebarOpenRef = script(preference.initializer.getText(source)).runInContext(context);
  context.setSidebarOpen = (value) => { context.sidebarOpen = typeof value === "function" ? value(context.sidebarOpen) : value; };
  const runEffect = () => script(`(${effect.arguments[0].getText(source)})()`).runInContext(context);
  const runToggle = () => script(`(${toggle.initializer.arguments[0].getText(source)})()`).runInContext(context);
  return { context, runToggle, resize: (mobile) => { context.isMobile = mobile; runEffect(); } };
}

test("closing a mobile drawer restores the previously open desktop sidebar", () => {
  const state = setup();
  state.resize(true); assert.equal(state.context.sidebarOpen, false);
  state.runToggle(); assert.equal(state.context.sidebarOpen, true);
  state.runToggle(); assert.equal(state.context.sidebarOpen, false);
  state.resize(false); assert.equal(state.context.sidebarOpen, true);
});

test("opening a mobile drawer does not reopen an explicitly collapsed desktop sidebar", () => {
  const state = setup(); state.runToggle();
  assert.equal(state.context.sidebarOpen, false);
  state.resize(true); state.runToggle();
  state.resize(false); assert.equal(state.context.sidebarOpen, false);
  state.runToggle(); state.resize(true); state.resize(false);
  assert.equal(state.context.sidebarOpen, true);
});

test("the collapsed sidebar stays mounted and can publish background work", () => {
  const content = nodes.find((node) => ts.isJsxExpression(node) && node.expression?.getText(source) === "sidebarContent");
  assert.ok(content && ts.isJsxElement(content.parent));
  const sidebarAttributes = content.parent.openingElement.attributes.getText(source);
  assert.match(sidebarAttributes, /id="session-sidebar"/);
  assert.match(sidebarAttributes, /inert=\{[^}]*!sidebarOpen/);
  const sidebar = nodes.find((node) => ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === "SessionSidebar");
  assert.match(sidebar.attributes.getText(source), /onBackgroundTasksChange=\{setBackgroundTasks\}/);
});

test("ChatWindow receives only the currently selected session's background work", () => {
  const chat = nodes.find((node) => ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === "ChatWindow");
  const prop = chat.attributes.properties.find((attr) => ts.isJsxAttribute(attr) && attr.name.getText(source) === "backgroundTasks");
  const readTasks = script(prop.initializer.expression.getText(source));
  const a = { kind: "shell", label: "A shell", startedAt: 1 };
  const b = { kind: "agent", label: "B agent", startedAt: 2 };
  const context = createContext({ selectedSession: { id: "a" }, backgroundTasks: { a: [a], b: [b] } });
  assert.deepEqual(readTasks.runInContext(context), [a]);
  context.selectedSession = { id: "b" };
  assert.deepEqual(readTasks.runInContext(context), [b]);
  context.backgroundTasks = { a: [a] };
  assert.equal(readTasks.runInContext(context), undefined);
  context.selectedSession = { id: "a" };
  assert.deepEqual(readTasks.runInContext(context), [a]);
  context.selectedSession = null;
  assert.equal(readTasks.runInContext(context), undefined);
});

test("URL sidebar collapse survives hydration and repeated breakpoint crossings", () => {
  const state = setup(true);
  state.resize(false); assert.equal(state.context.sidebarOpen, false);
  state.resize(true); state.runToggle(); state.resize(false);
  assert.equal(state.context.sidebarOpen, false);
  state.resize(true); state.resize(false); assert.equal(state.context.sidebarOpen, false);
});
