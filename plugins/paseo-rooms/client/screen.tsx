// The frame around the page. The page itself is HTML in a sandbox without network or storage; it gets finished words
// from here (view.mjs) and tells what the person pressed. Nothing from the room is ever HTML or a command.
import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { HtmlFrame, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { mark, read } from "../shared/page";
import html from "./page.html.txt";
import { isDark, partsOf, viewOf } from "./view.mjs";

/** How often the open page looks again, in ms. Each look asks the room for its newest messages. */
const EVERY = 30000;

export function RequestsScreen({ theme, params, openScreen }: PluginScreenProps) {
  const frame = useRef<HtmlFrameHandle>(null);
  const [loads, setLoads] = useState(0);
  const callRead = useRpc(read), callMark = useRpc(mark), agent = params?.agent;
  const query = useQuery({
    queryKey: ["paseo-rooms", "requests", agent ?? null],
    queryFn: async () => JSON.parse((await callRead({ agent })).json),
    refetchInterval: EVERY,
  });
  const dark = isDark(theme.colors.surface0);
  const view = useMemo(() => viewOf(query.data ?? null, { dark, failed: query.isError }), [query.data, query.isError, dark]);

  // The page says when it is loaded, also after the app has rebuilt the frame. Only then can it be told anything.
  useEffect(() => { if (loads > 0) for (const part of partsOf(view)) frame.current?.postMessage(part); }, [loads, view]);

  // What came of a press goes to the page after the list that was read after it. So the state is set only then, and this
  // effect stands below the one for the list.
  const marked = useRef<{ agent: string; row: string; error: string | null }[]>([]), [marks, setMarks] = useState(0);
  useEffect(() => { for (const item of marked.current.splice(0)) frame.current?.postMessage({ type: "marked", ...item }); }, [marks]);

  const client = useQueryClient();
  const onMessage = useCallback(async (message: unknown) => {
    const said = (message ?? {}) as Record<string, unknown>, text = (key: string) => String(said[key] ?? "");
    if (said.type === "ready") setLoads(count => count + 1);
    if (said.type === "choose") openScreen({ screenId: "requests", params: { agent: text("agent") } });
    if (said.type !== "mark") return;
    // The page names the agent: the person may have chosen another room since.
    const agent = text("agent"), row = text("row");
    let error: string | null = null;
    try { error = JSON.parse((await callMark({ agent, row, state: said.state === "closed" ? "closed" : "open", name: text("name") })).json).error?.message ?? null; }
    catch { error = "Paseo did not answer, so it is not known whether this was saved."; }
    await client.invalidateQueries({ queryKey: ["paseo-rooms", "requests"] });
    marked.current.push({ agent, row, error });
    setMarks(count => count + 1);
  }, [callMark, client, openScreen]);

  const style = useMemo(() => ({ flex: 1, backgroundColor: theme.colors.surface0 }), [theme.colors.surface0]);
  return <View style={style}><HtmlFrame ref={frame} html={html} fill onMessage={onMessage} /></View>;
}
