const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

function createPage(logs) {
  const modals = [];
  const listeners = {};
  const rows = { innerHTML: "", replaceChildren() { this.innerHTML = ""; }, addEventListener: (name, callback) => { listeners[name] = callback; } };
  const elements = {
    field: {},
    start: {},
    end: {},
    type: {},
    "page-title": {},
    "rows": rows,
    "kpi-line": { innerHTML: "" },
  };
  const context = vm.createContext({
    URLSearchParams,
    location: { search: "?field=%E4%B8%89%E8%A7%92%E7%95%91&type=all", pathname: "/fields/work-logs.html" },
    document: { getElementById: id => elements[id] || null },
    fetch: async url => {
      const type = String(url).match(/\/logs\/([^/]+)\//)?.[1];
      if (typeof logs[type] === "number") return { ok: false, status: logs[type] };
      return { ok: true, json: async () => logs[type] || { years: {} } };
    },
    safeFieldName: value => value,
    setupSmartBackButton() {},
    showInfoModal: (title, html) => modals.push({ title, html }),
    console: { error() {}, warn() {} },
  });
  const source = readFileSync(join(__dirname, "..", "deploy", "fields", "work-logs.js"), "utf8")
    .replace(/^import .*;\s*$/gm, "")
    .replace(/\bexport\s+(?=async function)/g, "");
  vm.runInContext(source, context);

  return {
    elements,
    listeners,
    modals,
    finished: vm.runInContext("initFieldWorkLogsPage()", context),
  };
}

function entries(...items) {
  return { years: { "2026": { entries: items } } };
}

function clickUsage(listeners, index) {
  listeners.click({
    target: {
      closest: selector => selector === "[data-usage-index]"
        ? { dataset: { usageIndex: String(index) } }
        : null,
    },
  });
}

test("fertilizer row opens a modal with per-field kilograms", async () => {
  const page = createPage({
    fertilizer: entries({
      date: "2026-07-01",
      distributed: [{ name: "堆肥", amount_kg: 12.5 }],
    }),
  });
  await page.finished;

  assert.match(page.elements.rows.innerHTML, /使用量/);
  clickUsage(page.listeners, 0);
  assert.equal(page.modals[0].title, "施肥の使用量");
  assert.match(page.modals[0].html, /圃場：<\/strong>三角畑/);
  assert.match(page.modals[0].html, /堆肥<\/strong>：12\.5 kg/);
});

test("pesticide row displays both spray volume and pesticide quantity", async () => {
  const page = createPage({
    pesticide: entries({
      date: "2026-07-02",
      distributed: [{
        name: "薬剤A",
        pesticide_amount: 10,
        pesticide_unit: "ml",
        water_amount: 25,
        water_unit: "L",
        dilution_rate: 2500,
      }, {
        name: "薬剤B",
        spray_amount: 25,
        dilution_rate: 2500,
      }, {
        name: "粉剤",
        pesticide_unit: "g",
        water_amount: 25,
        dilution_rate: 2500,
      }],
    }),
  });
  await page.finished;

  clickUsage(page.listeners, 0);
  assert.equal(page.modals[0].title, "防除の使用量");
  assert.match(page.modals[0].html, /薬剤量：10 ml/);
  assert.match(page.modals[0].html, /散布液量：25 L/);
  assert.match(page.modals[0].html, /希釈倍率：2,500倍/);
  assert.match(page.modals[0].html, /薬剤B<\/strong>\s*<ul>\s*<li>薬剤量：10 ml/);
  assert.match(page.modals[0].html, /粉剤<\/strong>\s*<ul>\s*<li>薬剤量：未記録 g/);
});

test("legacy entries without distributed quantities report that data is unavailable", async () => {
  const page = createPage({
    fertilizer: entries({ date: "2026-07-01" }),
  });
  await page.finished;

  clickUsage(page.listeners, 0);
  assert.match(page.modals[0].html, /使用量の記録はありません/);
});

test("missing logs are empty but access errors are visible", async () => {
  const missing = createPage({ pesticide: 404 });
  await missing.finished;
  assert.match(missing.elements.rows.innerHTML, /該当する記録がありません/);
  const denied = createPage({ pesticide: 403 });
  await denied.finished;
  assert.match(denied.elements["kpi-line"].textContent, /取得できません.*403/);
});
