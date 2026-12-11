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
    localStorage: { getItem: () => null, setItem() {} },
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

test("plant-count assistance rounds down with a remainder and rejects invalid conversion inputs", () => {
  const context = setup();
  assert.equal(context.calculateOutlookUnits(5056, 120).units, 42);
  assert.equal(context.calculateOutlookUnits(5056, 120).extraPlants, 16);
  assert.equal(context.calculateOutlookUnits(0, 120).units, 0);
  assert.equal(context.calculateOutlookUnits(119, 120).units, 0);
  for (const [plants, perUnit] of [[-1, 120], [1.5, 120], [100, 0], [100, -1], [100, 1.5],
    [NaN, 120], [100, Infinity], [Number.MAX_SAFE_INTEGER + 1, 120], [100, Number.MAX_SAFE_INTEGER + 1]]) {
    assert.throws(() => context.calculateOutlookUnits(plants, perUnit), /整数/);
  }
});

test("container capacity counts rows and layers using decimal centimetres without rounding division errors", () => {
  const { calculateContainerCapacity } = setup();
  const dimensions = { widthCm: 120, depthCm: 100, heightCm: 80, diameterCm: 25, cabbageHeightCm: 20 };
  const result = calculateContainerCapacity(dimensions);
  assert.deepEqual({ ...result }, { across: 4, deep: 4, layers: 4, count: 64 });
  assert.equal(calculateContainerCapacity({
    widthCm: 0.3, depthCm: 0.3, heightCm: 0.3, diameterCm: 0.1, cabbageHeightCm: 0.1,
  }).count, 27);
  assert.equal(calculateContainerCapacity({ ...dimensions, diameterCm: 121 }).count, 0);
  assert.equal(calculateContainerCapacity({ ...dimensions, cabbageHeightCm: 81 }).count, 0);
  for (const key of Object.keys(dimensions)) {
    for (const invalid of [0, -1, 25.55, NaN, Infinity, "25", true, null, 1e15]) {
      assert.throws(() => calculateContainerCapacity({ ...dimensions, [key]: invalid }), /寸法/);
    }
  }
  assert.throws(() => calculateContainerCapacity({
    widthCm: 10000000, depthCm: 10000000, heightCm: 10000000, diameterCm: 0.1, cabbageHeightCm: 0.1,
  }), /大きすぎ/);
});

test("monthly allocations deduct earlier rows, distinguish blanks, and flag totals over the reference", () => {
  const context = setup();
  const allocation = context.outlookAllocation(40, [10, 20, null, 0]);
  assert.deepEqual(Array.from(allocation.rows, row => row.remaining), [30, 10, 10, 10]);
  assert.equal(allocation.rows[2].units, null);
  assert.equal(allocation.remaining, 10);
  assert.equal(allocation.overrun, false);
  assert.equal(context.outlookAllocation(40, [25, 20]).remaining, -5);
  assert.equal(context.outlookAllocation(40, [25, 20]).overrun, true);
  assert.equal(context.outlookAllocation(40, [25]).remaining, 15);
  assert.equal(context.outlookAllocation(null, [10]).remaining, null);
  assert.equal(context.outlookAllocation(0, [0]).remaining, 0);
  assert.throws(() => context.validateOutlook(record({ estimatedTotalUnits: 19 })), /全体の見込み基数を超え/);
  assert.equal(context.validateOutlook(record({ estimatedTotalUnits: 20 })).estimatedTotalUnits, 20);
  for (const invalid of [-1, true, "40", 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => context.validateOutlook(record({ estimatedTotalUnits: invalid })), /全体の見込み基数/);
  }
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
  context.saveApiRequest = async () => ({ ok: true, json: async () => ({ ok: true, outlook: record({ revision: 2 }) }) });
  await assert.rejects(context.savePlantingOutlook("A", record({ estimatedTotalUnits: 40 }), 1), /全体の見込み基数の保存を確認できません/);
  context.window.currentRole = "worker";
  await assert.rejects(context.savePlantingOutlook("A", original, 1), /権限/);
});

test("monthly list opens separate detail and outlook dialogs and preserves refreshed values", async () => {
  const context = setup();
  const nodes = {}, buttons = [];
  const node = () => ({
    isConnected: true, scrollTop: 0, scrollLeft: 0, textContent: "", innerHTML: "",
    appendChild() {}, remove() { this.isConnected = false; }, focus() {},
    querySelector: selector => nodes[selector.slice(1)] ||= node(),
    querySelectorAll: selector => selector === ".planting-plan-link" ? buttons : [],
  });
  context.document = {
    activeElement: { focus() {} }, getElementById: () => null,
    createElement: node, head: { appendChild() {} }, body: { appendChild() {} },
  };
  context.console = { error() {} };
  context.escape = vm.runInContext("escapeOutlookHtml", context);
  context.loadPlantingOutlooks = async () => ({ schemaVersion: 1, lots: {} });
  context.calcAreaTanFromPlantingRow = () => 1.25;
  let printArgs;
  context.printInline = (...args) => { printArgs = args; };
  context.loadCSV = async () => [];
  context.normalizeKeys = rows => rows;
  let options, focused = false, opened;
  context.showPlantingDetailModal = async (_ref, value) => { opened = "detail"; options = value; };
  context.showPlantingOutlookModal = async (_ref, value) => { opened = "outlook"; options = value; };
  vm.runInContext(strip(read("common/planting-plan-modal.js")), context);
  buttons.push({ dataset: { ref: "A", kind: "date" }, focus() { focused = true; } },
    ...["outlook", "remaining", "status", "checked"].map(kind => ({ dataset: { ref: "A", kind }, focus() { focused = true; } })));
  await context.showMonthlyPlantingModal({
    month: "2026-12", plantingRows: [{ plantingRef: "A", plantDate: "2026-08-21", field: "<field>", variety: "V",
      quantity: "100", harvestPlanYM: "2026-12" }], seedRows: [], weightRows: [],
  });
  const content = nodes["planting-plan-content"];
  assert.match(content.innerHTML, /&lt;field&gt;/);
  assert.match(content.innerHTML, /1\.25/);
  assert.match(content.innerHTML, /収穫予定\(作付け計画\)/);
  assert.match(content.innerHTML, /収穫見込み\(月・週\)/);
  assert.match(content.innerHTML, /2026-12の残り見込み\(基\)/);
  assert.match(content.innerHTML, /未入力/);
  assert.match(content.innerHTML, /<th>作況<\/th><th>確認日<\/th>/);
  assert.doesNotMatch(content.innerHTML, /取得エラー|未確認・取得不可/);
  nodes["planting-plan-print-btn"].onclick();
  assert.equal(printArgs[2].pageSize, "A4 landscape");
  assert.match(printArgs[2].extraCss, /planting-plan-link.*display: inline !important/);
  assert.match(printArgs[2].extraCss, /tfoot\s*\{\s*display:\s*table-row-group/);
  assert.match(printArgs[2].extraCss, /#print-root > h1\s*\{\s*display:\s*none/);
  assert.doesNotMatch(content.innerHTML, /class="planting-plan-table"/);
  content.scrollTop = 90;
  await buttons[0].onclick();
  assert.equal(opened, "detail");
  assert.equal(options.onSaved, undefined);
  options.onClose();
  for (const button of buttons.slice(1)) {
    await button.onclick();
    assert.equal(opened, "outlook");
    options.onClose();
  }
  await buttons[1].onclick();
  await options.onSaved(record());
  assert.equal(content.scrollTop, 90);
  assert.match(content.innerHTML, /20基/);
  assert.match(nodes["planting-plan-title"].textContent, /2026-12/);
  assert.match(content.innerHTML, /順調/);
  options.onClose();
  assert.equal(focused, true);
  context.loadPlantingOutlooks = async () => { throw new Error("network error"); };
  await nodes["planting-plan-reload"].onclick();
  assert.match(content.innerHTML, /取得エラー/);
  assert.doesNotMatch(content.innerHTML, /未入力/);
  assert.match(nodes["planting-plan-error"].textContent, /作況を取得できません/);
  context.loadPlantingOutlooks = async () => ({ schemaVersion: 1, lots: { A: record({ status: "unconfirmed" }) } });
  await nodes["planting-plan-reload"].onclick();
  assert.match(content.innerHTML, /未確認/);
  assert.doesNotMatch(content.innerHTML, /取得エラー|未入力/);
  context.loadPlantingOutlooks = async () => ({ schemaVersion: 1, lots: { A: record() } });
  context.loadCSV = async () => { throw new Error("shipping unavailable"); };
  await context.showMonthlyPlantingModal({
    month: "2026-12", plantingRows: [{ plantingRef: "A", harvestPlanYM: "2026-12" }], seedRows: [],
  });
  assert.match(content.innerHTML, /取得エラー/);
  assert.match(content.innerHTML, /順調/);
  assert.match(nodes["planting-plan-error"].textContent, /出荷記録を取得できません/);
});

test("calculator uses planted quantity for the overall reference and applies only on confirmation", () => {
  const context = setup(), controls = {};
  const control = () => ({ value: "", disabled: false, textContent: "", focus() {} });
  let closed, dialog, applied, focused = false;
  const trigger = { isConnected: true, focus() { focused = true; } };
  context.document = {
    createElement: () => (dialog = {
      innerHTML: "", setAttribute() {}, querySelector: selector => controls[selector] ||= control(),
      addEventListener(event, handler) { if (event === "close") closed = handler; },
      showModal() { this.open = true; }, close() { this.open = false; closed(); },
      remove() { this.removed = true; },
    }),
    body: { appendChild() {} },
  };
  vm.runInContext(strip(read("common/planting-detail.js")), context);
  const open = () => context.showOutlookCalculator({
    planting: { quantity: "5056" }, trigger,
    onApply: units => { applied = units; },
  });
  open();
  assert.match(dialog.innerHTML, /定植株数：5056/);
  assert.doesNotMatch(dialog.innerHTML, /id="outlook-calc-plants"/);
  controls["#outlook-calc-per-unit"].value = "120";
  dialog.oninput();
  assert.equal(dialog.open, true);
  assert.match(controls["#outlook-calc-result"].textContent, /42基.*16株/);
  assert.equal(applied, undefined);
  controls["#outlook-calc-cancel"].onclick();
  assert.equal(applied, undefined);
  assert.equal(dialog.removed, true);
  assert.equal(focused, true);
  open();
  for (const invalid of ["", "0", "-1", "1.5", "1e2"]) {
    controls["#outlook-calc-per-unit"].value = invalid;
    controls["#outlook-calc-apply"].onclick();
    assert.equal(controls["#outlook-calc-apply"].disabled, true);
    assert.equal(applied, undefined);
    assert.equal(dialog.open, true);
  }
  controls["#outlook-calc-per-unit"].value = "120";
  controls["#outlook-calc-apply"].onclick();
  assert.equal(applied, 42);
  assert.equal(dialog.open, false);
});

test("capacity assistance applies explicitly, preserves manual corrections, and restores browser conditions and measurements", () => {
  const context = setup();
  let stored = null, controls, dialog, applied, closed;
  const control = () => ({ value: "", disabled: false, textContent: "", focus() {} });
  context.localStorage = { getItem: () => stored, setItem: (_key, value) => { stored = value; } };
  context.document = {
    createElement: () => {
      controls = {};
      return dialog = {
        innerHTML: "", setAttribute() {}, querySelector: selector => controls[selector] ||= control(),
        addEventListener(_event, handler) { closed = handler; }, remove() {},
        showModal() { this.open = true; }, close() { this.open = false; closed(); },
      };
    },
    body: { appendChild() {} },
  };
  vm.runInContext(strip(read("common/planting-detail.js")), context);
  const open = () => context.showOutlookCalculator({
    planting: { quantity: "5056" }, trigger: { isConnected: false }, onApply: value => { applied = value; },
  });
  const input = (id, value) => { controls[`#${id}`].value = value; dialog.oninput(); };
  const dimensions = { widthCm: "120", depthCm: "100", heightCm: "80", diameterCm: "25", cabbageHeightCm: "20" };
  open();
  assert.equal(controls["#outlook-capacity-use"].disabled, true);
  for (const [key, value] of Object.entries(dimensions)) input(`outlook-dimension-${key}`, value);
  assert.match(controls["#outlook-capacity-result"].textContent, /64玉.*横4玉×奥4玉×4段/);
  assert.equal(controls["#outlook-calc-per-unit"].value, "");
  assert.equal(applied, undefined);
  assert.equal(stored, null);
  controls["#outlook-capacity-use"].onclick();
  assert.equal(controls["#outlook-calc-per-unit"].value, "64");
  assert.match(controls["#outlook-calc-result"].textContent, /79基.*0株/);
  input("outlook-calc-per-unit", "70");
  input("outlook-dimension-diameterCm", "20");
  assert.match(controls["#outlook-capacity-result"].textContent, /120玉/);
  assert.equal(controls["#outlook-calc-per-unit"].value, "70");
  input("outlook-dimension-diameterCm", "25");
  input("outlook-capacity-actual", "70");
  assert.match(controls["#outlook-capacity-comparison"].textContent, /概算64玉／実測70玉.*差\+6玉.*1.09倍/);
  controls["#outlook-actual-save"].onclick();
  const sample = JSON.parse(stored).measurement;
  assert.equal(sample.actualCount, 70);
  assert.equal(sample.recordedDate, "2026-12-09");
  input("outlook-dimension-widthCm", "150");
  controls["#outlook-capacity-save"].onclick();
  assert.deepEqual(JSON.parse(stored).measurement, sample);
  assert.equal(JSON.parse(stored).dimensions.widthCm, 150);
  controls["#outlook-calc-cancel"].onclick();
  assert.equal(applied, undefined);
  open();
  assert.equal(controls["#outlook-dimension-widthCm"].value, "150");
  assert.equal(controls["#outlook-dimension-diameterCm"].value, "25");
  assert.equal(controls["#outlook-calc-per-unit"].value, "");
  assert.equal(controls["#outlook-capacity-actual"].value, "");
  assert.match(controls["#outlook-capacity-last"].textContent, /120×100×80cm.*概算64玉／実測70玉/);
  input("outlook-capacity-actual", "72");
  controls["#outlook-actual-use"].onclick();
  assert.equal(controls["#outlook-calc-per-unit"].value, "72");
  assert.match(controls["#outlook-calc-result"].textContent, /70基.*16株/);
  controls["#outlook-calc-apply"].onclick();
  assert.equal(applied, 70);
  assert.equal(dialog.open, false);
  assert.equal(JSON.parse(stored).measurement.actualCount, 70);
});

test("invalid dimensions, measurements, and browser storage failures do not block manual calculation or claim a save", () => {
  const context = setup(), controls = {}, warnings = [];
  let dialog, closed, applied, stored = "{broken";
  context.console = { warn: (...args) => warnings.push(args) };
  context.localStorage = {
    getItem: () => stored,
    setItem: () => { throw new Error("storage full"); },
  };
  context.document = {
    createElement: () => dialog = {
      innerHTML: "", setAttribute() {}, querySelector: selector => controls[selector] ||= { value: "", focus() {} },
      addEventListener(_event, handler) { closed = handler; }, remove() {}, showModal() {}, close() { closed(); },
    },
    body: { appendChild() {} },
  };
  vm.runInContext(strip(read("common/planting-detail.js")), context);
  const open = () => context.showOutlookCalculator({
    planting: { quantity: "5056" }, trigger: { isConnected: false }, onApply: value => { applied = value; },
  });
  open();
  assert.match(controls["#outlook-capacity-storage"].textContent, /読み込めません/);
  assert.equal(warnings.length, 1);
  for (const [key, value] of Object.entries({ widthCm: "120", depthCm: "100", heightCm: "80", diameterCm: "25", cabbageHeightCm: "20" })) {
    controls[`#outlook-dimension-${key}`].value = value;
  }
  controls["#outlook-calc-per-unit"].value = "120";
  for (const invalid of ["0", "-1", "25.55", "1e2", "Infinity", "", "abc"]) {
    controls["#outlook-dimension-widthCm"].value = invalid;
    dialog.oninput();
    assert.equal(controls["#outlook-capacity-use"].disabled, true);
    assert.equal(controls["#outlook-capacity-save"].disabled, true);
    assert.equal(controls["#outlook-calc-apply"].disabled, false);
  }
  controls["#outlook-dimension-widthCm"].value = "20";
  dialog.oninput();
  assert.match(controls["#outlook-capacity-result"].textContent, /1玉も入りません/);
  controls["#outlook-capacity-use"].onclick();
  assert.equal(controls["#outlook-calc-per-unit"].value, "120");
  controls["#outlook-dimension-widthCm"].value = "120";
  for (const invalid of ["0", "-1", "1.5", "1e2", "9007199254740992", ""]) {
    controls["#outlook-capacity-actual"].value = invalid;
    dialog.oninput();
    assert.equal(controls["#outlook-actual-use"].disabled, true);
    assert.equal(controls["#outlook-actual-save"].disabled, true);
  }
  controls["#outlook-capacity-actual"].value = "70";
  controls["#outlook-actual-save"].onclick();
  assert.match(controls["#outlook-capacity-storage"].textContent, /保存できません.*storage full.*入力は残しています/);
  assert.match(controls["#outlook-capacity-last"].textContent, /未登録/);
  assert.equal(controls["#outlook-capacity-actual"].value, "70");
  assert.equal(stored, "{broken");
  assert.equal(warnings.length, 2);
  controls["#outlook-calc-apply"].onclick();
  assert.equal(applied, 42);
  stored = JSON.stringify({ schemaVersion: 1, dimensions: { widthCm: 0 } });
  open();
  assert.match(controls["#outlook-capacity-storage"].textContent, /読み込めません/);
  const dimensions = { widthCm: 120, depthCm: 100, heightCm: 80, diameterCm: 25, cabbageHeightCm: 20 };
  for (const invalid of [{ actualCount: 0 }, { actualCount: 1.5 }, { recordedDate: "2026-02-30" }, { recordedDate: "2026-12-10" }]) {
    stored = JSON.stringify({
      schemaVersion: 1, dimensions,
      measurement: { dimensions, actualCount: 70, recordedDate: "2026-12-09", ...invalid },
    });
    open();
    assert.match(controls["#outlook-capacity-storage"].textContent, /読み込めません/);
  }
  context.localStorage.getItem = () => { throw new Error("access denied"); };
  open();
  assert.match(controls["#outlook-capacity-storage"].textContent, /読み込めません.*access denied/);
});

test("separate outlook dialog preserves conflicts, blocks closing during saves and updates its parent after persistence", async () => {
  const context = setup(), controls = {}, monthRows = [];
  const control = () => ({ value: "", disabled: false, textContent: "", children: [], appendChild(child) { this.children.push(child); } });
  const editor = {
    isConnected: true, innerHTML: "",
    querySelector: selector => controls[selector] ||= control(),
    querySelectorAll: () => monthRows,
  };
  let dialog, savedToParent, pending, calls = 0, closed = false;
  context.confirm = () => false;
  context.console = { error() {} };
  context.document = {
    getElementById: () => ({}),
    createElement: tag => {
      if (tag === "dialog") return dialog = {
        innerHTML: "", events: {}, setAttribute() {}, addEventListener(event, handler) { this.events[event] = handler; },
        querySelector: selector => selector === "#planting-outlook-editor" ? editor : controls[selector] ||= control(),
        showModal() { this.open = true; }, close() { this.open = false; this.events.close?.(); },
        remove() {},
      };
      const inputs = {};
      const row = { innerHTML: "", querySelector: selector => inputs[selector] ||= control(),
        remove() { monthRows.splice(monthRows.indexOf(this), 1); } };
      return row;
    },
    head: { appendChild() {} }, body: { appendChild() {} },
  };
  context.loadCSV = async path => path.includes("/planting/") ? [{ plantingRef: "A", harvestPlanYM: "2026-12", quantity: "100" }] : [];
  context.normalizeKeys = rows => rows;
  context.loadJSON = async () => ({ schemaVersion: 1, lots: { A: record() } });
  vm.runInContext(strip(read("common/planting-detail.js")), context);
  await context.showPlantingOutlookModal("A", { onSaved: value => { savedToParent = value; }, onClose: () => { closed = true; } });
  const row = controls["#outlook-months"].children[0];
  monthRows.push(row);
  let calculator;
  context.showOutlookCalculator = options => { calculator = options; };
  row.querySelector(".outlook-month").value = "2026-12";
  row.querySelector(".outlook-week").value = "3";
  row.querySelector(".outlook-units").value = "17";
  editor.querySelector("#outlook-status").value = "good";
  editor.querySelector("#outlook-date").value = "2026-12-09";
  editor.querySelector("#outlook-memo").value = "  revised crop  ";
  controls["#outlook-calculate"].onclick();
  calculator.onApply(40);
  assert.equal(row.querySelector(".outlook-units").value, "17");
  assert.equal(controls["#outlook-total"].textContent, "計算結果：40基");
  assert.match(row.querySelector(".outlook-allocation").textContent, /17基／全体40基.*残り23基/);
  controls["#outlook-add-month"].onclick();
  const january = controls["#outlook-months"].children[1];
  assert.match(january.innerHTML, /value="2027-01"/);
  monthRows.push(january);
  january.querySelector(".outlook-month").value = "2027-01";
  january.querySelector(".outlook-units").value = "20";
  editor.oninput();
  assert.match(january.querySelector(".outlook-allocation").textContent, /20基／全体40基.*残り3基/);
  row.querySelector(".outlook-units").value = "25";
  editor.oninput();
  assert.match(january.querySelector(".outlook-allocation").textContent, /残り-5基/);
  assert.match(controls["#outlook-allocation-error"].textContent, /全体の見込み基数を超え/);
  assert.equal(controls["#outlook-save"].disabled, true);
  january.querySelector(".outlook-remove").onclick();
  assert.equal(controls["#outlook-save"].disabled, false);
  assert.match(row.querySelector(".outlook-allocation").textContent, /残り15基/);
  row.querySelector(".outlook-units").value = "17";
  editor.oninput();
  controls["#planting-outlook-close"].onclick();
  assert.equal(dialog.open, true);
  context.saveApiRequest = async () => ({ ok: false, status: 409, json: async () => ({ error: "別の更新があります" }) });
  await controls["#outlook-save"].onclick();
  assert.match(controls["#outlook-save-status"].textContent, /別の更新.*\n入力は残しています/);
  assert.equal(row.querySelector(".outlook-units").value, "17");
  controls["#planting-outlook-close"].onclick();
  assert.equal(dialog.open, true);
  assert.equal(savedToParent, undefined);
  context.saveApiRequest = async (_path, body) => {
    calls++;
    assert.equal(body.revision, 1);
    assert.equal(body.outlook.memo, "revised crop");
    assert.equal(body.outlook.estimatedTotalUnits, 40);
    return new Promise(resolve => { pending = () => resolve({
      ok: true, json: async () => ({ ok: true, outlook: record({ ...body.outlook, revision: 2 }) }),
    }); });
  };
  const save = controls["#outlook-save"].onclick();
  await controls["#outlook-save"].onclick();
  assert.equal(calls, 1);
  assert.equal(controls["#outlook-fields"].disabled, true);
  let prevented = false;
  dialog.events.cancel({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  pending();
  await save;
  assert.equal(savedToParent.revision, 2);
  assert.equal(savedToParent.months[0].remainingUnits, 17);
  assert.equal(savedToParent.estimatedTotalUnits, 40);
  assert.equal(controls["#outlook-save-status"].textContent, "保存しました。");
  assert.equal(controls["#outlook-fields"].disabled, false);
  controls["#planting-outlook-close"].onclick();
  assert.equal(dialog.open, false);
  assert.equal(closed, true);
});
