// The frame around the page. The page itself is HTML in a sandbox without network or storage; it gets finished words
// from here (view.mjs) and tells what the person pressed. Nothing from the room is ever HTML or a command.
import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { HtmlFrame, type HtmlFrameErrorEvent, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { mark, read } from "../shared/page";
import html from "./page.html.txt";
import { applyAnswer, askedAgent, isChosen, markChosen, remember } from "./choice.mjs";
import { coverTimer, decideFrameError, FRAME_GIVE_UP_MESSAGE, isCovered, isDark, isDrawn, openingPage, partsOf, uncovered, viewOf } from "./view.mjs";

/** How often the open page looks again, in ms. Each look asks the room for its newest messages. */
const EVERY = 30000;

export function RequestsScreen({ theme, host, params, openScreen }: PluginScreenProps) {
  const frame = useRef<HtmlFrameHandle>(null);
  const dark = isDark(theme.colors.surface0);
  const darkNow = useRef(dark);
  darkNow.current = dark;
  // Set the opening theme once per mounted screen; only a Paseo navigation error builds the frame anew (at most three
  // times while open). On a theme change, Paseo's web app builds the whole screen anew and loses what was typed or
  // opened — that is Paseo's doing; only where the screen stays does the change arrive by message.
  const [frameState, setFrameState] = useState(() => ({ reloads: 0, givenUp: false, html: openingPage(html, dark) }));
  const reloadsNow = useRef(frameState.reloads);
  reloadsNow.current = frameState.reloads;
  const [ready, setReady] = useState({ forReload: 0, count: 0 });
  const callRead = useRpc(read), callMark = useRpc(mark), agent = params?.agent;
  // The side bar opens the page without saying which room, so the choice is noted for it.
  useEffect(() => remember(host.id, agent), [host.id, agent]);
  // Once a list has come for a room the plugin picked, keep asking for it while the page stays open.
  const scope = useRef({ host: host.id, agent }), picked = useRef<string | undefined>(undefined), loadOlder = useRef(false);
  if (scope.current.host !== host.id || scope.current.agent !== agent) {
    scope.current = { host: host.id, agent };
    picked.current = undefined;
    loadOlder.current = false;
  }
  const query = useQuery({
    queryKey: ["paseo-rooms", "requests", agent ?? null],
    queryFn: async () => {
      const runScope = scope.current;
      const target = askedAgent(agent, picked.current);
      const saveChoice = isChosen(host.id, target);
      const input = { agent: target, ...(loadOlder.current ? { load_older_unsorted: true } : {}), ...(saveChoice ? { chosen: true } : {}) };
      const answer = JSON.parse((await callRead(input)).json);
      if (scope.current === runScope) picked.current = applyAnswer(host.id, agent, picked.current, answer);
      return answer;
    },
    refetchInterval: EVERY,
  });
  const view = useMemo(() => viewOf(query.data ?? null, { dark, failed: query.isError }), [query.data, query.isError, dark]);

  // The page says when it is loaded, also after the app has rebuilt the frame. Only then can it be told anything.
  useEffect(() => {
    if (frameState.givenUp || ready.count === 0 || ready.forReload !== frameState.reloads) return;
    for (const part of partsOf(view)) frame.current?.postMessage(part);
  }, [frameState.givenUp, frameState.reloads, ready, view]);

  // What came of a press goes to the page after the list that was read after it. So the state is set only then, and this
  // effect stands below the one for the list.
  const marked = useRef<{ agent: string; row: string; error: string | null }[]>([]), [marks, setMarks] = useState(0);
  useEffect(() => { for (const item of marked.current.splice(0)) frame.current?.postMessage({ type: "marked", ...item }); }, [marks]);
  const loadedOlder = useRef<{ agent: string; error: string | null }[]>([]), [olderLoads, setOlderLoads] = useState(0);
  useEffect(() => { for (const item of loadedOlder.current.splice(0)) frame.current?.postMessage({ type: "loaded_older", ...item }); }, [olderLoads]);

  const onFrameError = useCallback((event: HtmlFrameErrorEvent) => {
    setFrameState(current => {
      if (current.givenUp) return current;
      const next = decideFrameError(event?.type, current.reloads);
      if (next.action === "nothing") return current;
      if (next.action === "give_up") return { ...current, givenUp: true };
      return { reloads: next.reloads, givenUp: false, html: openingPage(html, darkNow.current) };
    });
  }, []);

  // A plain cover lies over each frame until its page says it is drawn, or its time is up. `bare` is the newest frame
  // without one.
  const [bare, setBare] = useState(-1);
  const covered = isCovered(frameState, bare);
  useEffect(() => covered ? coverTimer(() => setBare(newest => uncovered(newest, frameState.reloads))) : undefined, [covered, frameState.reloads]);

  const client = useQueryClient();
  const onMessage = useCallback(async (message: unknown) => {
    const said = (message ?? {}) as Record<string, unknown>, text = (key: string) => String(said[key] ?? "");
    if (said.type === "ready") setReady(current => ({ forReload: reloadsNow.current, count: current.count + 1 }));
    if (said.type === "choose") {
      const next = text("agent");
      markChosen(host.id, next);
      openScreen({ screenId: "requests", params: { agent: next } });
    }
    if (said.type === "load_older") {
      const targetAgent = text("agent"), runScope = scope.current;
      let error: string | null = null;
      try {
        const answer = JSON.parse((await callRead({ agent: targetAgent, load_older_unsorted: true })).json);
        if (answer.error) error = answer.error.message ?? "Older messages could not be loaded.";
        else if (!answer.list) error = "Older messages could not be loaded.";
        else if (scope.current === runScope) {
          loadOlder.current = true;
          picked.current = applyAnswer(host.id, agent, picked.current, answer);
          await client.cancelQueries({ queryKey: ["paseo-rooms", "requests", agent ?? null] });
          if (scope.current === runScope) client.setQueryData(["paseo-rooms", "requests", agent ?? null], answer);
        }
      } catch {
        error = "Paseo did not answer, so older messages could not be loaded.";
      }
      loadedOlder.current.push({ agent: targetAgent, error });
      setOlderLoads(count => count + 1);
      return;
    }
    if (said.type !== "mark") return;
    // The page names the agent: the person may have chosen another room since.
    const targetAgent = text("agent"), row = text("row");
    let error: string | null = null;
    try { error = JSON.parse((await callMark({ agent: targetAgent, row, state: said.state === "closed" ? "closed" : "open", name: text("name") })).json).error?.message ?? null; }
    catch { error = "Paseo did not answer, so it is not known whether this was saved."; }
    await client.invalidateQueries({ queryKey: ["paseo-rooms", "requests"] });
    marked.current.push({ agent: targetAgent, row, error });
    setMarks(count => count + 1);
  }, [agent, callMark, callRead, client, host.id, openScreen]);

  // Bound to the frame of this drawing, so that a late word of an earlier frame is known as such.
  const shownReload = frameState.reloads;
  const onFrameMessage = useCallback((message: unknown) => {
    if (isDrawn(message)) setBare(newest => uncovered(newest, shownReload));
    else void onMessage(message);
  }, [onMessage, shownReload]);

  const style = useMemo(() => ({ flex: 1, backgroundColor: theme.colors.surface0 }), [theme.colors.surface0]);
  const coverStyle = useMemo(() => ({ position: "absolute" as const, top: 0, right: 0, bottom: 0, left: 0, backgroundColor: theme.colors.surface0 }), [theme.colors.surface0]);
  const giveUpStyle = useMemo(() => ({
    flex: 1,
    justifyContent: "center" as const,
    alignItems: "center" as const,
    padding: 24,
    backgroundColor: theme.colors.surface0,
  }), [theme.colors.surface0]);
  const giveUpTextStyle = useMemo(() => ({
    color: theme.colors.foreground,
    fontSize: theme.fontSize?.base ?? 15,
    lineHeight: Math.round((theme.fontSize?.base ?? 15) * 1.5),
    textAlign: "center" as const,
    maxWidth: 480,
  }), [theme.colors.foreground, theme.fontSize?.base]);

  if (frameState.givenUp) {
    return (
      <View style={giveUpStyle}>
        <Text testID="rooms-frame-give-up" style={giveUpTextStyle}>{FRAME_GIVE_UP_MESSAGE}</Text>
      </View>
    );
  }
  return (
    <View style={style}>
      <HtmlFrame key={frameState.reloads} ref={frame} html={frameState.html} fill onMessage={onFrameMessage} onError={onFrameError} />
      {covered ? <View testID="rooms-frame-cover" pointerEvents="none" aria-hidden style={coverStyle} /> : null}
    </View>
  );
}
