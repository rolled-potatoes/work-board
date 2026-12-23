import { useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginAgentPanelProps, PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView } from "@getpaseo/plugin/client/ui";
import { stages } from "../shared/board";
import { cardScreen, cardsOf, chatUrl, questionScreen, questionsOf, type ChatCard, type ChatCards } from "../shared/chat-cards";
import type { Decision, Inbox } from "../shared/decision-inbox";
import { Question, savedMessage, useSaveQuestion } from "./decisions";

type OpenPanel = (workspaceId: string, agentId: string) => void;

function useCards(chats: ChatCards, hostId: string, agentId: string) {
  const { data, error } = useSyncExternalStore(chats.subscribe, chats.snapshot);
  return { cards: cardsOf(data, hostId, agentId), loading: !data && !error, error };
}

/** One card opens at once. Several cards are listed in the panel. */
export function CardPill({ host, workspaceId, agentId, openScreen, chats, openPanel }: PluginComposerPillItemProps & {
  chats: ChatCards; openPanel: OpenPanel;
}) {
  const { cards } = useCards(chats, host.id, agentId);
  if (!cards.length) return null;
  const only = cards.length === 1 || cards[0].current ? cards[0] : null;
  return <ComposerPill icon="Columns3" label={only ? "카드" : `카드 ${cards.length}개`}
    title={only ? "카드 열기 · " + only.title : "연결된 카드 보기"}
    onPress={() => only ? openScreen(cardScreen(only.task_id, only.archived)) : openPanel(workspaceId, agentId)} />;
}

export function QuestionPill({ host, workspaceId, agentId, inbox, chats, openPanel }: PluginComposerPillItemProps & {
  inbox: Inbox; chats: ChatCards; openPanel: OpenPanel;
}) {
  const { cards } = useCards(chats, host.id, agentId);
  const { questions } = useSyncExternalStore(inbox.subscribe, inbox.snapshot);
  const count = cards.reduce((sum, card) => sum + questionsOf(questions, card.task_id).pending.length, 0);
  if (!count) return null;
  return <ComposerPill icon="MessageCircleQuestion" label={`결정 ${count}건`} title={`대화 옆에서 결정 ${count}건에 답하기`}
    onPress={() => openPanel(workspaceId, agentId)} />;
}

export function CardPanel({ theme: { colors }, host, params: { agentId }, navigation, openScreen, inbox, chats }: PluginAgentPanelProps & {
  inbox: Inbox; chats: ChatCards;
}) {
  const { cards, loading, error } = useCards(chats, host.id, agentId);
  const { questions, questionError } = useSyncExternalStore(inbox.subscribe, inbox.snapshot);
  const saveQuestion = useSaveQuestion(inbox);
  const [notice, setNotice] = useState("");
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const canOpen = typeof openScreen === "function";
  const muted = { color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 } as const;

  function button(label: string, onPress: () => void, expanded?: boolean) {
    return <Pressable key={label} accessibilityRole="button" accessibilityState={{ expanded }} aria-expanded={expanded} onPress={onPress}
      style={({ pressed }) => ({ alignSelf: "flex-start", minHeight: 36, justifyContent: "center", paddingHorizontal: 10, paddingVertical: 6,
        borderWidth: 1, borderRadius: 6, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}>
      <Text style={{ color: colors.foreground, fontSize: 13 }}>{label}</Text>
    </Pressable>;
  }

  function question(item: Decision) {
    return <Question key={item.id} item={item} colors={colors} navigation={navigation} currentChat={chatUrl(host.id, agentId)}
      link={canOpen ? { title: "내 결정에서 보기", open: () => openScreen(questionScreen(item.id)) } : undefined}
      save={async (op, args) => {
        setNotice("");
        const saved = await saveQuestion(op, args);
        if (op !== "decision.retry") setNotice(savedMessage(op) + " · " + saved.question);
      }} />;
  }

  function section(card: ChatCard) {
    const { pending, finished } = questionsOf(questions, card.task_id);
    const open = !!shown[card.task_id];
    return <View key={card.task_id} style={{ gap: 12 }}>
      <View style={{ gap: 6, padding: 12, borderWidth: 1, borderRadius: 8, borderColor: colors.border, backgroundColor: colors.surface0 }}>
        <Text style={muted}>{card.project_title + " · " + stages[card.status] + (card.archived ? " · 보관된 프로젝트" : "")}</Text>
        <Text selectable accessibilityRole="header" style={{ color: colors.foreground, fontSize: 15, lineHeight: 21, fontWeight: "700" }}>{card.title}</Text>
        {!!card.step && <Text selectable style={{ color: colors.foreground, fontSize: 13 }}>{"단계 · " + card.step}</Text>}
        {!!card.next && card.status !== "done" && <Text selectable style={{ color: colors.foreground, fontSize: 13 }}>{"다음 · " + card.next}</Text>}
        {canOpen && button("카드 열기", () => openScreen(cardScreen(card.task_id, card.archived)))}
      </View>
      {pending.map(question)}
      {questions && !pending.length && <Text style={muted}>답을 기다리는 결정이 없습니다.</Text>}
      {finished.length > 0 && button(`지난 결정 ${finished.length}건 ${open ? "접기" : "보기"}`,
        () => setShown((old) => ({ ...old, [card.task_id]: !open })), open)}
      {open && finished.map(question)}
    </View>;
  }

  return <ScrollView style={{ flex: 1, backgroundColor: colors.surface1 }} contentContainerStyle={{ padding: 12, gap: 16 }}>
    <Text role="status" aria-live="polite" accessibilityLiveRegion="polite"
      style={{ color: colors.foreground, display: notice ? "flex" : "none" }}>{notice}</Text>
    {[error && "카드를 갱신하지 못했습니다. " + error, questionError].filter(Boolean).map((text) =>
      <Text key={text} accessibilityRole="alert" style={{ color: colors.statusDanger }}>{text}</Text>)}
    {loading && <Text style={{ color: colors.foreground }}>카드를 불러오는 중…</Text>}
    {!loading && !error && !cards.length && <Text style={{ color: colors.foreground }}>이 대화에 연결된 카드가 없습니다.</Text>}
    {cards.map(section)}
  </ScrollView>;
}
