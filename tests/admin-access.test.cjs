const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "..", "deploy", "admin", "access.js"), "utf8")
  .replace(/^import .*;\r?\n/gm, "");
const context = vm.createContext({ window: { addEventListener() {} } });
vm.runInContext(source, context);

test("retired visibility toggles rows without losing unsaved input", () => {
  const active = { dataset: { retired: "false" }, hidden: false, value: "edited" };
  const retired = { dataset: { retired: "true" }, hidden: false, value: "unsaved" };
  const list = { querySelectorAll: () => [active, retired] };
  const message = { hidden: true };
  context.updateRetiredVisibility(list, false, message);
  assert.equal(active.hidden, false);
  assert.equal(retired.hidden, true);
  assert.equal(message.hidden, true);
  context.updateRetiredVisibility(list, true, message);
  assert.equal(retired.hidden, false);
  assert.equal(retired.value, "unsaved");
});

test("the filtered-empty message appears only when all existing accounts are hidden", () => {
  const row = { dataset: { retired: "true" }, hidden: false };
  const message = { hidden: true };
  context.updateRetiredVisibility({ querySelectorAll: () => [row] }, false, message);
  assert.equal(message.hidden, false);
  context.updateRetiredVisibility({ querySelectorAll: () => [row] }, true, message);
  assert.equal(message.hidden, true);
  context.updateRetiredVisibility({ querySelectorAll: () => [] }, false, message);
  assert.equal(message.hidden, true);
});

test("the retired button starts off and toggles visibility while preserving edits", async () => {
  const html = readFileSync(join(__dirname, "..", "deploy", "admin", "access.html"), "utf8");
  const buttonMarkup = html.match(/<button id="show-retired-users"[^>]*>/)?.[0];
  assert.ok(buttonMarkup);
  const initialPressed = buttonMarkup.match(/aria-pressed="(true|false)"/)?.[1];
  assert.equal(initialPressed, "false");

  function node() {
    return {
      style: {}, dataset: {}, hidden: false, listeners: {}, attributes: {},
      addEventListener(event, handler) { this.listeners[event] = handler; },
      getAttribute(name) { return this.attributes[name] ?? null; },
      setAttribute(name, value) { this.attributes[name] = value; },
      replaceChildren() {}, appendChild() {}, querySelectorAll() { return this.rows || []; }
    };
  }
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, node());
      return elements.get(id);
    },
    createElement: node,
    querySelectorAll: () => []
  };
  const button = document.getElementById("show-retired-users");
  button.setAttribute("aria-pressed", initialPressed);
  let onReady;
  const window = { currentRole: "admin", addEventListener(_event, handler) { onReady = handler; } };
  const browser = vm.createContext({
    window, document, console, USERS_API_BASE_URL: "/mock",
    verifyLocalAuth: async () => true,
    ensureToken: async () => "test",
    loadSortPreference: () => null,
    saveSortPreference: () => true,
    initializeEmployeeDetails: () => () => {},
    renderHeader() {},
    fetch: async () => ({ ok: true, text: async () => '{"users":[]}' })
  });
  vm.runInContext(source, browser);
  await onReady();
  const rows = [
    { dataset: { retired: "false" }, hidden: false },
    { dataset: { retired: "true" }, hidden: true, value: "unsaved" }
  ];
  document.getElementById("employee-list").rows = rows;
  button.listeners.click();
  assert.equal(button.getAttribute("aria-pressed"), "true");
  assert.equal(rows[1].hidden, false);
  button.listeners.click();
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.equal(rows[0].hidden, false);
  assert.equal(rows[1].hidden, true);
  assert.equal(rows[1].value, "unsaved");
});
