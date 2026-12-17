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
