import type {
  PluginClientContext,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Board } from "./client/board";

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
  return () => {};
}
