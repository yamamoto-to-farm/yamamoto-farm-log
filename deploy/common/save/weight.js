import { saveApiRequest } from "./api.js";

async function weightRequest(body) {
  const response = await saveApiRequest("/append", body);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `出荷記録の操作に失敗しました（HTTP ${response.status}）`);
  return result;
}

export async function readWeightSnapshot() {
  const result = await weightRequest({ operation: "read-weight" });
  if (typeof result.content !== "string" || typeof result.revision !== "string" || !result.revision) {
    throw new Error("出荷記録の取得結果が不正です。");
  }
  return result;
}

export async function replaceWeightSnapshot(content, revision) {
  await weightRequest({ operation: "replace-weight", content, revision });
}
