const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = path => readFileSync(join(__dirname, "..", "deploy", path), "utf8")
  .replace(/^import.*\r?\n/gm, "").replace(/^export /gm, "");
function load() {
  const context = vm.createContext({ console, structuredClone });
  vm.runInContext(source("common/work-plan-time.js"), context);
  vm.runInContext(source("diary/participation.js"), context);
  vm.runInContext(source("diary/overview-data.js"), context);
  return context;
}

test("simultaneous work belongs to both types without creating another card", () => {
  const { groupTypes } = load();
  const result = groupTypes({ type: "中耕：爪カルチ", rawItems: [{ folder: "intertill" }],
    simultaneous: [{ field: "圃場A" }] });
  assert.deepEqual([...result].sort(), ["fertilizer", "intertill"]);
});

test("analysis counts each card once and merges one person's overlapping ranges per day", () => {
  const { summarizeWork } = load();
  const group = (start, end, participation) => ({ types: ["intertill", "fertilizer"], workers: ["A"],
    start, end, participation: { A: participation } });
  const result = summarizeWork({
    "2026-12-01": { state: "saved", groups: [
      group("08:00", "10:00", [{ start: "08:00", end: "10:00" }]),
      group("09:00", "11:00", [{ start: "09:00", end: "11:00" }])
    ] },
    "2026-12-02": { state: "pending", groups: [{ types: ["intertill"], workers: ["A"], start: "", end: "" }] },
    "2026-12-03": { state: "error" }
  }, ["intertill", "fertilizer"]);
  assert.equal(result.rows.length, 3);
  assert.equal(result.dayCount, 2);
  assert.equal(result.workMinutes, 240);
  assert.equal(result.missingWorkTimes, 1);
  assert.equal(result.failedDays, 1);
  assert.equal(result.participants[0].minutes, 180);
  assert.equal(result.participants[0].missing, 1);
});

test("invalid participation is surfaced instead of counted as zero", () => {
  const { summarizeWork } = load();
  assert.throws(() => summarizeWork({
    "2026-12-01": { state: "saved", groups: [{ types: ["harvest"], workers: ["A"],
      start: "08:00", end: "09:00", participation: { A: [{ start: "07:00", end: "09:00" }] } }] }
  }, ["harvest"]), /時間外/);
});

test("configured nursery dates use the first available date and leave undated or invalid rows unassigned", () => {
  const context = vm.createContext({ console, Date });
  vm.runInContext(source("diary/work-summary.js"), context);
  const item = { dateColumn: "date", dateColumns: ["date", "nurseryDate", "workDate", "createdAt"] };
  const rows = context.normalizeConfiguredDates(item, [
    { nurseryDate: "2026/12/3" }, { createdAt: "2026-12-04 09:00" }, { seedRef: "sample" },
    { date: "2026-02-31" }
  ]);
  assert.deepEqual(Array.from(rows, row => row.date), ["2026-12-03", "2026-12-04", "", ""]);
});

test("harvest quantities remain unknown when multiple cards reference the same source", () => {
  const context = vm.createContext({ WORK_TYPES: [], console });
  vm.runInContext(source("diary/overview.js"), context);
  const group = { items: [{ sourceKey: "a" }], rawItems: [{ sourceKey: "a", folder: "harvest", logIndex: 0 }] };
  const other = { items: [{ sourceKey: "a" }], rawItems: [{ sourceKey: "a", folder: "harvest", logIndex: 0 }] };
  const logs = [{ data: { amount: "26" } }];
  assert.equal(context.harvestQuantity(group, logs), 26);
  assert.equal(context.harvestQuantity(group, logs, [group, other]), null);
  assert.equal(context.harvestQuantity(group, [{ data: { amount: "" } }]), null);
});

test("strict timestamp loading treats a missing file as absent but reports other failures", async () => {
  let status = 404;
  const context = vm.createContext({ console, loadCSV: async () => {
    const error = new Error("load failed");
    error.status = status;
    throw error;
  } });
  vm.runInContext(source("common/timestamp.js"), context);
  assert.equal((await context.loadTimestampRows("", { strict: true })).length, 0);
  status = 500;
  await assert.rejects(context.loadTimestampRows("", { strict: true }), /load failed/);
});

test("worker summaries expand only for more than two people and escape every name", () => {
  const participation = load();
  const context = vm.createContext({ WORK_TYPES: [], console,
    diaryWorkers: vm.runInContext("diaryWorkers", participation) });
  vm.runInContext(source("diary/overview.js"), context);
  assert.match(context.renderWorkers(""), /従事者：未入力/);
  assert.doesNotMatch(context.renderWorkers("A／B"), /<details/);
  const html = context.renderWorkers(["A", "B", "<C>", "D"]);
  assert.match(html, /従事者：A／B ほか2人/);
  assert.match(html, /<li>&lt;C&gt;<\/li>/);
  assert.match(html, /<li>D<\/li>/);
});
