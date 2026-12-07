import type {
  PluginClientContext,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Board } from "./client/board";
import { Decisions } from "./client/decisions";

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
function DecisionItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Columns3"
      label="내 결정"
      active={currentScreen?.screenId === "decisions"}
      onPress={() => openScreen({ screenId: "decisions" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "board",
    title: "작업 보드",
    Component: (props) => <Board key={props.host.id} {...props} />,
  });
  client.addSidebarHeaderItem({
    id: "board",
    title: "작업 보드",
    Component: Item,
  });
  client.addScreen({
    id: "decisions",
    title: "내 결정",
    Component: (props) => <Decisions key={props.host.id} {...props} />,
  });
  client.addSidebarHeaderItem({
    id: "decisions",
    title: "내 결정",
    Component: DecisionItem,
  });
  return () => {};
}
