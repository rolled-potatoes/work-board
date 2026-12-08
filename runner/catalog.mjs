// A default without an enumerated effort is not a fixed-effort contract.
export class PreSendRefusal extends Error {}

export function parts(selected) {
  const slash = selected.indexOf("/");
  const at = selected.lastIndexOf("@");
  return { provider: selected.slice(0, slash), model: selected.slice(slash + 1, at), effort: selected.slice(at + 1) };
}

export async function modelCatalog(paseo, cwd, providers) {
  const snapshot = await paseo.providers.waitForReady({ cwd, timeoutMs: 12000 });
  if (snapshot.error || !Array.isArray(snapshot.entries))
    throw new Error("호스트 모델 목록 조회 실패: " + (snapshot.error || "공급자 목록 누락"));
  const entries = snapshot.entries.filter(e => !providers || providers.includes(e.provider));
  const groups = await Promise.all(entries.map(async entry => {
    const { provider } = entry;
    if (entry.enabled === false || (entry.status === "unavailable" && !entry.error)) return { models: [] };
    try {
      if (entry.error || entry.status !== "ready") throw new Error(entry.error || entry.status);
      const result = await paseo.providers.listModels(provider, { cwd });
      if (result.error || !Array.isArray(result.models)) throw new Error(result.error || "모델 목록 누락");
      const models = result.models.filter(m => m.isSelectable !== false).map(m => ({
        provider, model: m.id, efforts: (m.thinkingOptions ?? []).map(e => e.id),
      }));
      return { models };
    } catch (error) {
      return { models: [], error: { provider, message: String(error.message) } };
    }
  }));
  return { models: groups.flatMap(g => g.models), errors: groups.flatMap(g => g.error ?? []) };
}

export async function supported(paseo, selected, cwd) {
  const value = parts(selected);
  const catalog = await modelCatalog(paseo, cwd, [value.provider]);
  if (catalog.errors.length) throw new Error("호스트 모델 목록 조회 실패: " + catalog.errors[0].message);
  if (!catalog.models.some(m => m.model === value.model && m.efforts.includes(value.effort)))
    throw new PreSendRefusal("호스트가 지원하지 않는 조합입니다. 이 프로젝트의 실행 경로와 작업 보드 전역 후보를 확인하세요. " + selected);
  return value;
}
