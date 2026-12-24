// `ac_read` can read the history from its newest entry back. The connector's own `ac_read` starts at the oldest one,
// and its cursor ends with every new entry. The room service also has a list of messages and files for agents that
// starts at the newest page and whose cursor stays valid. Only this argument uses it.
import { failure } from './failure.mjs';
import { markAuthors, ROOM_CONTENT_NOTICE } from './marks.mjs';

/** The page size of the history that starts at the oldest entry. */
const PAGE = 20;
/** The connector's own limit. */
const MAX_CURSOR = 8000;
const ORDERS = ['oldest', 'newest'];

/** The tool as agents see it: with the argument, which the connector does not have. */
export function withOrder(tool) {
  if (tool.name !== 'ac_read') return tool;
  return {
    ...tool,
    description: `${tool.description} To read the newest messages and files of the room first, pass kind "history" and order "newest", and again with next_cursor as cursor for the ones before.`,
    inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties,
      order: { type: 'string', enum: ORDERS, description: 'Only for kind "history" without id. "newest": messages and files, the newest page first, each page in the order of time. "oldest" is the default.' },
    } },
  };
}

/** Refuses a wrong order before the room is asked. */
export function checkOrder({ order, kind, cursor, ...more }) {
  if (order === undefined) return;
  if (!ORDERS.includes(order) || kind !== 'history' || more.id !== undefined) throw failure('invalid_request', 'order must be "oldest" or "newest", with kind "history" and without id.');
  if (order === 'oldest') return;
  if (Object.keys(more).length > 0) throw failure('invalid_request', 'With order "newest" pass only kind and cursor.');
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.trim() === '' || cursor.length > MAX_CURSOR)) throw failure('invalid_request', 'cursor must be the next_cursor of the call before.');
}

/** Runs `ac_read`, in the shape of the connector's own answer. */
export async function readInOrder(client, handler, { order, ...args }) {
  if (order !== 'newest') return handler(args, {});
  if (!client.row) throw failure('not_connected', 'This agent has no open room connection.');
  const data = await client.request(`/messages?${new URLSearchParams({ limit: PAGE, ...(args.cursor && { cursor: args.cursor }) })}`);
  if (!Array.isArray(data?.items)) throw failure('invalid_central_response', 'The room answered with something else than a list of messages.');
  const answer = { status: 'ok', data: markAuthors(data, client.row?.agent_id), room_content_notice: ROOM_CONTENT_NOTICE };
  return { content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer };
}
