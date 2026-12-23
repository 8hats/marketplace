import { checkAgentId } from './storage.mjs';

/**
 * Create one connect function for the plugin's shared Bindings instance.
 * The callback exchanges the invitation and returns the connector's public connection row.
 * Keep same-agent attempts in order through the binding write.
 */
export function createConnect(bindings) {
  const pending = new Map();

  return async function connect(agentId, useInvitation) {
    checkAgentId(agentId);
    const previous = pending.get(agentId);
    const turn = Promise.withResolvers();
    pending.set(agentId, turn.promise);
    try {
      await previous;
      try {
        bindings.assertCanConnect(agentId);
      } catch (error) {
        if (error.code === 'connection_limit_reached') {
          error.message += ' In this version an agent can be in one room at a time. Your invitation link was not used.'
            + ` To switch, run rooms disconnect ${agentId} and connect again.`;
        }
        throw error;
      }

      const connection = await useInvitation();
      bindings.add(agentId, connection);
      return connection;
    } finally {
      if (pending.get(agentId) === turn.promise) pending.delete(agentId);
      turn.resolve();
    }
  };
}
