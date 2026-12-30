// The page "Room requests" in the Paseo app. It shows what `rooms requests` prints; see "Open requests" in the README.
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { paramsOf } from "./client/choice.mjs";
import { RequestsScreen } from "./client/screen";

function RequestsItem({ host, currentScreen, openScreen }: PluginSidebarItemProps) {
  return <SidebarRow icon="ListChecks" active={currentScreen?.screenId === "requests"} onPress={() => openScreen({ screenId: "requests", params: paramsOf(host.id) })} />;
}

export default function contribute(plugin: PluginClientContext) {
  plugin.addScreen({ id: "requests", title: "Room requests", Component: RequestsScreen });
  plugin.addSidebarHeaderItem({ id: "requests", title: "Room requests", Component: RequestsItem });
  return () => {};
}
