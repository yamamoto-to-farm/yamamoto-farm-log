export function loadSortPreference(key, allowedFields) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    const value = JSON.parse(raw);
    if (value && allowedFields.includes(value.field) && (value.direction === 1 || value.direction === -1)) {
      return { field: value.field, direction: value.direction };
    }
    console.warn("保存された並び順が不正です:", key);
  } catch (error) {
    console.warn("並び順を読み込めませんでした:", key, error);
  }
  return null;
}

export function saveSortPreference(key, preference) {
  try {
    localStorage.setItem(key, JSON.stringify(preference));
    return true;
  } catch (error) {
    console.warn("並び順を保存できませんでした:", key, error);
    return false;
  }
}
