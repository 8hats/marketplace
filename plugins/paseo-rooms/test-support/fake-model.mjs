import { once } from 'node:events';
import { createServer } from 'node:http';

/**
 * A stand-in for the model behind a real provider program, over the three interfaces that Claude Code,
 * Codex and OpenCode use. It decides nothing: `play` gives it the tool calls to ask for, one after another.
 * A step is `{ shell }`, a command line, or `{ tool, args }`, a room tool, or `{ describe }`, a room tool whose
 * description the models of Claude Code and Codex have to look up before they use it, or a function that gets everything
 * that the provider sent to the model and returns such a step.
 */
export class FakeModel {
  #steps = [];
  #results = [];
  #count = 0;
  #idle = null;
  /** Whether a call was asked for whose answer has not come yet. */
  #asked = false;
  /** How many requests came, to prove that a provider uses this model and not a real one. */
  requests = 0;

  async listen() {
    this.server = createServer((request, response) => this.#serve(request, response).catch(error => { this.#idle?.reject(error); response.destroy(); }));
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    this.url = `http://127.0.0.1:${this.server.address().port}`;
  }
  close() { this.server?.closeAllConnections(); this.server?.close(); }

  /** Plays the steps in the agent's next turn. Resolves with the text that the model got back from each. */
  play(steps) {
    this.#steps = [...steps];
    this.#results = [];
    this.#asked = false;
    this.#idle = Promise.withResolvers();
    return this.#idle.promise;
  }

  /**
   * The next step, once the answer to the last one is noted. A request without tools or without that answer
   * is not part of the turn: providers also ask for titles and the like.
   * @param result what the provider sent back for the last call, or undefined
   */
  #next(sent, result, tools) {
    if (!this.#idle || !tools || (this.#asked && result === undefined)) return null;
    if (this.#asked) this.#results.push(text(result));
    const step = this.#steps.shift();
    this.#asked = Boolean(step);
    if (step) { this.#count++; return typeof step === 'function' ? step(sent) : step; }
    this.#idle.resolve(this.#results);
    this.#idle = null;
    return null;
  }

  async #serve(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method !== 'POST' || request.url.includes('count_tokens')) { response.writeHead(404).end('{}'); return; }
    this.requests++;
    const sent = Buffer.concat(chunks).toString(), body = JSON.parse(sent);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (request.url.includes('/messages')) this.#anthropic(sent, body, response);
    else if (request.url.includes('/responses')) this.#responses(sent, body, response);
    else this.#chat(sent, body, response);
    response.end();
  }

  #anthropic(sent, body, response) {
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const names = (body.tools ?? []).map(tool => tool.name);
    const result = body.messages.flatMap(message => message.content).find(part => part.type === 'tool_result' && part.tool_use_id === `t${this.#count}`);
    const step = this.#next(sent, result?.content, names.includes('Bash'));
    const call = () => {
      if (step.shell) return { name: 'Bash', input: { command: step.shell, description: 'check' } };
      if (step.describe) return { name: 'ToolSearch', input: { query: `select:mcp__paseo-rooms__${step.describe}`, max_results: 1 } };
      return { name: names.find(name => name.endsWith(step.tool)), input: step.args };
    };
    const { name, input } = step ? call() : {};
    const block = step ? { type: 'tool_use', id: `t${this.#count}`, name, input: {} } : { type: 'text', text: '' };
    event('message_start', { message: { id: `m${this.#count}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: block });
    event('content_block_delta', { index: 0, delta: step ? { type: 'input_json_delta', partial_json: JSON.stringify(input) } : { type: 'text_delta', text: 'done' } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: step ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } });
    event('message_stop', {});
  }

  #responses(sent, body, response) {
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    // Codex gives its model one tool, which runs JavaScript that calls the shell and the room tools.
    const tools = body.input.flatMap(item => item.tools ?? []).flatMap(item => item.tools ?? []);
    const result = body.input.find(item => item.type?.endsWith('_output') && item.call_id === `c${this.#count}`);
    const step = this.#next(sent, result?.output, tools.some(tool => tool.name === 'exec'));
    const script = () => {
      if (step.shell) return `text((await tools.exec_command(${JSON.stringify({ cmd: step.shell, yield_time_ms: 30000 })})).output)`;
      const found = `ALL_TOOLS.find(tool => tool.name.endsWith(${JSON.stringify(step.tool ?? step.describe)}))`;
      return step.describe ? `text(${found}.description)` : `text(await tools[${found}.name](${JSON.stringify(step.args)}))`;
    };
    event('response.created', { response: { id: `r${this.#count}` } });
    event('response.output_item.done', { output_index: 0, item: step ? { type: 'custom_tool_call', id: `f${this.#count}`, call_id: `c${this.#count}`, name: 'exec', input: script() } : { type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } });
    event('response.completed', { response: { id: `r${this.#count}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
  }

  #chat(sent, body, response) {
    const names = (body.tools ?? []).map(tool => tool.function.name), shell = names.find(name => ['bash', 'shell'].includes(name));
    const result = body.messages.find(message => message.role === 'tool' && message.tool_call_id === `t${this.#count}`);
    const step = this.#next(sent, result?.content, shell !== undefined);
    const chunk = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({ id: `c${this.#count}`, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (step) chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `t${this.#count}`, type: 'function', function: { name: step.shell ? shell : names.find(name => name.endsWith(step.tool)), arguments: JSON.stringify(step.shell ? { command: step.shell, description: 'check' } : step.args) } }] });
    else chunk({ role: 'assistant', content: 'done' });
    chunk({}, step ? 'tool_calls' : 'stop');
    response.write('data: [DONE]\n\n');
  }
}

const text = content => (typeof content === 'string' ? content : content.map(part => part.text ?? '').join(''));
