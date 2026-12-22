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

test("worker summaries combine names and participation times without losing missing or extra entries", () => {
  const participation = load();
  const context = vm.createContext({ WORK_TYPES: [], console,
    diaryWorkers: vm.runInContext("diaryWorkers", participation) });
  vm.runInContext(source("diary/overview.js"), context);
  assert.match(context.renderWorkers({ workers: "", start: "08:00", end: "09:00" }), /従事者：未入力.*参加時間は未記録/);
  const html = context.renderWorkers({ workers: ["A", "B", "<C>"], participation: {
    A: [{ start: "08:00", end: "09:00" }, { start: "10:00", end: "11:00" }],
    B: [], D: [{ start: "08:30", end: "09:00" }]
  } });
  assert.match(html, /従事者：A／B ほか2人/);
  assert.match(html, /<li>A：08:00〜09:00・10:00〜11:00<\/li>/);
  assert.match(html, /<li>B：未記録<\/li>/);
  assert.match(html, /<li>&lt;C&gt;：未記録<\/li>/);
  assert.match(html, /<li>D：08:30〜09:00<\/li>/);
});

test("weather summary links to details and distinguishes missing and failed data", () => {
  const context = vm.createContext({ WORK_TYPES: [], console, weatherIcon: () => "☀️" });
  vm.runInContext(source("diary/overview.js"), context);
  const html = context.renderWeather({ type: "晴", precip: 0, tmax: 14.9, tmin: 10.8, sunshine: 7.9 }, false);
  assert.match(html, /href="\/weather\/index.html"/);
  assert.match(html, /晴 \/ 降水量 0mm/);
  assert.match(html, /最高 14\.9℃ \/ 最低 10\.8℃ \/ 日照 7\.9時間/);
  assert.match(context.renderWeather(null, false), /気象未取得/);
  assert.match(context.renderWeather(null, true), /気象を取得できません/);
});

test("today is marked independently from the selected date and only in its own month", async () => {
  class FixedDate extends Date {
    constructor(...args) {
      if (args.length) super(...args);
      else super(2026, 11, 23, 12);
    }
  }
  async function render(date) {
    const host = { innerHTML: "", addEventListener() {} };
    const context = vm.createContext({
      WORK_TYPES: [], console, URLSearchParams, Date: FixedDate,
      location: { search: `?ym=${date.slice(0, 7)}&date=${date}` },
      history: { replaceState() {} },
      loadOverviewMonth: async () => ({}), listUndatedWorkSources: async () => [],
      fetch: async () => ({ status: 404 })
    });
    vm.runInContext(source("diary/overview.js"), context);
    await context.mountDiaryOverview(host);
    return host.innerHTML;
  }
  const otherSelected = await render("2026-12-19");
  const buttons = otherSelected.match(/<button type="button" class="ov-day[^]*?<\/button>/g);
  const current = buttons.find(button => button.includes('data-date="2026-12-23"'));
  const selected = buttons.find(button => button.includes('data-date="2026-12-19"'));
  assert.match(current, /class="ov-day is-today"/);
  assert.match(current, /aria-current="date" aria-pressed="false"/);
  assert.match(current, /aria-label="[^"]* 今日"/);
  assert.match(selected, /class="ov-day is-selected"/);
  assert.match(selected, /aria-pressed="true"/);
  assert.doesNotMatch(selected, /aria-current/);

  const todaySelected = await render("2026-12-23");
  assert.match(todaySelected, /class="ov-day is-today is-selected" data-date="2026-12-23"[^>]*aria-current="date" aria-pressed="true"/);
  assert.doesNotMatch(await render("2025-12-23"), /aria-current="date"/);
});
