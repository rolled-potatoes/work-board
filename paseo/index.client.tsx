import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { getPaseoClient } from "@getpaseo/plugin/client";
import { createInbox, inboxIndicator, type Inbox } from "./shared/decision-inbox";
import { boardCounts, chatCard, rpc, userDecision } from "./shared/board";
import { createChatCards, type ChatCards } from "./shared/chat-cards";
import { createCounts, type CountsStore } from "./shared/board-counts";
import { listPending } from "./shared/permissions";
import type {
  PluginClientContext,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { ModelPolicy } from "./client/model-policy";
import { Board } from "./client/board";
import { BoardCounts } from "./client/board-counts";
import { CardPanel, CardPill, QuestionPill, WorkspaceCardPanel } from "./client/chat-links";
import { Decisions } from "./client/decisions";
import { FontSize } from "./client/font-size";
import { FontSizeControl } from "./client/font-size-control";
import { labelDecisionRow } from "./client/web";

function DecisionItem({ currentScreen, openScreen, theme, inbox }: PluginSidebarItemProps & { inbox: Inbox }) {
  const [rowWidth, setRowWidth] = useState(0);
  const indicator = inboxIndicator(useSyncExternalStore(inbox.subscribe, inbox.snapshot));
  const description = typeof indicator === "number" ? `대기 ${indicator}건` : indicator;
  const indicatorRef = useRef<View>(null);
  useLayoutEffect(() => {
    if (description) return labelDecisionRow(indicatorRef.current, description);
  }, [description]);
  return (
    <View onLayout={({ nativeEvent }) => setRowWidth(nativeEvent.layout.width)}>
      <SidebarRow
        icon="Columns3"
        label="내 결정"
        trailing={indicator === null ? null : (
          <View
            ref={indicatorRef}
            style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
          >
            {typeof indicator === "number" && (
              <View aria-hidden style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: theme.colors.accent }} />
            )}
            <Text
              accessibilityLabel={description ?? undefined}
              style={{
                // Leave room for the host icon, title and row insets at minimum width.
                maxWidth: rowWidth ? rowWidth * 0.4 : undefined,
                textAlign: "right",
                fontSize: 12,
                color: theme.colors.foreground,
              }}
            >
              {indicator}
            </Text>
          </View>
        )}
        active={currentScreen?.screenId === "decisions"}
        onPress={() => openScreen({ screenId: "decisions" })}
      />
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  const inboxes = new Map<string, Inbox>();
  function inboxFor(hostId: string) {
    let inbox = inboxes.get(hostId);
    if (!inbox) {
      inbox = createInbox({
        questions: async () => userDecision.array().parse(await client.rpc(rpc, { op: "decision.list", args: {} })),
        permissions: async () => listPending(getPaseoClient(hostId).agents),
      });
      inboxes.set(hostId, inbox);
    }
    return inbox;
  }
  const counters = new Map<string, CountsStore>();
  function countsFor(hostId: string) {
    let store = counters.get(hostId);
    if (!store) {
      store = createCounts(async () => boardCounts.parse(await client.rpc(rpc, { op: "board.counts", args: {} })));
      counters.set(hostId, store);
    }
    return store;
  }
  const chats = new Map<string, ChatCards>();
  function chatsFor(hostId: string) {
    let store = chats.get(hostId);
    if (!store) {
      store = createChatCards(async () => chatCard.array().parse(await client.rpc(rpc, { op: "board.chats", args: {} })));
      chats.set(hostId, store);
    }
    return store;
  }
  client.addSettingsScreen({ id: "models", title: "추천 모델 설정", icon: "Settings",
    Component: props => <FontSize><ModelPolicy key={props.host.id} theme={props.theme} /></FontSize>,
  });
  client.addSettingsScreen({ id: "font-size", title: "글자 크기", icon: "Type",
    Component: ({ theme }) => <FontSize><View style={{ paddingVertical: 12 }}><FontSizeControl colors={theme.colors} /></View></FontSize>,
  });
  client.addScreen({
    id: "board",
    title: "작업 보드",
    Component: (props) => <FontSize><Board key={props.host.id} {...props} openModelSettings={() => client.openSettings("models")} inbox={inboxFor(props.host.id)} /></FontSize>,
  });
  client.addSidebarHeaderItem({
    id: "board",
    title: "작업 보드",
    Component: props => <FontSize><BoardCounts {...props} store={countsFor(props.host.id)} /></FontSize>,
  });
  client.addScreen({
    id: "decisions",
    title: "내 결정",
    Component: (props) => <FontSize><Decisions key={props.host.id} {...props} inbox={inboxFor(props.host.id)} chats={chatsFor(props.host.id)} /></FontSize>,
  });
  client.addSidebarHeaderItem({
    id: "decisions",
    title: "내 결정",
    Component: props => <DecisionItem {...props} inbox={inboxFor(props.host.id)} />,
  });
  client.addAgentPanel({
    id: "card",
    title: "카드와 결정",
    icon: "Columns3",
    locations: ["explorer", "workspace"],
    minWidth: 340,
    Component: props => <FontSize><CardPanel key={props.host.id + props.params.agentId} {...props}
      inbox={inboxFor(props.host.id)} chats={chatsFor(props.host.id)} /></FontSize>,
  });
  // The new-tab list leaves out agent panels, so the user opens this one there.
  client.addWorkspacePanel({
    id: "workspace-cards",
    title: "카드와 결정",
    icon: "Columns3",
    locations: ["explorer", "workspace"],
    minWidth: 340,
    Component: props => <FontSize><WorkspaceCardPanel key={props.host.id + props.workspaceId} {...props}
      inbox={inboxFor(props.host.id)} chats={chatsFor(props.host.id)} /></FontSize>,
  });
  // Older apps have no pills. The panel and the screens still work there.
  if (client.addComposerPillItem) {
    const openPanel = (workspaceId: string, agentId: string) => {
      client.workspaceLayout(workspaceId).open({ panelId: "card", params: { agentId } }, { placement: { type: "explorer" } });
    };
    client.addComposerPillItem({ id: "card", title: "작업 보드 카드",
      Component: props => <CardPill {...props} chats={chatsFor(props.host.id)} openPanel={openPanel} /> });
    client.addComposerPillItem({ id: "questions", title: "내 결정",
      Component: props => <QuestionPill {...props} inbox={inboxFor(props.host.id)} chats={chatsFor(props.host.id)} openPanel={openPanel} /> });
  }
  return () => {};
}
