const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const read = file => readFileSync(join(__dirname, "..", "deploy", ...file.split("/")), "utf8");
const strip = source => source.replace(/^import[\s\S]*?;\r?\n/gm, "").replace(/^export /gm, "");
const record = changes => ({
  revision: 1, checkedDate: "2026-12-09", status: "good", memo: "crop note",
  months: [{ month: "2026-12", week: 3, remainingUnits: 20 }], ...changes,
});
function setup() {
  const context = vm.createContext({
    window: { currentRole: "admin" }, todayLocalYmd: () => "2026-12-09",
    safeFileName: value => String(value),
    loadJSON: async () => ({ schemaVersion: 1, lots: {} }),
    saveApiRequest: async () => ({ ok: true, json: async () => ({ ok: true, outlook: record({ revision: 2 }) }) }),
  });
  vm.runInContext(strip(read("common/planting-outlook.js")), context);
  return context;
}

test("monthly outlooks retain original plans while including lots moved across months", () => {
  const context = setup();
  const plantings = [{ plantingRef: "A", harvestPlanYM: "2026-12" }, { plantingRef: "B", harvestPlanYM: "2027-01" }];
  const outlooks = { lots: {
    A: record({ months: [{ month: "2027-01", week: null, remainingUnits: 30 }] }),
    B: record({ months: [{ month: "2026-12", week: null, remainingUnits: 10 }] }),
  } };
  assert.equal(context.selectMonthlyPlantings(plantings, outlooks, "2026-12").length, 2);
  assert.equal(context.selectMonthlyPlantings(plantings, outlooks, "2026-12", false).length, 1);
  assert.equal(context.remainingForMonth(outlooks.lots.A, "2026-12", "A", []).units, 0);
  assert.equal(plantings[0].harvestPlanYM, "2026-12");
});

test("remaining estimates subtract only later shipments of the same lot and month without double counting", () => {
  const context = setup();
  const weights = [
    { plantingRef: "A", shippingDate: "2026-12-09", bins: "10" },
    { plantingRef: "A", shippingDate: "2026-12-10", bins: "5" },
    { plantingRef: "B", shippingDate: "2026-12-10", bins: "90" },
    { plantingRef: "A", shippingDate: "2027-01-01", bins: "40" },
  ];
  assert.equal(context.remainingForMonth(record(), "2026-12", "A", weights).units, 15);
  weights.push({ plantingRef: "A", shippingDate: "2026-12-11", bins: "17" });
  const exceeded = context.remainingForMonth(record(), "2026-12", "A", weights);
  assert.equal(exceeded.units, 0);
  assert.equal(exceeded.overrun, true);
  weights[4].bins = "";
  assert.equal(context.remainingForMonth(record(), "2026-12", "A", weights), null);
  weights[4].bins = " ";
  assert.equal(context.remainingForMonth(record(), "2026-12", "A", weights), null);
  weights[4].bins = "1";
  weights[4].shippingDate = "2026-12-32";
  assert.throws(() => context.remainingForMonth(record(), "2026-12", "A", weights), /出荷日が不正/);
});

test("unknown and zero forecasts remain distinct and partial coverage never claims all lots are confirmed", () => {
  const context = setup();
  assert.equal(context.remainingForMonth(undefined, "2026-12", "A", []), null);
  assert.equal(context.remainingForMonth(record({ status: "unconfirmed" }), "2026-12", "A", []), null);
  assert.equal(context.remainingForMonth(record({ months: [{ month: "2026-12", week: null, remainingUnits: null }] }), "2026-12", "A", []), null);
  assert.equal(context.remainingForMonth(record({ status: "finished", months: [] }), "2026-12", "A", []).units, 0);
  const totals = context.monthlyOutlookTotal([
    { plantingRef: "A", harvestPlanYM: "2026-12" }, { plantingRef: "B", harvestPlanYM: "2026-12" },
  ], { lots: { A: record() } }, [], "2026-12");
  assert.equal(totals.units, 20);
  assert.equal(totals.unknown, 1);
  assert.equal(totals.count, 2);
});

test("outlook validation rejects ambiguous months, future or invalid dates, noninteger units and unfinished zeroing", () => {
  const context = setup();
  for (const invalid of [
    record({ checkedDate: "2026-02-30" }), record({ checkedDate: "2026-12-10" }),
    record({ status: "unknown" }), record({ status: "finished" }), record({ months: [] }),
    record({ months: [record().months[0], record().months[0]] }),
    record({ months: [{ month: "2026-12", week: null, remainingUnits: -1 }] }),
    record({ months: [{ month: "2026-12", week: null, remainingUnits: 1.5 }] }),
    record({ months: [{ month: "2026-11", week: null, remainingUnits: 20 }] }),
  ]) assert.throws(() => context.validateOutlook(invalid));
  assert.equal(context.validateOutlook(record({ status: "finished", months: [] })).status, "finished");
});

test("only missing outlook files are new documents; malformed files and save conflicts surface errors", async () => {
  const context = setup();
  context.loadJSON = async () => { const error = new Error("missing"); error.status = 404; throw error; };
  assert.equal(Object.keys((await context.loadPlantingOutlooks()).lots).length, 0);
  context.loadJSON = async () => { throw new Error("network error"); };
  await assert.rejects(context.loadPlantingOutlooks(), /network error/);
  context.loadJSON = async () => ({ lots: {} });
  await assert.rejects(context.loadPlantingOutlooks(), /形式が不正/);
  const original = record();
  let request;
  context.saveApiRequest = async (_path, body) => {
    request = body;
    return { ok: false, status: 409, json: async () => ({ error: "別の更新があります" }) };
  };
  await assert.rejects(context.savePlantingOutlook("A", original, 1), /別の更新/);
  assert.equal(request.revision, 1);
  assert.equal(request.plantingRef, "A");
  assert.equal(original.months[0].remainingUnits, 20);
  context.saveApiRequest = async () => ({ ok: false, status: 403, json: async () => ({ error: "権限がありません" }) });
  await assert.rejects(context.savePlantingOutlook("A", original, 1), /権限/);
  context.saveApiRequest = async () => ({ ok: true, json: async () => ({ ok: true }) });
  await assert.rejects(context.savePlantingOutlook("A", original, 1));
  context.window.currentRole = "worker";
  await assert.rejects(context.savePlantingOutlook("A", original, 1), /権限/);
});

test("shared planting modal retains the month's filter and updated outlook on return from detail", async () => {
  const context = setup();
  const nodes = {}, buttons = [];
  const node = () => ({
    isConnected: true, scrollTop: 0, scrollLeft: 0, textContent: "", innerHTML: "",
    appendChild() {}, remove() { this.isConnected = false; }, focus() {},
    querySelector: selector => nodes[selector.slice(1)] ||= node(),
    querySelectorAll: selector => selector === ".planting-plan-date" ? buttons : [],
  });
  context.document = {
    activeElement: { focus() {} }, getElementById: () => null,
    createElement: node, head: { appendChild() {} }, body: { appendChild() {} },
  };
  context.console = { error() {} };
  context.escape = vm.runInContext("escapeOutlookHtml", context);
  context.loadPlantingOutlooks = async () => ({ schemaVersion: 1, lots: {} });
  context.calcAreaTanFromPlantingRow = () => 1.25;
  context.printInline = () => {};
  context.loadCSV = async () => [];
  context.normalizeKeys = rows => rows;
  let options, focused = false;
  context.showPlantingDetailModal = async (_ref, value) => { options = value; };
  vm.runInContext(strip(read("common/planting-plan-modal.js")), context);
  buttons.push({ dataset: { ref: "A" }, focus() { focused = true; } });
  await context.showMonthlyPlantingModal({
    month: "2026-12", plantingRows: [{ plantingRef: "A", plantDate: "2026-08-21", field: "<field>", variety: "V",
      quantity: "100", harvestPlanYM: "2026-12" }], seedRows: [], weightRows: [],
  });
  const content = nodes["planting-plan-content"];
  assert.match(content.innerHTML, /&lt;field&gt;/);
  assert.match(content.innerHTML, /1\.25/);
  content.scrollTop = 90;
  await buttons[0].onclick();
  await options.onSaved(record());
  assert.equal(content.scrollTop, 90);
  assert.match(content.innerHTML, /20基/);
  assert.match(nodes["planting-plan-title"].textContent, /2026-12/);
  assert.match(content.innerHTML, /順調/);
  options.onClose();
  assert.equal(focused, true);
});

test("detail editor preserves conflicts, blocks closing during saves and updates its parent only after confirmed persistence", async () => {
  const context = setup(), controls = {}, monthRows = [];
  const control = () => ({ value: "", disabled: false, textContent: "", children: [], appendChild(child) { this.children.push(child); } });
  const editor = {
    isConnected: true, innerHTML: "",
    querySelector: selector => controls[selector] ||= control(),
    querySelectorAll: () => monthRows,
  };
  let modalOptions, savedToParent, pending, calls = 0;
  context.confirm = () => false;
  context.console = { error() {} };
  context.document = {
    getElementById: id => id === "planting-outlook-editor" ? editor : undefined,
    createElement: () => {
      const inputs = {};
      const row = { innerHTML: "", querySelector: selector => inputs[selector] ||= control() };
      return row;
    },
    head: { appendChild() {} },
  };
  context.showInfoModal = (_title, _html, options) => { modalOptions = options; };
  context.loadCSV = async path => path.includes("/planting/") ? [{ plantingRef: "A", harvestPlanYM: "2026-12", quantity: "100" }] : [];
  context.normalizeKeys = rows => rows;
  context.loadJSON = async () => ({ schemaVersion: 1, lots: { A: record() } });
  vm.runInContext(strip(read("common/planting-detail.js")), context);
  await context.showPlantingDetailModal("A", { onSaved: value => { savedToParent = value; } });
  const row = controls["#outlook-months"].children[0];
  monthRows.push(row);
  row.querySelector(".outlook-month").value = "2026-12";
  row.querySelector(".outlook-week").value = "3";
  row.querySelector(".outlook-units").value = "17";
  editor.querySelector("#outlook-status").value = "good";
  editor.querySelector("#outlook-date").value = "2026-12-09";
  editor.querySelector("#outlook-memo").value = "  revised crop  ";
  editor.oninput();
  context.saveApiRequest = async () => ({ ok: false, status: 409, json: async () => ({ error: "別の更新があります" }) });
  await controls["#outlook-save"].onclick();
  assert.match(controls["#outlook-save-status"].textContent, /別の更新.*\n入力は残しています/);
  assert.equal(row.querySelector(".outlook-units").value, "17");
  assert.equal(modalOptions.beforeClose(), false);
  assert.equal(savedToParent, undefined);
  context.saveApiRequest = async (_path, body) => {
    calls++;
    assert.equal(body.revision, 1);
    assert.equal(body.outlook.memo, "revised crop");
    return new Promise(resolve => { pending = () => resolve({
      ok: true, json: async () => ({ ok: true, outlook: record({ ...body.outlook, revision: 2 }) }),
    }); });
  };
  const save = controls["#outlook-save"].onclick();
  await controls["#outlook-save"].onclick();
  assert.equal(calls, 1);
  assert.equal(controls["#outlook-fields"].disabled, true);
  assert.equal(modalOptions.beforeClose(), false);
  pending();
  await save;
  assert.equal(savedToParent.revision, 2);
  assert.equal(savedToParent.months[0].remainingUnits, 17);
  assert.equal(controls["#outlook-save-status"].textContent, "保存しました。");
  assert.equal(controls["#outlook-fields"].disabled, false);
  assert.equal(modalOptions.beforeClose(), true);
});
