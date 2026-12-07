import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { getPaseoClient, type PluginScreenProps } from "@getpaseo/plugin/client";
import { checkPermission, describe, listPending, permissionKey, type Check, type Pending } from "../shared/permissions";

type Props = Pick<PluginScreenProps, "host" | "navigation" | "theme">;
type Feedback = Pick<Check, "message" | "blocked">;
type Colors = Props["theme"]["colors"];

function Button({ title, colors, onPress, disabled, primary, danger, expanded }: {
  title: string; colors: Colors; onPress: () => void; disabled?: boolean;
  primary?: boolean; danger?: boolean; expanded?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled: !!disabled, expanded }}
    disabled={disabled} onPress={onPress} style={{ borderWidth: 1, borderRadius: 8, padding: 8, maxWidth: "100%",
      backgroundColor: primary ? colors.accent : colors.surface0, opacity: disabled ? 0.55 : 1,
      borderColor: danger ? colors.statusDanger : colors.border }}>
    <Text style={{ color: primary ? colors.accentForeground : danger ? colors.statusDanger : colors.foreground }}>{title}</Text>
  </Pressable>;
}

function RequestCard({ item, colors, busy, check, onCheck, onOpen }: {
  item: Pending; colors: Colors; busy: boolean; check?: Feedback;
  onCheck: (actionId?: string) => void; onOpen: () => void;
}) {
  const [expanded, expand] = useState(false);
  const { request } = item;
  const { actions, details, target, cwd, plan } = describe(request);
  const longPlan = !!plan && (plan.length > 520 || plan.split("\n").length > 10);
  return <View style={{ padding: 14, gap: 8, backgroundColor: colors.surface0, borderRadius: 8,
    borderWidth: 1, borderColor: colors.border }}>
    <Text selectable style={{ color: colors.foregroundMuted }}>{item.title} · {request.provider}</Text>
    <Text selectable accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "700" }}>
      {target && request.title?.includes(target) ? request.name : request.title || request.name}</Text>
    {!!request.description && <Text selectable style={{ color: colors.foreground }}>{request.description}</Text>}
    {!!target && <Text selectable style={{ color: colors.foreground }}>대상 · {target}</Text>}
    {!!cwd && <Text selectable style={{ color: colors.foreground }}>작업 경로 · {cwd}</Text>}
    {!!plan && <Text selectable numberOfLines={longPlan && !expanded ? 6 : undefined} style={{ color: colors.foreground }}>{plan}</Text>}
    {(!!details || longPlan) && <Button title={expanded ? "상세 접기" : "전체 내용 보기"} colors={colors}
      expanded={expanded} onPress={() => expand(!expanded)} />}
    {!!details && expanded && <Text selectable style={{ color: colors.foreground, padding: 8,
      backgroundColor: colors.surface1 }}>{details}</Text>}
    {request.kind === "plan" && actions.some(a => a.behavior === "allow") &&
      <Text style={{ color: colors.foreground }}>수락하면 계획 구현을 시작할 수 있습니다.</Text>}
    {!actions.length && <Text style={{ color: colors.foreground }}>{request.kind === "question"
      ? "답변을 입력하려면 원래 대화를 여세요." : "권한의 대상과 범위를 원래 대화에서 확인하고 응답하세요."}</Text>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {actions.map(a => <Button key={a.id} colors={colors} title={a.label} primary={a.variant === "primary"}
        danger={a.behavior === "deny"} disabled={busy || check?.blocked}
        onPress={() => onCheck(a.id)} />)}
      {check?.blocked && <Button title="상태 다시 확인" colors={colors} disabled={busy} onPress={() => onCheck()} />}
      <Button title="원래 대화 열기" colors={colors} onPress={onOpen} />
    </View>
    {(busy || !!check?.message) && <Text accessibilityLiveRegion="polite" style={{ color: colors.foreground }}>
      {busy ? "요청 상태 확인 중…" : check?.message}</Text>}
  </View>;
}

export function Permissions({ host, navigation, theme: { colors } }: Props) {
  const [items, setItems] = useState<Pending[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [checks, setChecks] = useState<Record<string, Feedback>>({});
  const locks = useRef(new Set<string>());
  const epoch = useRef(0);
  const mounted = useRef(false);
  const [busy, setBusy] = useState(new Set<string>());

  useEffect(() => {
    let active = true;
    mounted.current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const start = epoch.current;
      try {
        const next = await listPending(getPaseoClient(host.id).agents);
        if (active && start === epoch.current) {
          // A targeted refresh owns its row until it finishes.
          const locked = new Set(locks.current);
          setItems(old => [...next.filter(i => !locked.has(permissionKey(i))),
            ...old.filter(i => locked.has(permissionKey(i)))]);
          const present = new Set([...locked, ...next.map(permissionKey)]);
          setChecks(old => Object.fromEntries(Object.entries(old).filter(([key]) => present.has(key))));
          setError("");
          setLoaded(true);
        }
      } catch (e) {
        if (active) setError("권한 요청을 조회하지 못했습니다. " + String(e));
      } finally {
        if (active) timer = setTimeout(poll, 4000);
      }
    }
    void poll();
    return () => { active = false; mounted.current = false; clearTimeout(timer); };
  }, [host.id]);

  async function check(item: Pending, actionId?: string) {
    const key = permissionKey(item);
    if (locks.current.has(key)) return;
    locks.current.add(key);
    epoch.current++;
    setBusy(new Set(locks.current));
    try {
      const result = await checkPermission(getPaseoClient(host.id).agents, item, actionId, () => mounted.current);
      if (!mounted.current) return;
      setItems(old => old.flatMap(row => permissionKey(row) === key ? result.item ? [result.item] : [] : [row]));
      if (!result.item) setNotice(result.message);
      setChecks(old => {
        const next = { ...old };
        if (result.item) next[key] = { message: result.message, blocked: result.blocked };
        else delete next[key];
        return next;
      });
    } catch (e) {
      if (mounted.current) setChecks(old => ({ ...old, [key]: { blocked: true, message: "상태 확인 실패 · " + String(e) } }));
    } finally {
      epoch.current++;
      locks.current.delete(key);
      if (mounted.current) setBusy(new Set(locks.current));
    }
  }

  function open(item: Pending) {
    try {
      if (!navigation) throw new Error("현재 화면에서 대화 이동을 사용할 수 없습니다.");
      navigation.openAgent({ agentId: item.agentId, serverId: host.id, focusHost: true });
    } catch (e) { setNotice(String(e)); }
  }

  return <View style={{ gap: 10, backgroundColor: colors.surface1, borderRadius: 8, padding: 12 }}>
    <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 18, fontWeight: "700" }}>대기 중인 권한 요청</Text>
    {!!notice && <Text accessibilityLiveRegion="polite" style={{ color: colors.foreground }}>{notice}</Text>}
    {!!error && <Text accessibilityRole="alert" style={{ color: colors.foreground }}>{error}</Text>}
    {!error && !items.length && <Text style={{ color: colors.foregroundMuted }}>
      {loaded ? "대기 중인 권한 요청이 없습니다." : "권한 요청을 불러오는 중…"}</Text>}
    {items.map(item => {
      const key = permissionKey(item);
      return <RequestCard key={key} item={item} colors={colors} busy={busy.has(key)} check={checks[key]}
        onCheck={actionId => void check(item, actionId)} onOpen={() => open(item)} />;
    })}
  </View>;
}
