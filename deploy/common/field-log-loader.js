import { loadJSON } from "/common/json.js?v=1";

export async function loadFieldLogFiles(type, fields) {
  const results = await Promise.allSettled(fields.map(async field => ({
    field,
    data: await loadJSON(`/logs/${type}/${field.safe}.json`),
  })));
  const failures = results.flatMap((result, index) =>
    result.status === "rejected" && result.reason?.status !== 404 ? [{ field: fields[index].original, error: result.reason }] : []);
  if (failures.length) {
    console.error(`${type}の圃場別記録を取得できません:`, failures);
    throw new Error(`記録を読み込めない圃場があります（${failures.slice(0, 3).map(item => item.field).join("・")}）。集計を表示できません。再読み込みしてください。`);
  }
  return results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
}
