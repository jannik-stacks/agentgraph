import { request } from 'node:http';

export const runTool = async (args: string[]) => {
  const [name, input = '{}', ...extra] = args;
  if (!name || extra.length) throw new Error("usage: agi tool <name> '<json>'");
  try {
    const endpoint = process.env.AGENTGRAPH_TOOL_URL;
    const secret = process.env.AGENTGRAPH_TOOL_SECRET;
    if (!endpoint || !secret) throw new Error('tool calls need a sandbox tool session');
    const url = new URL(endpoint);
    if (url.protocol !== 'http:') throw new Error('tool calls need the local session endpoint');
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: JSON.parse(input) },
    });
    const text = await new Promise<string>((resolve, reject) => {
      const outgoing = request(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        signal: AbortSignal.timeout(60_000),
      });
      outgoing.once('error', reject);
      outgoing.once('response', incoming => {
        let text = '';
        incoming.on('error', reject);
        incoming.on('data', chunk => (text += chunk.toString()));
        incoming.on('end', () =>
          incoming.statusCode === 200 ? resolve(text) : reject(new Error(text || `HTTP ${incoming.statusCode}`))
        );
      });
      outgoing.end(body);
    });
    const { result, error } = JSON.parse(text);
    if (error) throw new Error(error.message);
    const output = result.content.map((part: { text?: string }) => part.text ?? '').join('\n');
    if (result.isError) throw new Error(output);
    return output;
  } catch (error) {
    throw new Error(`Tool ${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
};
