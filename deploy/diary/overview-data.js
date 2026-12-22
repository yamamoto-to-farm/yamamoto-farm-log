import { loadDiaryStatus, clearDiaryStatusCache } from "./status.js?v=20261223-1";
import { loadLogsByDate } from "./work-summary.js?v=20261223-1";
import { loadTimestampRows, clearTimestampCache } from "/common/timestamp.js?v=20261223-1";
import { buildDiaryViewData } from "./viewCard.js?v=20261223-1";
import { mergeTimeRanges, validTimeRange } from "/common/work-plan-time.js?v=20261104-mixed-time-1";
import { diaryWorkers, hasParticipation, validateDiaryTimes } from "./participation.js?v=20261108-saved-fold-1";

export const WORK_TYPES = [
  { key: "seed", label: "播種", tone: "start" },
  { key: "nursery", label: "育苗", tone: "start" },
  { key: "planting", label: "定植", tone: "start" },
  { key: "harvest", label: "収穫", tone: "harvest", href: "/performance/harvest-kpi.html" },
  { key: "tillage", label: "耕起", tone: "soil", href: "/field/tillage/list.html" },
  { key: "intertill", label: "中耕", tone: "soil" },
  { key: "bedmaking", label: "畝立て", tone: "soil" },
  { key: "weeding", label: "除草・草刈り", tone: "care", href: "/field/weeding/list.html" },
  { key: "hand-weeding", label: "手作業除草", tone: "care" },
  { key: "field-maintenance", label: "圃場整備", tone: "care" },
  { key: "watering", label: "潅水", tone: "care" },
  { key: "fertilizer", label: "施肥", tone: "supply", href: "/fertilizer/list/list.html" },
  { key: "pesticide", label: "防除", tone: "supply", href: "/pesticide/list/list.html" },
  { key: "discard-planting", label: "廃棄定植", tone: "other" },
  { key: "discard-seed", label: "播種破棄", tone: "other" },
  { key: "other", label: "その他", tone: "other" }
];

const typeKeys = new Set(WORK_TYPES.map(type => type.key));
const patterns = [
  [/廃棄定植/, "discard-planting"], [/播種破棄|播種廃棄/, "discard-seed"],
  [/手作業除草|除草（手作業）/, "hand-weeding"], [/播種/, "seed"],
  [/育苗/, "nursery"], [/定植/, "planting"], [/収穫/, "harvest"],
  [/土づくり|耕起|耕うん|ロータリー|プラソイラ|スタブルカルチ/, "tillage"],
  [/中耕/, "intertill"], [/畝立て/, "bedmaking"], [/除草|草刈/, "weeding"],
  [/圃場整備/, "field-maintenance"], [/潅水|灌水/, "watering"],
  [/施肥/, "fertilizer"], [/防除/, "pesticide"]
];

export function groupTypes(group) {
  const keys = new Set();
  for (const item of group.rawItems || []) {
    if (typeKeys.has(item.folder)) keys.add(item.folder);
  }
  for (const item of [group, ...(group.items || [])]) {
    const text = String(item?.type || item?.workType || "");
    const match = patterns.find(([pattern]) => pattern.test(text));
    if (match) keys.add(match[1]);
  }
  if (group.simultaneous?.length) keys.add("fertilizer");
  if (!keys.size) keys.add("other");
  return [...keys];
}

export function monthDates(ym) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) throw new Error("表示月が不正です。");
  const [year, month] = ym.split("-").map(Number);
  const count = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Array.from({ length: count }, (_, index) => `${ym}-${String(index + 1).padStart(2, "0")}`);
}

const days = new Map();
let initialLogs;
let initialTimestamps;

export async function loadOverviewDay(date) {
  if (days.has(date)) return days.get(date);
  const pending = (async () => {
    // Prime the shared CSV cache before loading multiple days concurrently.
    initialLogs ||= loadLogsByDate(date).then(() => undefined);
    await initialLogs;
    initialTimestamps ||= loadTimestampRows("", { strict: true });
    const [status, allTimestampRows] = await Promise.all([loadDiaryStatus(date), initialTimestamps]);
    const timestampRows = allTimestampRows.filter(row => row.date === date);
    const view = await buildDiaryViewData(date, status.diary, status.logs, timestampRows);
    if (view.errors.length) throw new Error(`作業の照合ができません：${view.errors.join("／")}`);
    if (view.warnings?.length) throw new Error(view.warnings.join("／"));
    view.groups.forEach(validateDiaryTimes);
    return { ...status, groups: view.groups.map(group => ({ ...group, types: groupTypes(group) })) };
  })();
  days.set(date, pending);
  try {
    return await pending;
  } catch (error) {
    days.delete(date);
    initialLogs = null;
    initialTimestamps = null;
    throw error;
  }
}

export async function loadOverviewMonth(ym) {
  const dates = monthDates(ym);
  const result = {};
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, dates.length) }, async () => {
    while (next < dates.length) {
      const date = dates[next++];
      try {
        result[date] = await loadOverviewDay(date);
      } catch (error) {
        console.error("[diary-overview] day failed", date, error);
        result[date] = { ymd: date, state: "error", error };
      }
    }
  }));
  return result;
}

export function clearOverview() {
  days.clear();
  initialLogs = null;
  initialTimestamps = null;
  clearDiaryStatusCache();
  clearTimestampCache();
}

const minutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));

export function summarizeWork(dayMap, selected) {
  const rows = [];
  let failedDays = 0;
  for (const [date, day] of Object.entries(dayMap).sort(([a], [b]) => a.localeCompare(b))) {
    if (day.state === "error") { failedDays++; continue; }
    for (const group of day.groups) {
      if (!group.types.some(type => selected.includes(type))) continue;
      rows.push({ date, group });
    }
  }
  const dated = new Set(rows.map(row => row.date));
  let workMinutes = 0;
  let missingWorkTimes = 0;
  const people = new Map();
  let unknownWorkers = 0;
  for (const { date, group } of rows) {
    validateDiaryTimes(group);
    if (validTimeRange(group)) workMinutes += minutes(group.end) - minutes(group.start);
    else missingWorkTimes++;
    const names = diaryWorkers(group.workers);
    if (!names.length) unknownWorkers++;
    for (const name of names) {
      const person = people.get(name) || { byDate: new Map(), missing: 0 };
      const ranges = hasParticipation(group) ? group.participation[name] || [] : [];
      if (!ranges.length) person.missing++;
      else person.byDate.set(date, [...(person.byDate.get(date) || []), ...ranges]);
      people.set(name, person);
    }
  }
  const participants = [...people].map(([name, person]) => ({
    name,
    missing: person.missing,
    minutes: [...person.byDate.values()].flatMap(mergeTimeRanges)
      .reduce((sum, range) => sum + minutes(range.end) - minutes(range.start), 0)
  })).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  return { rows, dayCount: dated.size, workMinutes, missingWorkTimes, failedDays, participants, unknownWorkers };
}
