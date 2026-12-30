// Which room the person chose last on the page, for each host of the app. It is known until the app is loaded anew.
const chosen = new Map();
// Selector choices on this host waiting to be saved once by the next read.
const pending = new Map();

/** Notes the agent whose room the page was opened with. Without one the plugin has picked the room, and nothing changes. */
export const remember = (host, agent) => { if (agent) chosen.set(host, agent); };

/** Drops a remembered choice for `host` when it still names `agent` (for example, after that agent was disconnected). */
export const forget = (host, agent) => { if (!agent || chosen.get(host) === agent) chosen.delete(host); };

/** What the side bar opens the page with, so that the chosen room is still there. */
export const paramsOf = host => (chosen.has(host) ? { agent: chosen.get(host) } : undefined);

/** Marks a selector choice so the next read tells the plugin to save it once. */
export const markChosen = (host, agent) => { if (agent) pending.set(host, agent); };

/** Whether this read carries a fresh selector choice for `agent` on `host`. */
export const isChosen = (host, agent) => Boolean(agent) && pending.get(host) === agent;

/** Clears the pending selector choice once the read that carried it has succeeded or its agent is gone. */
export const clearChosen = (host, agent) => { if (agent && pending.get(host) === agent) pending.delete(host); };

/** Which agent the open page asks for: the room held for this open page, or the person's choice. */
export const askedAgent = (chosenAgent, pickedAgent) => pickedAgent ?? chosenAgent;

/**
 * Keeps the plugin-picked agent for this open page once a list has come for it, without noting it as a person's choice.
 * When a chosen agent is gone and the plugin answers with another room's list, holds that room too.
 */
export function keepPicked(chosenAgent, currentPicked, answer) {
  if (answer?.list && answer?.agent) return chosenAgent && answer.agent === chosenAgent ? undefined : answer.agent;
  if (currentPicked && answer?.agent === currentPicked) return currentPicked;
  return undefined;
}

/** Updates open-page state after a read answer, clearing a waiting choice only when a list came back or the chosen agent is gone. */
export function applyAnswer(host, chosenAgent, currentPicked, answer) {
  const target = askedAgent(chosenAgent, currentPicked);
  if (answer?.list) {
    if (target) clearChosen(host, target);
    if (chosenAgent && answer.agent && answer.agent !== chosenAgent) {
      forget(host, chosenAgent);
      clearChosen(host, chosenAgent);
    }
  } else if (chosenAgent && !answer?.error && Array.isArray(answer?.connections) && !answer.connections.some(item => item.agent_id === chosenAgent)) {
    forget(host, chosenAgent);
    clearChosen(host, chosenAgent);
  }
  return keepPicked(chosenAgent, currentPicked, answer);
}
