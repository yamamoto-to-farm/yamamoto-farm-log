const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "..", "deploy", "common", "sort-preference.js"), "utf8")
  .replace(/^export /gm, "");

function setup(storage) {
  const warnings = [];
  const context = vm.createContext({ localStorage: storage, console: { warn: (...args) => warnings.push(args) } });
  vm.runInContext(source, context);
  return { context, warnings };
}

test("sort preferences persist a field and direction and reject incompatible saved values", () => {
  const data = new Map();
  const { context, warnings } = setup({
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value)
  });
  assert.equal(context.loadSortPreference("page", ["name"]), null);
  assert.equal(context.saveSortPreference("page", { field: "name", direction: -1 }), true);
  assert.equal(JSON.stringify(context.loadSortPreference("page", ["name"])), '{"field":"name","direction":-1}');
  assert.equal(context.loadSortPreference("page", ["other"]), null);
  data.set("page", '{"field":"name","direction":0}');
  assert.equal(context.loadSortPreference("page", ["name"]), null);
  data.set("page", "{");
  assert.equal(context.loadSortPreference("page", ["name"]), null);
  assert.equal(warnings.length, 3);
});

test("unavailable storage is reported without breaking sorting", () => {
  const { context, warnings } = setup({
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("blocked"); }
  });
  assert.equal(context.loadSortPreference("page", ["name"]), null);
  assert.equal(context.saveSortPreference("page", { field: "name", direction: 1 }), false);
  assert.equal(warnings.length, 2);
});
