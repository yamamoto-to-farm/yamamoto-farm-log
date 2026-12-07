const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const root = join(__dirname, "..", "deploy");
const read = file => readFileSync(join(root, ...file.split("/")), "utf8");
const strip = source => source.replace(/^import[\s\S]*?;\r?\n/gm, "").replace(/^export /gm, "");

function harness() {
  const nodes = [];
  const context = vm.createContext({
    document: {
      body: { appendChild() {} },
      createElement(tag) {
        const listeners = {};
        const node = {
          tag, style: {}, children: [], setAttribute(key, value) { this[key] = value; },
          append(...children) { this.children.push(...children); },
          addEventListener(name, callback) { listeners[name] = callback; },
          showModal() { this.open = true; }, focus() { this.focused = true; },
          close() { this.open = false; listeners.close(); },
          remove() { this.removed = true; },
        };
        nodes.push(node);
        return node;
      },
    },
  });
  vm.runInContext(strip(read("common/save-modal.js")), context);
  return { context, nodes };
}

test("save result is a top-layer dialog, uses text, waits for OK and never reloads", async () => {
  const { context, nodes } = harness();
  let acknowledged = false;
  const result = context.showSaveResult("<img onerror=alert(1)>\n保存しました。")
    .then(() => { acknowledged = true; });
  const [dialog, text, button] = nodes;
  assert.equal(dialog.tag, "dialog");
  assert.equal(dialog.open, true);
  assert.equal(dialog["aria-label"], "保存結果");
  assert.equal(text.textContent, "<img onerror=alert(1)>\n保存しました。");
  assert.equal(button.focused, true);
  await Promise.resolve();
  assert.equal(acknowledged, false);
  button.onclick();
  await result;
  assert.equal(acknowledged, true);
  assert.equal(dialog.removed, true);
});

test("dismissal cleans up the result dialog and permits another result", async () => {
  const { context, nodes } = harness();
  const first = context.showSaveResult("入力は残しています。");
  nodes[0].close();
  await first;
  const second = context.showSaveResult("保存しました。");
  assert.equal(nodes[3].open, true);
  nodes[5].onclick();
  await second;
  assert.equal(nodes[3].removed, true);
});

test("recent explicit save screens all import the common result modal", () => {
  for (const file of [
    "machines/machines.js", "schedule/daily-plan/daily-plan.js",
    "schedule/work-plan/work-plan.js", "admin/message/message.js",
    "admin/shift/config-page.js", "finance/finance.js",
  ]) {
    assert.match(read(file), /import \{ showSaveResult \} from "\/common\/save-modal.js\?v=20261105-result-1"/, file);
    assert.match(read(file), /await showSaveResult\(/, file);
  }
});

test("monthly work plan reports success only after PUT, preserves draft on failure and blocks duplicate saves", async () => {
  const button = { disabled: false };
  const messages = [];
  let fail = false, uploads = 0;
  const context = vm.createContext({
    console: { error() {} }, window: { addEventListener() {} },
    document: { getElementById: id => id === "save" ? button : { value: "memo" } },
    showSaveResult: async message => messages.push(message),
    fetch: async (url, options) => {
      if (options.method === "PUT") { uploads++; return { ok: !fail, status: fail ? 500 : 200 }; }
      return { ok: true, json: async () => ({ url: "https://fixture.invalid" }) };
    },
  });
  vm.runInContext(strip(read("schedule/work-plan/work-plan.js")), context);
  vm.runInContext('status=()=>{}; ym="2026-11"; data={days:{}}; dirty=true; loadReady=true;', context);
  const pending = context.save();
  await context.save();
  await pending;
  assert.equal(uploads, 1);
  assert.equal(vm.runInContext("dirty", context), false);
  assert.match(messages.at(-1), /保存しました/);
  fail = true;
  vm.runInContext("dirty=true", context);
  await context.save();
  assert.equal(vm.runInContext("dirty", context), true);
  assert.match(messages.at(-1), /入力は残しています/);
  assert.equal(button.disabled, false);
});

test("template completion appears only after the actual template upload succeeds", async () => {
  const messages = [];
  let success = true;
  const context = vm.createContext({
    window: { addEventListener() {} }, console, structuredClone, DEFAULT_TEMPLATES: [],
    showSaveResult: async message => messages.push(message),
    fetch: async (url, options) => options.method === "PUT"
      ? { ok: success, status: success ? 200 : 500 }
      : { ok: true, json: async () => ({ url: "https://fixture.invalid" }) },
  });
  vm.runInContext(strip(read("admin/message/message.js")), context);
  vm.runInContext("masters={templates:[]}; status=()=>{};", context);
  await context.saveMasters();
  assert.deepEqual(messages, ["定型文を保存しました。"]);
  success = false;
  await assert.rejects(context.saveMasters(), /保存に失敗/);
  assert.equal(messages.length, 1);
});

test("shift configuration waits for save acknowledgement before offering regeneration", async () => {
  const nodes = { save: { disabled: false }, "save-result": { textContent: "" } };
  const messages = [];
  let acknowledge, regenerated = false, fail = false;
  const context = vm.createContext({
    window: { addEventListener() {} }, confirm: () => true,
    document: { getElementById: id => nodes[id] },
    showSaveResult: message => {
      messages.push(message);
      return new Promise(resolve => { acknowledge = resolve; });
    },
    markRegenerated: () => { regenerated = true; },
    saveFixture: async () => {
      if (fail) throw new Error("network error");
      return { staff: 2, revision: '"v2"' };
    },
  });
  vm.runInContext(strip(read("admin/shift/config-page.js")), context);
  vm.runInContext("cfg={_revision:'\"v1\"'}; collectGlobals=()=>{}; collectStaff=()=>[]; renderEmployees=()=>{}; api=saveFixture; offerRegenerate=async()=>markRegenerated();", context);
  const pending = context.save();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(messages[0], /設定を保存しました/);
  assert.equal(regenerated, false);
  await context.save();
  assert.equal(messages.length, 1);
  acknowledge();
  await pending;
  assert.equal(regenerated, true);
  assert.equal(nodes.save.disabled, false);
  fail = true;
  const failed = context.save();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(messages.at(-1), /保存を確認できません/);
  acknowledge();
  await failed;
  assert.equal(nodes.save.disabled, false);
});

test("shift employee list preserves settings and does not infer a login", () => {
  function node(tag) {
    return {
      tag, children: [], dataset: {}, listeners: {}, value: "", parent: null,
      set innerHTML(value) { if (value === "") this.children = []; },
      setAttribute() {},
      appendChild(child) { child.parent = this; this.children.push(child); },
      addEventListener(type, fn) { this.listeners[type] = fn; },
      remove() { this.parent.children = this.parent.children.filter(child => child !== this); },
      querySelectorAll(selector) {
        const result = [];
        function visit(item) {
          if (selector === ".staff-card" && item.className === "staff-card") result.push(item);
          if (selector === '[data-field="login"]' && item.dataset.field === "login") result.push(item);
          item.children.forEach(visit);
        }
        this.children.forEach(visit);
        return result;
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0]; },
    };
  }
  const list = node("div");
  const result = node("p");
  const context = vm.createContext({
    window: { addEventListener() {} }, confirm: () => true, alert() {},
    document: {
      createElement: node,
      getElementById: id => ({ "staff-list": list, "save-result": result })[id],
    },
  });
  vm.runInContext(strip(read("admin/shift/config-page.js")), context);
  vm.runInContext(`workers = [
    {name:"alice", display:"Alice", active:true},
    {name:"bob", display:"Bob", active:false}
  ]; cfg = {staff:[
    {name:"Alice", hourly:1200, match:["Alice"], login:"", custom:"retained"},
    {name:"Bob", hourly:1300, match:["Bob"], login:"bob"},
    {name:"Missing", hourly:1400, login:"missing"}
  ]}; renderStaff();`, context);
  const snapshot = () => JSON.parse(JSON.stringify(context.collectStaff()));
  assert.equal(snapshot()[0].login, "");
  assert.equal(snapshot()[2].login, "missing");
  list.children[0].querySelector('[data-field="login"]').value = "alice";
  assert.deepEqual(snapshot()[0], {
    name: "Alice", hourly: 1200, match: ["Alice"], login: "alice", custom: "retained",
  });
  context.syncEmployment();
  assert.deepEqual(snapshot().map(item => item.name), ["Alice", "Missing"]);
});

test("shift employee table blocks opening while page edits are unsaved and exposes unresolved links", () => {
  const elements = {};
  function node() {
    return {
      children: [], listeners: {}, textContent: "",
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      addEventListener(type, fn) { this.listeners[type] = fn; },
    };
  }
  elements["employee-list"] = node();
  elements["employee-list-note"] = node();
  const opened = [], warnings = [];
  const context = vm.createContext({
    window: { addEventListener() {} },
    alert: message => warnings.push(message),
    document: { createElement: node, getElementById: id => elements[id] },
    openFixture: employee => opened.push(employee),
  });
  vm.runInContext(strip(read("admin/shift/config-page.js")), context);
  vm.runInContext(`employees=[{username:"alice",displayName:"Alice",employeeNumber:"Y01",employmentStatus:"on_leave"}];
    cfg={staff:[{name:"Unlinked",login:""},{name:"A",login:"alice"},{name:"B",login:"alice"}]};
    openDetails=openFixture; renderEmployees();`, context);
  const cells = elements["employee-list"].children[0].children;
  assert.equal(cells[0].textContent, "Y01");
  assert.equal(cells[2].textContent, "休職");
  assert.match(elements["employee-list-note"].textContent, /未連携.*複数/);
  const button = cells[1].children[0];
  vm.runInContext("dirty=true", context);
  button.listeners.click();
  assert.equal(opened.length, 0);
  assert.match(warnings[0], /未保存/);
  vm.runInContext("dirty=false", context);
  button.listeners.click();
  assert.equal(opened[0].username, "alice");
});

function shiftSortHarness(storage) {
  function node() {
    return {
      children: [], listeners: {}, attributes: {}, textContent: "",
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      addEventListener(type, fn) { this.listeners[type] = fn; },
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; },
    };
  }
  const heading = node(), button = node();
  button.closest = () => heading;
  const elements = {
    "employee-list": node(), "employee-list-note": node(),
    "employee-number-sort": button, "employee-sort-status": node(),
  };
  const context = vm.createContext({
    window: { addEventListener() {} }, console: { warn() {} }, localStorage: storage,
    document: { createElement: node, getElementById: id => elements[id] },
  });
  vm.runInContext(strip(read("common/sort-preference.js")), context);
  vm.runInContext(strip(read("admin/shift/config-page.js")), context);
  vm.runInContext(`employees=[
    {username:"ten", employeeNumber:"10"}, {username:"none", employeeNumber:""},
    {username:"two", employeeNumber:"2"}, {username:"one", employeeNumber:"1"}
  ]; cfg={staff:[]}; setupEmployeeSort(); renderEmployees();`, context);
  const order = () => elements["employee-list"].children.map(row => row.children[1].children[0].textContent);
  return { context, elements, heading, button, order };
}

test("shift employee number sorting persists direction and keeps missing numbers last", () => {
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const first = shiftSortHarness(storage);
  assert.deepEqual(first.order(), ["ten", "none", "two", "one"]);
  first.button.listeners.click();
  assert.deepEqual(first.order(), ["one", "two", "ten", "none"]);
  assert.equal(first.heading.attributes["aria-sort"], "ascending");
  first.button.listeners.click();
  assert.deepEqual(first.order(), ["ten", "two", "one", "none"]);
  assert.equal(first.heading.attributes["aria-sort"], "descending");
  assert.equal(vm.runInContext("dirty", first.context), false);
  const reloaded = shiftSortHarness(storage);
  assert.deepEqual(reloaded.order(), ["ten", "two", "one", "none"]);
  assert.equal(reloaded.heading.attributes["aria-sort"], "descending");
  reloaded.context.renderEmployees();
  assert.deepEqual(reloaded.order(), ["ten", "two", "one", "none"]);
});

test("shift employee sorting reports unavailable browser storage", () => {
  const page = shiftSortHarness({
    getItem() { return null; },
    setItem() { throw new Error("blocked"); },
  });
  page.button.listeners.click();
  assert.deepEqual(page.order(), ["one", "two", "ten", "none"]);
  assert.match(page.elements["employee-sort-status"].textContent, /保存できませんでした/);
});

test("shift configuration return links resolve to the page that opened them", () => {
  const pages = ["admin/access.html", "admin/shift/index.html"];
  for (const page of pages) {
    const html = read(page);
    const query = html.match(/config\.html\?return=([^"]+)/)[1];
    const context = vm.createContext({
      URL, URLSearchParams, document: { referrer: "" },
      location: { origin: "https://farm.invalid", pathname: "/admin/shift/config.html", search: `?return=${query}`, hash: "" },
      history: { length: 1 },
    });
    vm.runInContext(strip(read("common/navigation-back.js")), context);
    assert.equal(context.resolveBackTarget().path, `/${page}`);
  }
});
