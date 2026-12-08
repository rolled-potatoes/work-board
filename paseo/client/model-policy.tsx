import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { z } from "zod";
import { rpc } from "../shared/board";

const policy = z.object({
  revision: z.number(),
  cells: z.record(z.string(), z.array(z.string())),
  conflicts: z.record(z.string(), z.array(z.array(z.string()))),
});
const catalogSchema = z.object({
  models: z.array(z.object({ provider: z.string(), model: z.string(), efforts: z.array(z.string()) })),
  errors: z.array(z.object({ provider: z.string(), message: z.string() })),
});
function label(cell: string) {
  if (cell === "initial.po") return "첫 판정 PO";
  const [grade, role] = cell.split(".");
  return grade + " · " + (role === "worker" ? "작업자" : "PO");
}

export function ModelPolicy({ theme }: { theme: PluginScreenProps["theme"] }) {
  const call = useRpc(rpc);
  const c = theme.colors;
  const [settings, setSettings] = useState<z.infer<typeof policy>>();
  const [catalog, setCatalog] = useState<z.infer<typeof catalogSchema>>();
  const [catalogError, setCatalogError] = useState("");
  const [cell, setCell] = useState("");
  const [draft, setDraft] = useState<string[]>([]);
  const [provider, setProvider] = useState("");
  const [modelId, setModelId] = useState("");
  const [editRevision, setEditRevision] = useState(0);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const feedback = status ? <Text accessibilityLiveRegion="polite" style={{ color: c.foreground }}>{status}</Text> : null;
  const models = catalog?.models.filter(m => m.provider === provider) ?? [];
  const model = models.find(m => m.model === modelId);
  useEffect(() => {
    let active = true;
    call({ op: "board.modelPolicy", args: {} })
      .then(value => { if (active) setSettings(policy.parse(value)); })
      .catch(error => { if (active) setStatus(String(error)); });
    return () => { active = false; };
  }, [call, reload]);
  useEffect(() => {
    if (!cell) return;
    let active = true;
    setCatalog(undefined);
    setCatalogError("");
    call({ op: "board.modelCatalog", args: {} })
      .then(value => { if (active) setCatalog(catalogSchema.parse(value)); })
      .catch(error => { if (active) setCatalogError(String(error)); });
    return () => { active = false; };
  }, [call, cell, reload]);
  async function save() {
    if (busy) return;
    setBusy(true);
    setStatus("후보를 저장하고 있습니다.");
    try {
      const value = await call({ op: "board.editModels", args: { cell, candidates: draft, expected_revision: editRevision } });
      setSettings(policy.parse(value));
      setCell("");
      setStatus(label(cell) + " 후보를 저장했습니다.");
    } catch (error) { setStatus(String(error)); }
    finally { setBusy(false); }
  }
  const button = (text: string, action: () => void, primary = false, disabled = false, expanded?: boolean) => (
    <Pressable key={text} accessibilityRole="button" disabled={busy || disabled}
      accessibilityState={{ disabled: busy || disabled, expanded }} onPress={action}
      style={{ borderRadius: 6, borderColor: c.border, backgroundColor: primary ? c.accent : c.surface0, borderWidth: 1, padding: 8, opacity: disabled ? 0.6 : 1 }}>
      <Text style={{ color: primary ? c.accentForeground : c.foreground }}>{text}</Text>
    </Pressable>
  );
  function supportNote(value: string) {
    if (!catalog) return "";
    const name = value.slice(0, value.lastIndexOf("@"));
    const item = catalog.models.find(m => m.provider + "/" + m.model === name);
    if (catalog.errors.some(e => value.startsWith(e.provider + "/"))) return " · 지원 여부 조회 실패";
    if (!item?.efforts.includes(value.slice(value.lastIndexOf("@") + 1))) return " · 현재 호스트 미지원";
    return item.efforts.length === 1 ? " · 호스트 허용 effort 1개" : "";
  }
  const row = { flexDirection: "row", flexWrap: "wrap", gap: 6 } as const;
  return <View style={{ gap: 8, padding: 12, backgroundColor: c.surface1 }}>
    <Text accessibilityRole="header" style={{ color: c.foreground, fontWeight: "700" }}>등급별 모델과 추론 강도</Text>
    {settings && <Text style={{ color: c.foregroundMuted }}>모든 프로젝트에 적용 · 정책 판본 {settings.revision}</Text>}
    {Object.entries(settings?.cells ?? {}).map(([key, values]) => (
      <View key={key} style={{ backgroundColor: c.surface0, padding: 8, gap: 6 }}>
        {button(label(key) + " · " + (values[0] ?? "전역 후보 선택 필요"), () => {
          setCell(cell === key ? "" : key);
          setDraft(values); setProvider(""); setModelId(""); setEditRevision(settings!.revision); setStatus("");
        }, false, false, cell === key)}
        {values.length > 1 && <Text style={{ color: c.foregroundMuted }}>추가 후보 · {values.slice(1).join(", ")}</Text>}
        {cell === key && <>
          {settings?.conflicts[key]?.map(values => <Text key={values.join(",")} style={{ color: c.foregroundMuted }}>이전 설정 · {values.join(", ")}</Text>)}
          {draft.map((value, index) => <View style={row} key={value}>
            <Text style={{ color: c.foreground }}>{index === 0 ? "기본값" : "후보"} · {value}{supportNote(value)}</Text>
            {index > 0 && button("기본값으로 지정 · " + value, () => setDraft([value, ...draft.filter(v => v !== value)]))}
            {button("제거 · " + value, () => setDraft(draft.filter(v => v !== value)))}
          </View>)}
          <Text style={{ color: c.foregroundMuted }}>후보에 추가할 공급자, 모델, effort를 차례로 선택하세요.</Text>
          {!catalog && <Text accessibilityLiveRegion="polite" style={{ color: c.foreground }}>{catalogError || "호스트 모델 목록을 조회하고 있습니다."}</Text>}
          {catalog?.errors.map(e => <Text key={e.provider} style={{ color: c.foregroundMuted }}>{e.provider} 목록 조회 실패 · {e.message}</Text>)}
          <View style={row}>{[...new Set(catalog?.models.map(m => m.provider))].map(p =>
            button(p, () => { setProvider(p); setModelId(""); }, provider === p))}</View>
          <View style={row}>{models.map(m => button(m.model, () => setModelId(m.model), modelId === m.model))}</View>
          {model && model.efforts.length === 0 && <Text style={{ color: c.foregroundMuted }}>호스트가 지원 effort를 명시하지 않아 고정값을 확인할 수 없습니다.</Text>}
          <View style={row}>{model?.efforts.map(effort => {
            const value = provider + "/" + modelId + "@" + effort;
            return button(effort, () => setDraft(cell === "initial.po" ? [value] : [...draft, value]), false, draft.includes(value));
          })}</View>
          <View style={row}>
            {button("후보 저장", () => void save(), true, !catalog || !draft.length)}
            {button("지원 목록 다시 조회", () => setReload(n => n + 1))}
            {button("취소", () => setCell(""))}
          </View>
          {feedback}
        </>}
      </View>
    ))}
    {!cell && feedback}
    {button("모델 설정 다시 조회", () => { setCell(""); setStatus(""); setReload(n => n + 1); })}
  </View>;
}
