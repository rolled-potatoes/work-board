import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { getPaseoClient } from "@getpaseo/plugin/client";
import { createInbox, inboxIndicator, type Inbox } from "./shared/decision-inbox";
import { rpc, userDecision } from "./shared/board";
import { listPending } from "./shared/permissions";
import type {
  PluginClientContext,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { ModelPolicy } from "./client/model-policy";
import { Board } from "./client/board";
import { Decisions } from "./client/decisions";
import { labelDecisionRow } from "./client/web";

function Item({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Columns3"
      label="작업 보드"
      active={currentScreen?.screenId === "board"}
      onPress={() => openScreen({ screenId: "board" })}
    />
  );
}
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
  client.addSettingsScreen({ id: "models", title: "전역 모델 설정", icon: "Settings",
    Component: props => <ModelPolicy key={props.host.id} theme={props.theme} />,
  });
  client.addScreen({
    id: "board",
    title: "작업 보드",
    Component: (props) => <Board key={props.host.id} {...props} openModelSettings={() => client.openSettings("models")} />,
  });
  client.addSidebarHeaderItem({
    id: "board",
    title: "작업 보드",
    Component: Item,
  });
  client.addScreen({
    id: "decisions",
    title: "내 결정",
    Component: (props) => <Decisions key={props.host.id} {...props} inbox={inboxFor(props.host.id)} />,
  });
  client.addSidebarHeaderItem({
    id: "decisions",
    title: "내 결정",
    Component: props => <DecisionItem {...props} inbox={inboxFor(props.host.id)} />,
  });
  return () => {};
}
