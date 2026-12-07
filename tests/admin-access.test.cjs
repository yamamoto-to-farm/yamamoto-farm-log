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
