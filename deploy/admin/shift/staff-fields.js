export function readStaffCard(card, original = {}) {
  const field = name => card.querySelector(`[data-field="${name}"]`);
  const name = field("name").value.trim();
  if (!name) throw new Error("名前を入力してください。");
  const latest = {};
  const latestText = field("latest").value.trim();
  if (latestText) {
    for (const part of latestText.split(/[、,]/)) {
      const match = /^\s*([月火水木金土日])\s*[:：=]\s*(\d{1,2}:\d{2})\s*$/.exec(part);
      if (!match) throw new Error(`${name}さんの「終了の上限」は「日:15:00, 月:15:00」の形式で入力してください。`);
      latest[match[1]] = match[2];
    }
  }
  const unavailable = field("unavailable").value.split(/[、,]/).map(s => s.trim()).filter(Boolean)
    .map(s => {
      const number = Number(s);
      if (!Number.isInteger(number) || number < 1 || number > 31) throw new Error(`${name}さんの「入れない日」は1〜31の数値にしてください。`);
      return number;
    });
  const match = field("match").value.split(/[、,]/).map(s => s.trim()).filter(Boolean);
  const target = field("target").value;
  return {
    ...original,
    name,
    match: match.length ? match : [name],
    fixed_weekdays: [...card.querySelectorAll('[data-field="wd"]:checked')].map(box => box.value),
    target_days: target === "" ? null : Number(target),
    protected: field("protected").checked,
    hourly: Number(field("hourly").value),
    latest_end: latest,
    unavailable_days_of_month: unavailable,
  };
}
