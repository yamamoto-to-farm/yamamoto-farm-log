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
  const window = { currentRole: "admin", currentHuman: "admin", addEventListener(_event, handler) { onReady = handler; } };
  const browser = vm.createContext({
    window, document, console, USERS_API_BASE_URL: "/mock",
    ADMIN_ACCESS_CACHE_KEY: "cache",
    localStorage: { getItem: () => "session" },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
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

function cacheBrowser(state, { owner = "admin", sessionId = "session-1" } = {}) {
  function node() {
    return {
      style: {}, dataset: {}, hidden: false, value: "", listeners: {}, attributes: {}, children: [],
      addEventListener(event, handler) { this.listeners[event] = handler; },
      getAttribute(name) { return this.attributes[name] ?? null; },
      setAttribute(name, value) { this.attributes[name] = value; },
      replaceChildren(...children) { this.children = children; },
      appendChild(child) { this.children.push(child); },
      append(...children) { this.children.push(...children); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      showModal() {}, close() {}, reset() {}, scrollIntoView() {},
    };
  }
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, node());
      return elements.get(id);
    },
    createElement: node,
    createTextNode: text => ({ textContent: text }),
    querySelectorAll: () => [],
  };
  let onReady;
  const window = { currentRole: "admin", currentHuman: owner, addEventListener(_event, handler) { onReady = handler; } };
  const browser = vm.createContext({
    window, document, console: { warn() {}, error() {} },
    USERS_API_BASE_URL: "/mock", ADMIN_ACCESS_CACHE_KEY: "cache",
    localStorage: { getItem: () => sessionId },
    sessionStorage: {
      getItem: key => state.cache.get(key) ?? null,
      setItem: (key, value) => state.cache.set(key, value),
      removeItem: key => {
        if (state.blockRemove) throw new Error("storage blocked");
        state.cache.delete(key);
      },
    },
    verifyLocalAuth: async () => true,
    ensureToken: async () => "test",
    loadSortPreference: () => null,
    saveSortPreference: () => true,
    initializeEmployeeDetails: () => () => {},
    renderHeader() {},
    confirm: () => true,
    fetch: async (_url, options) => {
      const method = options.method || "GET";
      state.calls.push(method);
      if (method === "GET") {
        if (state.failGet) throw new Error("取得できません");
        return { ok: true, text: async () => JSON.stringify({ users: state.users }) };
      }
      if (state.postGate) await state.postGate;
      return { ok: true, text: async () => JSON.stringify({ temporaryPassword: "temporary" }) };
    },
  });
  vm.runInContext(source, browser);
  return { document, start: () => onReady() };
}

function newCacheState(users = []) {
  return { cache: new Map(), calls: [], users, failGet: false };
}

test("same-session revisit displays the cache without fetching; manual refresh fetches", async () => {
  const state = newCacheState();
  const first = cacheBrowser(state);
  await first.start();
  assert.deepEqual(state.calls, ["GET"]);
  const firstCache = JSON.parse(state.cache.get("cache"));
  assert.equal(firstCache.owner, "admin");
  assert.equal(firstCache.sessionId, "session-1");

  const second = cacheBrowser(state);
  await second.start();
  assert.deepEqual(state.calls, ["GET"]);
  assert.match(second.document.getElementById("users-last-updated").textContent, /キャッシュ表示/);
  await second.document.getElementById("reload-users-btn").listeners.click();
  assert.deepEqual(state.calls, ["GET", "GET"]);
  assert.doesNotMatch(second.document.getElementById("users-last-updated").textContent, /キャッシュ表示/);
});

test("cache is not reused across users or login sessions", async () => {
  const state = newCacheState();
  await cacheBrowser(state).start();
  await cacheBrowser(state, { owner: "other" }).start();
  await cacheBrowser(state, { owner: "other", sessionId: "session-2" }).start();
  assert.deepEqual(state.calls, ["GET", "GET", "GET"]);
  assert.equal(JSON.parse(state.cache.get("cache")).sessionId, "session-2");
});

test("unassigned Cognito users can be restored from cache", async () => {
  const state = newCacheState([{
    username: "user", displayName: "User", employeeNumber: "", enabled: true,
    profileComplete: true, role: null, roleState: "unassigned", employmentStatus: "active",
  }]);
  await cacheBrowser(state).start();
  const revisit = cacheBrowser(state);
  await revisit.start();
  assert.deepEqual(state.calls, ["GET"]);
  assert.match(revisit.document.getElementById("users-last-updated").textContent, /キャッシュ表示/);
});

test("after adding a user the list is reloaded and an unsuccessful reload leaves no stale cache", async () => {
  const state = newCacheState();
  const page = cacheBrowser(state);
  await page.start();
  for (const [id, value] of Object.entries({
    "new-username": "worker", "new-display-name": "Worker", "new-role": "worker",
  })) page.document.getElementById(id).value = value;
  await page.document.getElementById("create-user-form").listeners.submit({ preventDefault() {} });
  assert.deepEqual(state.calls, ["GET", "POST", "GET"]);
  assert.ok(state.cache.has("cache"));

  state.failGet = true;
  await page.document.getElementById("create-user-form").listeners.submit({ preventDefault() {} });
  assert.equal(state.cache.has("cache"), false);
  assert.match(page.document.getElementById("users-status").textContent, /作成されましたが、一覧を更新できません/);
});

test("changing an employee's enabled status reloads and replaces the cache", async () => {
  const state = newCacheState([{
    username: "worker", displayName: "Worker", employeeNumber: "", enabled: true,
    profileComplete: true, role: "worker", roleState: "assigned", employmentStatus: "active",
  }]);
  const page = cacheBrowser(state);
  await page.start();
  page.document.getElementById("status-username").value = "worker";
  page.document.getElementById("status-enabled").value = "false";
  await page.document.getElementById("account-status-form").listeners.submit({ preventDefault() {} });
  assert.deepEqual(state.calls, ["GET", "PATCH", "GET"]);
  assert.ok(state.cache.has("cache"));
});

test("a corrupt cache is ignored and replaced with a fresh listing", async () => {
  const state = newCacheState();
  state.cache.set("cache", "{invalid");
  const page = cacheBrowser(state);
  await page.start();
  assert.deepEqual(state.calls, ["GET"]);
  assert.deepEqual(JSON.parse(state.cache.get("cache")).users, []);
});

test("a manual refresh during an account update cannot persist stale data", async () => {
  const state = newCacheState();
  const page = cacheBrowser(state);
  await page.start();
  for (const [id, value] of Object.entries({
    "new-username": "worker", "new-display-name": "Worker", "new-role": "worker",
  })) page.document.getElementById(id).value = value;
  let release;
  state.postGate = new Promise(resolve => { release = resolve; });
  const saving = page.document.getElementById("create-user-form").listeners.submit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.cache.has("cache"), false);
  await page.document.getElementById("reload-users-btn").listeners.click();
  assert.equal(state.cache.has("cache"), false);
  release();
  await saving;
  assert.ok(state.cache.has("cache"));
  assert.deepEqual(state.calls, ["GET", "POST", "GET", "GET"]);
});

test("an existing cache that cannot be invalidated blocks a mutation", async () => {
  const state = newCacheState();
  const page = cacheBrowser(state);
  await page.start();
  state.blockRemove = true;
  for (const [id, value] of Object.entries({
    "new-username": "worker", "new-display-name": "Worker", "new-role": "worker",
  })) page.document.getElementById(id).value = value;
  await page.document.getElementById("create-user-form").listeners.submit({ preventDefault() {} });
  assert.deepEqual(state.calls, ["GET"]);
  assert.match(page.document.getElementById("create-user-status").textContent, /キャッシュを削除できないため変更できません/);
});
