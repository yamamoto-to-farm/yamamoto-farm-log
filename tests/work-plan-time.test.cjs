const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const context = vm.createContext({ structuredClone, window: { addEventListener() {} } });
for (const file of ["common/work-plan-time.js", "schedule/daily-plan/daily-plan.js", "admin/message/message-plan.js"]) {
  const source = readFileSync(join(__dirname, "..", "deploy", ...file.split("/")), "utf8");
  vm.runInContext(source.replace(/^import[\s\S]*?;\r?\n/gm, "").replace(/^export /gm, ""), context);
}
const plain = value => JSON.parse(JSON.stringify(value));
const range = (start, end) => ({ start, end });
const attendance = { A: [range("08:00", "15:30")], B: [range("09:00", "16:00")] };
const block = { ...range("13:00", "16:00"), task: "収穫", fields: ["圃場"], shed: false };
const availability = (plans = {}, editingId = "", other = [], shifts = attendance) =>
  context.availableWorkTimes(["A", "B"], shifts, plans, editingId, other, 60);
const timedPlan = () => {
  const participation = context.participationForWork(block, ["A", "B"], availability());
  return { ...context.createUnifiedPlan(["家族"], ["A", "B"], [{ ...block, participation }], "", "", false, "", "direct", attendance),
    updated_at: "revision-1" };
};

test("individual times allow a handover and reject breaks, shift violations and other work", () => {
  const duty = { A: [range("08:00", "12:00")], B: [range("13:00", "16:00")] };
  const free = context.availableWorkTimes(["A", "B"], duty, {}, "", [], 60);
  const windows = { A: [range("08:00", "12:00")], B: [range("13:00", "16:00")] };
  const participation = context.individualWorkParticipation(windows, ["A", "B"], duty, free);
  assert.deepEqual(plain(participation), windows);
  const plan = context.createUnifiedPlan([], ["A", "B"], [{ ...block, start: "08:00", end: "16:00", participation }],
    "", "A", false, "", "direct", duty);
  const groups = context.messageGroups({ p: plan });
  assert.equal(groups.length, 2);
  for (const group of groups) {
    const message = context.buildGroupMessage(group, "2026-11-04");
    assert.match(message, /1人での作業/);
    assert.doesNotMatch(message, /連絡係は/);
  }
  assert.throws(() => context.individualWorkParticipation({ ...windows, B: [range("12:30", "16:00")] },
    ["A", "B"], duty, free), /勤務時間外/);
  const busy = context.availableWorkTimes(["A", "B"], duty, { other: {
    names: ["A"], off: false, blocks: [{ ...block, start: "09:00", end: "10:00" }],
  } }, "", [], 60);
  assert.throws(() => context.individualWorkParticipation(windows, ["A", "B"], duty, busy), /別作業/);
  const full = { A: [range("08:00", "16:00")] };
  const fullFree = context.availableWorkTimes(["A"], full, {}, "", [], 60);
  assert.deepEqual(plain(context.individualWorkParticipation({ A: [range("08:00", "16:00")] }, ["A"], full, fullFree)),
    { A: [range("08:00", "12:00"), range("13:00", "16:00")] });
  assert.throws(() => context.individualWorkParticipation({ A: [range("12:15", "15:00")] }, ["A"], full, fullFree), /昼休憩/);
});
test("base work time initializes each person's free slots, not the whole team's common slots", () => {
  const duty = { A: [range("08:30", "15:00")], B: [range("09:00", "16:00")] };
  const other = { names: ["A"], off: false, blocks: [{
    ...block, start: "08:30", end: "10:00", participation: { A: [range("08:30", "10:00")] },
  }] };
  const free = context.availableWorkTimes(["A", "B"], duty, { other }, "", [], 60);
  assert.deepEqual(plain(context.freeParticipationForWork(range("09:00", "12:00"), ["A", "B"], free)), {
    A: [range("10:00", "12:00")], B: [range("09:00", "12:00")],
  });
  assert.deepEqual(plain(context.freeParticipationForWork(range("08:30", "16:00"), ["A", "B"], free)), {
    A: [range("10:00", "12:00"), range("13:00", "15:00")],
    B: [range("09:00", "12:00"), range("13:00", "16:00")],
  });
  assert.deepEqual(plain(context.freeParticipationForWork(range("08:30", "09:00"), ["A", "B"], free)), { A: [], B: [] });
  const editing = context.availableWorkTimes(["A", "B"], duty, { other }, "other", [], 60);
  assert.equal(context.freeParticipationForWork(range("08:30", "12:00"), ["A"], editing).A[0].start, "08:30");
  assert.throws(() => context.freeParticipationForWork(range("", ""), ["A"], free), /作業全体/);
});
test("overlapping teams report solo periods separately without assigning solo instructions to everyone", () => {
  const duty = { A: [range("08:00", "12:00")], B: [range("10:00", "12:00")] };
  const participation = { A: duty.A, B: duty.B };
  const plan = context.createUnifiedPlan([], ["A", "B"], [{ ...block, start: "08:00", end: "12:00", participation }],
    "", "B", false, "", "direct", duty);
  const groups = context.messageGroups({ p: plan });
  const messageFor = name => context.buildGroupMessage(groups.find(group => group.recipients.includes(name)), "2026-11-04");
  assert.match(messageFor("A"), /一人で作業する時間帯は、ご本人が報告/);
  assert.doesNotMatch(messageFor("B"), /一人で作業する時間帯/);
  assert.match(messageFor("A"), /連絡係はB/);
});

test("time candidates exclude noon breaks and retain later departure for each participant", () => {
  assert.deepEqual(plain(availability().candidates), [range("08:00", "12:00"), range("13:00", "16:00"),
    { ...range("08:00", "16:00"), through: true }]);
  const parts = plain(context.participationForWork(block, ["A", "B"], availability()));
  assert.deepEqual(parts, { A: [range("13:00", "15:30")], B: [range("13:00", "16:00")] });
  const morning = plain(context.participationForWork(range("08:00", "12:00"), ["A", "B"], availability()));
  assert.equal(morning.B[0].start, "09:00");
  assert.deepEqual(plain(context.participationForWork(range("11:00", "14:00"), ["A", "B"], availability())),
    { A: [range("11:00", "12:00"), range("13:00", "14:00")], B: [range("11:00", "12:00"), range("13:00", "14:00")] });
  assert.throws(() => context.participationForWork(range("12:00", "13:00"), ["A", "B"], availability()), /昼休憩/);
  assert.throws(() => context.participationForWork(range("11:00", "12:30"), ["A", "B"], availability()), /昼休憩/);
  assert.throws(() => context.participationForWork(range("15:30", "16:00"), ["A", "B"], availability()), /参加できない/);
});
test("availability excludes individual commitments, ignores editing self and cancelled work, and flags untimed plans", () => {
  const saved = timedPlan();
  const plans = { self: saved, cancelled: { ...saved, off: true }, unknown: { ...saved, blocks: [{ task: "草とり", start: "", end: "" }] } };
  assert.deepEqual(plain(availability(plans, "self").candidates), plain(availability().candidates));
  assert.deepEqual(plain(availability(plans, "self").unknown), ["A", "B"]);
  assert.deepEqual(plain(availability({ existing: saved }).candidates), [range("08:00", "12:00")]);
  assert.deepEqual(plain(availability({}, "", [range("09:30", "10:30")]).candidates),
    [range("08:00", "09:30"), range("10:30", "12:00"), range("13:00", "16:00"),
      { ...range("10:30", "16:00"), through: true }]);
});
test("unknown duty or break settings never produce success-shaped time candidates", () => {
  assert.throws(() => availability({}, "", [], { A: [] }), /出退勤時間/);
  assert.throws(() => context.workingTimeRanges(attendance.A, null), /休憩/);
  assert.throws(() => context.mergeTimeRanges([range("25:00", "26:00")]), /形式/);
});
test("family all-day work allows afternoon-only part participation without changing overall times", () => {
  const duty = { A: [range("13:00", "16:30")] };
  const free = context.availableWorkTimes(["A"], duty, {}, "", [], 60);
  const overall = { ...block, start: "08:00", end: "16:30" };
  const participation = context.participationForWork(overall, ["A"], free, true);
  assert.deepEqual(plain(participation), { A: [range("13:00", "16:30")] });
  assert.throws(() => context.participationForWork(overall, ["A"], free), /勤務時間外/);
  const saved = context.createUnifiedPlan(["家族"], ["A"], [{ ...overall, participation }], "", "", false, "", "direct", duty);
  assert.equal(saved.blocks[0].start, "08:00");
  assert.equal(saved.blocks[0].end, "16:30");
  const message = context.buildGroupMessage(context.messageGroups({ p: saved })[0], "2026-11-04");
  assert.match(message, /13:00〜16:30/);
  assert.doesNotMatch(message, /8:00/);
});
test("mixed work checks actual participation per person and still rejects conflicts and absent participation", () => {
  const duty = { A: [range("13:00", "16:30")], B: [range("08:00", "12:00")] };
  const other = { names: ["A"], off: false, blocks: [{ ...block, start: "08:00", end: "12:00" }] };
  const free = context.availableWorkTimes(["A", "B"], duty, { other }, "", [], 60);
  assert.deepEqual(plain(context.participationForWork(range("08:00", "17:00"), ["A", "B"], free, true)), {
    A: [range("13:00", "16:30")], B: [range("08:00", "12:00")],
  });
  const conflict = { ...other, blocks: [{ ...block, start: "14:00", end: "15:00" }] };
  const busy = context.availableWorkTimes(["A", "B"], duty, { conflict }, "", [], 60);
  assert.throws(() => context.participationForWork(range("08:00", "17:00"), ["A", "B"], busy, true), /別作業/);
  const editing = context.availableWorkTimes(["A", "B"], duty, { conflict }, "conflict", [], 60);
  assert.equal(context.participationForWork(range("08:00", "17:00"), ["A", "B"], editing, true).A[0].start, "13:00");
  const sibling = context.availableWorkTimes(["A", "B"], duty, {}, "", [range("14:00", "15:00")], 60);
  assert.throws(() => context.participationForWork(range("08:00", "17:00"), ["A", "B"], sibling, true), /別作業/);
  assert.throws(() => context.participationForWork(range("08:00", "12:00"), ["A", "B"], free, true), /参加できない/);
});
test("split shifts and custom noon break length remain distinct", () => {
  assert.deepEqual(plain(context.workingTimeRanges([range("08:00", "16:00")], 45)),
    [range("08:00", "12:00"), range("12:45", "16:00")]);
  assert.deepEqual(plain(context.workingTimeRanges([range("08:00", "11:00"), range("14:00", "16:00")], 60)),
    [range("08:00", "11:00"), range("14:00", "16:00")]);
});
test("all-day work remains one saved task with separate participation before and after lunch", () => {
  const duty = { A: [range("08:00", "15:30")] };
  const free = context.availableWorkTimes(["A"], duty, {}, "", [], 60);
  const through = free.candidates.find(item => item.through);
  assert.deepEqual(plain(through), { ...range("08:00", "15:30"), through: true });
  const work = { ...block, ...through, memo: "小さい玉は残す", participation: context.participationForWork(through, ["A"], free) };
  const plan = context.createUnifiedPlan([], ["A"], [work], "", "", false, "", "direct", duty);
  assert.equal(plan.blocks.length, 1);
  assert.deepEqual(plain(plan.blocks[0].participation.A), [range("08:00", "12:00"), range("13:00", "15:30")]);
  const message = context.buildGroupMessage(context.messageGroups({ p: plan })[0], "2026-11-04");
  assert.match(message, /■ 8:00〜12:00／13:00〜15:30\n・畑「圃場」\n・作業：収穫\n・メモ：小さい玉は残す/);
  assert.equal((message.match(/作業：収穫/g) || []).length, 1);
  assert.equal((message.match(/・メモ：小さい玉は残す/g) || []).length, 1);
  assert.equal(plan.blocks[0].memo, "小さい玉は残す");
});
test("people with the same outer times but different breaks get separate messages", () => {
  const duty = { A: [range("08:00", "16:00")], B: [range("08:00", "16:00")] };
  const work = { ...block, ...range("08:00", "16:00"), memo: "16基", participation: {
    A: [range("08:00", "12:00"), range("13:00", "16:00")],
    B: [range("08:00", "11:30"), range("12:30", "16:00")],
  } };
  const plan = context.createUnifiedPlan([], ["A", "B"], [work], "", "A", false, "", "direct", duty);
  const groups = context.messageGroups({ p: plan });
  assert.equal(groups.length, 2);
  const a = groups.find(group => group.recipients.includes("A"));
  const b = groups.find(group => group.recipients.includes("B"));
  assert.match(context.buildGroupMessage(a, "2026-11-04"), /■ 8:00〜12:00／13:00〜16:00/);
  assert.match(context.buildGroupMessage(b, "2026-11-04"), /■ 8:00〜11:30／12:30〜16:00/);
  assert.deepEqual(plain(plan.blocks[0].participation), work.participation);
});
test("identical notes on separate work blocks remain visible for each task", () => {
  const duty = { A: [range("08:00", "15:30")] };
  const morning = { ...block, ...range("08:00", "12:00"), memo: "手袋着用", participation: { A: [range("08:00", "12:00")] } };
  const afternoon = { ...block, ...range("13:00", "15:30"), memo: "手袋着用", participation: { A: [range("13:00", "15:30")] } };
  const plan = context.createUnifiedPlan([], ["A"], [morning, afternoon], "", "", false, "", "direct", duty);
  const message = context.buildGroupMessage(context.messageGroups({ p: plan })[0], "2026-11-04");
  assert.equal((message.match(/・メモ：手袋着用/g) || []).length, 2);
});
test("through candidates never bridge other work or arbitrary gaps in duty", () => {
  const duty = { A: [range("08:00", "15:30")] };
  const lunchWork = { names: ["A"], blocks: [{ task: "別作業", ...range("12:00", "13:00") }], off: false };
  const free = context.availableWorkTimes(["A"], duty, { other: lunchWork }, "", [], 60);
  assert.equal(free.candidates.some(item => item.through), false);
  assert.throws(() => context.participationForWork(range("08:00", "15:30"), ["A"], free), /別作業/);
  const split = context.availableWorkTimes(["A"], { A: [range("08:00", "11:00"), range("14:00", "16:00")] }, {}, "", [], 60);
  assert.equal(split.candidates.some(item => item.through), false);
  const custom = context.availableWorkTimes(["A"], duty, {}, "", [], 45);
  assert.equal(custom.candidates.find(item => item.through).end, "15:30");
  assert.equal(context.participationForWork(range("08:00", "15:30"), ["A"], custom).A[1].start, "12:45");
});
test("saved attendance and participation produce two messages with exact departure and task times", () => {
  const plan = timedPlan(), groups = context.messageGroups({ harvest: plan });
  assert.equal(groups.length, 2);
  const a = groups.find(group => group.recipients.includes("A"));
  const b = groups.find(group => group.recipients.includes("B"));
  assert.match(context.buildGroupMessage(a, "2026-11-04"), /出勤：08:00　退勤：15:30/);
  assert.match(context.buildGroupMessage(a, "2026-11-04"), /13:00〜15:30/);
  assert.match(context.buildGroupMessage(b, "2026-11-04"), /出勤：09:00　退勤：16:00/);
  assert.match(context.buildGroupMessage(b, "2026-11-04"), /13:00〜16:00/);
  assert.deepEqual(plain(plan.blocks[0].participation), { A: [range("13:00", "15:30")], B: [range("13:00", "16:00")] });
  assert.equal(plan.blocks[0].end, "16:00");
});
test("same assignments and duty combine; differing participation and inconsistent captured duty do not silently combine", () => {
  const plan = timedPlan();
  plan.attendance.B = structuredClone(plan.attendance.A);
  plan.blocks[0].participation.B = structuredClone(plan.blocks[0].participation.A);
  assert.equal(context.messageGroups({ p: plan }).length, 1);
  plan.blocks[0].participation.B[0].start = "14:00";
  assert.equal(context.messageGroups({ p: plan }).length, 2);
  const other = structuredClone(plan);
  other.attendance.A[0].end = "16:00";
  assert.match(context.messageGroups({ p: plan, q: other }).find(group => group.recipients.includes("A")).issues[0], /出退勤時間が異なり/);
});
test("copy controls keep original revisions and snapshots when rendering individual times", async () => {
  const plan = timedPlan(), group = context.messageGroups({ p: plan })[0];
  let request;
  await context.recordGroupCopy("2026-11-04", group, context.buildGroupMessage(group, "2026-11-04"),
    async () => ({ revision: '"etag"', data: { plans: { p: plan } } }), async value => { request = value; return { saved: true, date: value.date }; });
  assert.deepEqual(plain(request.copies), [{ id: "p", plan_revision: "revision-1" }]);
  assert.equal(plan.blocks[0].end, "16:00");
  const changed = structuredClone(plan);
  changed.attendance.A[0].end = "15:00";
  assert.throws(() => context.checkMessageGroup(group, { p: changed }), /変更・削除/);
});
test("legacy plans can be read but require captured duty before copying; cancelled work never instructs attendance", () => {
  const plan = timedPlan();
  delete plan.attendance;
  assert.match(context.communicationIssues(plan)[0], /出退勤時間/);
  plan.off = true;
  const text = context.buildGroupMessage(context.messageGroups({ p: plan })[0], "2026-11-04");
  assert.doesNotMatch(text, /出勤：/);
  assert.match(text, /お休み/);
});
