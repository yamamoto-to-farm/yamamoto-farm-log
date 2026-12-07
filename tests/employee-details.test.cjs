const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const root = join(__dirname, "..", "deploy", "admin");
const staffSource = readFileSync(join(root, "shift", "staff-fields.js"), "utf8").replace("export ", "");
const detailsSource = readFileSync(join(root, "employee-details.js"), "utf8")
  .replace(/^import .*;\r?\n/gm, "").replace("export ", "");
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(staff, options = {}) {
  const elements = new Map();
  function node() {
    return {
      value: "", hidden: false, checked: false, children: [], listeners: {},
      classList: { toggle() {} },
      setAttribute() {}, focus() {},
      addEventListener(type, fn) { this.listeners[type] = fn; },
      appendChild(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      get childElementCount() { return this.children.length; },
      showModal() { this.open = true; },
      close() { this.open = false; this.listeners.close?.(); },
    };
  }
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, node());
      return elements.get(id);
    },
    createElement: node,
  };
  const form = document.getElementById("detail-shift-form");
  const fields = Object.fromEntries(["name", "hourly", "target", "protected", "match", "latest", "unavailable"].map(name => [name, node()]));
  const weekdays = ["月", "火", "水", "木", "金", "土", "日"].map(value => ({ value, checked: false }));
  form.querySelector = selector => fields[selector.match(/data-field="([^"]+)"/)[1]];
  form.querySelectorAll = selector => selector.includes(":checked") ? weekdays.filter(box => box.checked) : weekdays;
  const state = {
    config: { base_hourly: 1250, staff, _revision: '"v1"' },
    members: options.members || [{ worker: "alice", name: "Alice", linked: false, pending: null }],
    posts: [], lineCalls: [], userCalls: [], conflict: false, allowConfirm: true,
  };
  const context = vm.createContext({
    document, console, structuredClone, Intl, Date,
    confirm: () => state.allowConfirm,
    config: { api: "/api" },
    ensureToken: async () => "test",
    navigator: { clipboard: { writeText: async () => {} } },
    lineApi: async (action, body) => {
      state.lineCalls.push({ action, body });
      if (!action) return { members: state.members, jobs: [] };
      if (state.lineError) throw new Error("通信エラー");
      if (action === "issue") return { registration_message: "registration-code" };
      if (action === "approve") state.members[0] = { ...state.members[0], pending: null, linked: true, display_name: "LINE Alice" };
      if (action === "unlink") state.members[0] = { ...state.members[0], pending: null, linked: false };
      return { saved: true };
    },
    fetch: async (url, request) => {
      if (url.endsWith("/shift/config") && request.method === "GET") return { ok: true, json: async () => structuredClone(state.config) };
      if (url.endsWith("/shift/config")) {
        state.posts.push(JSON.parse(request.body));
        if (state.conflict) return { ok: false, status: 409, json: async () => ({ message: "競合しました。読み直してください。" }) };
        state.config = { ...JSON.parse(request.body), _revision: '"v2"' };
        return { ok: true, json: async () => ({ saved: true, revision: '"v2"' }) };
      }
      if (url.endsWith("/shift/months")) return { ok: true, json: async () => ({ months: [] }) };
      throw new Error(`unexpected API ${url}`);
    },
  });
  vm.runInContext(`${staffSource}\n${detailsSource}`, context);
  const open = context.initializeEmployeeDetails({
    shiftOnly: Boolean(options.shiftOnly),
    onShiftSaved: options.onShiftSaved,
    request: async (path, request) => {
      state.userCalls.push({ path, request });
      return { temporaryPassword: "temporary" };
    },
    renderTemporaryPassword: (username, password, target) => target.appendChild({ username, password }),
  });
  const element = id => document.getElementById(id);
  async function fire(id, type = "click") {
    element(id).listeners[type]({ preventDefault() {} });
    await flush();
    await flush();
  }
  return { open, state, element, fields, weekdays, fire };
}

test("shift-only dialog saves through the shared form and refreshes the parent", async () => {
  let refreshed = 0;
  const f = fixture([{ name: "Alice", hourly: 1300, login: "alice" }], {
    shiftOnly: true, onShiftSaved: async () => { refreshed++; },
  });
  f.open({ username: "alice", displayName: "Alice" });
  await flush();
  await flush();
  assert.equal(f.element("detail-account").textContent, "Alice");
  assert.equal(f.element("detail-shift-save").hidden, false);
  f.fields.hourly.value = "1450";
  await f.fire("detail-shift-form", "submit");
  assert.equal(f.state.posts[0].staff[0].hourly, 1450);
  assert.equal(refreshed, 1);
  assert.equal(f.state.lineCalls.length, 0);
  assert.equal(f.state.userCalls.length, 0);
});

test("shift-only dialog reports a failed parent refresh after a successful save", async () => {
  const f = fixture([{ name: "Alice", hourly: 1300, login: "alice" }], {
    shiftOnly: true,
    onShiftSaved: async () => { throw new Error("個別設定は保存済みですが、画面を更新できません。読み直してください。"); },
  });
  f.open({ username: "alice", displayName: "Alice" });
  await flush();
  await f.fire("detail-shift-form", "submit");
  assert.equal(f.state.posts.length, 1);
  assert.match(f.element("detail-shift-status").textContent, /保存済み.*読み直して/);
});

test("existing unlinked staff is explicitly selected and saved with a revision", async () => {
  const f = fixture([{ name: "Existing", hourly: 1300, login: "", custom: "preserved" }]);
  f.open({ username: "alice", displayName: "Alice" });
  await flush();
  assert.equal(f.element("detail-shift-form").hidden, true);
  assert.equal(f.element("detail-shift-save").hidden, true);
  assert.equal(f.element("detail-shift-inherit").hidden, false);
  assert.equal(f.element("detail-shift-choice-area").hidden, true);
  assert.equal(f.state.posts.length, 0);
  await f.fire("detail-shift-inherit");
  assert.equal(f.element("detail-shift-choice-area").hidden, false);
  assert.deepEqual(f.element("detail-shift-choice").children.map(item => item.value), ["", "0"]);
  f.element("detail-shift-choice").value = "0";
  await f.fire("detail-shift-choice", "change");
  assert.equal(f.element("detail-shift-save").hidden, false);
  assert.equal(f.fields.name.value, "Existing");
  assert.equal(f.state.posts.length, 0);
  f.fields.hourly.value = "1450";
  await f.fire("detail-shift-form", "submit");
  assert.equal(f.state.posts[0].staff[0].login, "alice");
  assert.equal(f.state.posts[0].staff[0].hourly, 1450);
  assert.equal(f.state.posts[0].staff[0].custom, "preserved");
  assert.equal(f.state.posts[0]._revision, '"v1"');
  await f.fire("detail-shift-form", "submit");
  assert.equal(f.state.posts[1]._revision, '"v2"');
});

test("new staff and conflicting updates preserve input without overwriting", async () => {
  const f = fixture([{ name: "Other", hourly: 1300, login: "other" }]);
  f.open({ username: "alice", displayName: "Alice" });
  await flush();
  assert.equal(f.element("detail-shift-inherit").hidden, true);
  assert.equal(f.element("detail-shift-form").hidden, true);
  assert.equal(f.state.posts.length, 0);
  await f.fire("detail-shift-add");
  assert.equal(f.element("detail-shift-form").hidden, false);
  assert.equal(f.element("detail-shift-link").hidden, true);
  assert.equal(f.state.posts.length, 0);
  f.fields.hourly.value = "1500";
  await f.fire("detail-shift-form", "submit");
  assert.equal(f.state.posts[0].staff[1].name, "Alice");
  assert.equal(f.state.posts[0].staff[1].login, "alice");
  f.state.conflict = true;
  f.fields.hourly.value = "1600";
  await f.fire("detail-shift-form", "submit");
  assert.equal(f.state.config.staff[1].hourly, 1500);
  assert.equal(f.fields.hourly.value, "1600");
  assert.match(f.element("detail-shift-status").textContent, /競合/);
});

test("reloading a new unsaved shift can be cancelled", async () => {
  const f = fixture([{ name: "Existing", hourly: 1300, login: "" }]);
  f.open({ username: "alice", displayName: "Alice" });
  await flush();
  await f.fire("detail-shift-add");
  f.fields.hourly.value = "1450";
  await f.fire("detail-shift-form", "input");
  f.state.allowConfirm = false;
  await f.fire("detail-shift-reload");
  assert.equal(f.fields.hourly.value, "1450");
  assert.equal(f.element("detail-shift-form").hidden, false);
  assert.equal(f.state.posts.length, 0);
  f.state.allowConfirm = true;
  await f.fire("detail-shift-reload");
  assert.equal(f.element("detail-shift-form").hidden, true);
  assert.equal(f.element("detail-shift-inherit").hidden, false);
});

test("duplicate staff links are not editable", async () => {
  const f = fixture([{ name: "One", login: "alice" }, { name: "Two", login: "alice" }]);
  f.open({ username: "alice", displayName: "Alice" });
  await flush();
  assert.equal(f.element("detail-shift-form").hidden, true);
  assert.equal(f.element("detail-shift-save").hidden, true);
  assert.match(f.element("detail-shift-status").textContent, /複数/);
});

test("shift actions follow the active tab and save the selected weekdays", async () => {
  const f = fixture([{ name: "Alice", hourly: 1250, login: "alice", fixed_weekdays: ["水"] }]);
  f.open({ username: "alice", displayName: "Alice" });
  await flush();
  assert.equal(f.element("detail-shift-status").textContent, "この従業員の労働条件等を設定します。");
  assert.equal(f.element("detail-shift-save").hidden, false);
  assert.equal(f.weekdays[2].checked, true);
  f.weekdays[2].checked = false;
  f.weekdays[5].checked = true;
  f.fields.name.value = "Calendar Alice";
  await f.fire("detail-shift-form", "submit");
  assert.equal(f.state.posts[0].staff[0].name, "Calendar Alice");
  assert.deepEqual(f.state.posts[0].staff[0].fixed_weekdays, ["土"]);
  await f.fire("detail-tab-line");
  assert.equal(f.element("detail-shift-save").hidden, true);
  assert.equal(f.element("detail-shift-reload").hidden, true);
  await f.fire("detail-tab-shift");
  assert.equal(f.element("detail-shift-save").hidden, false);
  assert.equal(f.element("detail-shift-reload").hidden, false);
});

test("LINE issue, approve and unlink use the selected user and password stays in the dialog", async () => {
  const f = fixture([{ name: "Alice", hourly: 1250, login: "alice" }]);
  f.open({ username: "alice", displayName: "Alice" });
  await flush();
  await f.fire("detail-tab-line");
  await f.fire("detail-line-issue");
  assert.equal(f.element("detail-line-code").value, "registration-code");
  assert.equal(f.state.lineCalls.find(call => call.action === "issue").body.worker, "alice");
  f.state.members[0].pending = { id: "p1", display_name: "LINE Alice" };
  await f.fire("detail-line-reload");
  await f.fire("detail-line-approve");
  assert.equal(f.state.lineCalls.find(call => call.action === "approve").body.pending_id, "p1");
  assert.match(f.element("detail-line-state").textContent, /登録済み/);
  await f.fire("detail-line-unlink");
  assert.equal(f.state.lineCalls.find(call => call.action === "unlink").body.confirm, true);
  await f.fire("detail-tab-password");
  await f.fire("detail-password-reset");
  assert.equal(f.state.userCalls[0].path, "/users/alice/temporary-password");
  assert.equal(f.element("detail-password-result").children[0].password, "temporary");
  await f.fire("detail-close");
  assert.equal(f.element("detail-password-result").children.length, 0);
});

test("LINE failure clears old code and requires a fresh state before another action", async () => {
  const f = fixture([{ name: "Alice", hourly: 1250, login: "alice" }]);
  f.open({ username: "alice", displayName: "Alice" });
  await flush();
  await f.fire("detail-tab-line");
  await f.fire("detail-line-issue");
  f.state.lineError = true;
  await f.fire("detail-line-issue");
  assert.equal(f.element("detail-line-code").value, "");
  assert.equal(f.element("detail-line-issue").hidden, true);
  assert.match(f.element("detail-line-status").textContent, /状態を再取得/);
});

test("accounts outside LINE's eligible members cannot issue or unlink", async () => {
  const f = fixture([{ name: "Alice", hourly: 1250, login: "alice" }], { members: [] });
  f.open({ username: "alice", displayName: "Alice" });
  await flush();
  await f.fire("detail-tab-line");
  assert.equal(f.element("detail-line-issue").hidden, true);
  assert.equal(f.element("detail-line-unlink").hidden, true);
  assert.match(f.element("detail-line-state").textContent, /対象外/);
});
