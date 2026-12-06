import { Schema } from 'effect';
import type { Harness, HarnessStreamPart } from '../src/harnesses.ts';
import { makeResultServer, resultTool } from '../src/result.ts';
import {
  getBlockText,
  makeCacheCounts,
  makeLineParser,
  makeToolClassifier,
  makePrefixedToolForms,
  modelTimeouts,
  some,
  splitToolPattern,
} from './helpers.ts';

const { String: Str, Number: Num, Boolean: Bool, Unknown, Struct, optional: opt } = Schema;

const ClaudeBlock = Struct({
  ...some(Str, 'type', 'text', 'thinking', 'id', 'name', 'tool_use_id'),
  ...some(Unknown, 'input', 'content'),
  is_error: opt(Bool),
});
const ClaudeLine = Struct({
  ...some(Str, 'type', 'subtype', 'session_id', 'model', 'result'),
  is_error: opt(Bool),
  message: opt(
    Struct({
      ...some(Str, 'id', 'model'),
      content: opt(Schema.Union([Str, Schema.Array(ClaudeBlock)])),
      usage: opt(
        Struct(some(Num, 'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'))
      ),
    })
  ),
  permission_denials: opt(
    Schema.Array(Struct({ ...some(Str, 'tool_use_id', 'tool_name'), ...some(Unknown, 'tool_input') }))
  ),
  modelUsage: opt(
    Schema.Record(
      Str,
      Struct(some(Num, 'inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'))
    )
  ),
});

type Tokens = [input: number, output: number, read: number, write: number];

const sumTokens = (list: Tokens[]) => [0, 1, 2, 3].map(i => list.reduce((n, t) => n + t[i]!, 0)) as Tokens;

const makeUsage = (model: string, [input, output, read, write]: Tokens): HarnessStreamPart => ({
  type: 'usage',
  input: input + read + write,
  output,
  ...makeCacheCounts(read, write),
  model,
});

const claudeNames: Record<string, string> = {
  read: 'Read',
  grep: 'Grep',
  glob: 'Glob',
  edit: 'Edit',
  write: 'Write',
  bash: 'Bash',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
};

const claudeTools = (tools: string[]) =>
  makePrefixedToolForms(tools).map(tool => {
    const { name, glob } = splitToolPattern(tool);
    const mapped = claudeNames[name]!;
    return glob === undefined ? mapped : `${mapped}(${glob})`;
  });

export const claude = (): Harness => ({
  name: 'claude',
  package: '@anthropic-ai/claude-code',
  classify: makeToolClassifier({ write: ['edit', 'write', 'bash'], read: Object.keys(claudeNames) }),
  key: 'ANTHROPIC_AUTH_TOKEN',
  check: agent =>
    agent.tools.flatMap(tool => {
      const { name } = splitToolPattern(tool);
      return Object.hasOwn(claudeNames, name) ? [] : [`has no ${name} tool`];
    }),
  command: (spec, route) => {
    const list = claudeTools(spec.tools);
    const allowed = [
      ...list,
      ...(spec.returns ? [resultTool] : []),
      ...(spec.mcp?.tools.map(name => `mcp__tools__${name}`) ?? []),
    ];
    const servers = {
      ...(spec.returns && { agentgraph: makeResultServer(spec.returns) }),
      ...(spec.mcp && {
        tools: { type: 'http', url: spec.mcp.url, headers: { Authorization: 'Bearer ${AGENTGRAPH_TOOL_SECRET}' } },
      }),
    };
    return {
      cmd: 'claude',
      args: [
        '--print',
        '--output-format',
        'stream-json',
        '--verbose',
        ...(Object.keys(servers).length ? ['--mcp-config', JSON.stringify({ mcpServers: servers })] : ['--safe-mode']),
        '--restricted',
        '--strict-mcp-config',
        '--settings',
        JSON.stringify({ attribution: { commit: '', pr: '' } }),
        '--permission-mode',
        'dontAsk',
        '--tools',
        [...new Set(list.map(tool => tool.replace(/\(.*$/, '')))].join(','),
        ...(allowed.length ? ['--allowedTools', allowed.join(',')] : []),
        ...(spec.read ?? []).flatMap(dir => ['--add-dir', dir]),
        '--model',
        route.model,
        ...(spec.resume ? ['--resume', spec.resume.id, ...(spec.fork ? ['--fork-session'] : [])] : []),
        '--append-system-prompt',
        spec.system,
      ],
      input: spec.prompt,
      env: {
        ...(route.url && { ANTHROPIC_BASE_URL: route.url.replace(/\/v1\/?$/, '') }),
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        API_TIMEOUT_MS: String(modelTimeouts.headersMs),
        CLAUDE_STREAM_IDLE_TIMEOUT_MS: String(modelTimeouts.idleMs),
      },
    };
  },
  parse: () => {
    const calls = new Map<string, { name: string; input: unknown }>();
    const messages = new Set<string>();
    const counted = new Map<string, Tokens>();
    const count = (model: string, tokens: Tokens) => {
      counted.set(model, sumTokens([counted.get(model) ?? [0, 0, 0, 0], tokens]));
      return [makeUsage(model, tokens)];
    };
    return makeLineParser(ClaudeLine, line => {
      if (line.type === 'system' && line.subtype === 'init' && line.session_id)
        return [{ type: 'session', id: line.session_id, ...(line.model && { model: line.model }) }];
      const { id, model, content, usage: u } = line.message ?? {};
      const fresh = line.type === 'assistant' && u && id && model && !messages.has(id);
      if (fresh) messages.add(id);
      const spent = fresh
        ? count(model, [
            u.input_tokens ?? 0,
            u.output_tokens ?? 0,
            u.cache_read_input_tokens ?? 0,
            u.cache_creation_input_tokens ?? 0,
          ])
        : [];
      if ((line.type === 'assistant' || line.type === 'user') && Array.isArray(content))
        return content
          .flatMap((b): HarnessStreamPart[] => {
            if (b.type === 'text' && b.text) return [{ type: 'text', text: b.text }];
            if (b.type === 'thinking' && b.thinking) return [{ type: 'thinking', text: b.thinking }];
            if (b.type === 'tool_use' && b.id) calls.set(b.id, { name: b.name ?? '', input: b.input });
            if (b.type !== 'tool_result' || !b.tool_use_id) return [];
            const call = calls.get(b.tool_use_id);
            return [
              {
                type: 'tool',
                id: b.tool_use_id,
                name: call?.name ?? '',
                input: call?.input,
                ok: !b.is_error,
                output: getBlockText(b.content),
              },
            ];
          })
          .concat(spent);
      if (line.type !== 'result') return spent;
      const denied = (line.permission_denials ?? []).map((d): HarnessStreamPart => ({
        type: 'tool',
        id: d.tool_use_id ?? '',
        name: d.tool_name ?? '',
        input: d.tool_input,
        ok: false,
        denied: true,
      }));
      const totals = Object.entries(line.modelUsage ?? {}).map(
        ([model, { inputTokens = 0, outputTokens = 0, cacheReadInputTokens = 0, cacheCreationInputTokens = 0 }]) =>
          [model, [inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens]] as [string, Tokens]
      );
      const isKnown = [...counted.keys()].every(model => totals.some(([key]) => key === model));
      const billed = isKnown
        ? totals
        : totals.slice(0, 1).map(([model]): [string, Tokens] => [model, sumTokens(totals.map(([, t]) => t))]);
      const usage = billed.flatMap(([model, total]) => {
        const before = sumTokens(isKnown ? [counted.get(model) ?? [0, 0, 0, 0]] : [...counted.values()]);
        const rest = total.map((n, i) => Math.max(0, n - before[i]!)) as Tokens;
        return rest.some(n => n > 0) ? count(model, rest) : [];
      });
      const ended =
        line.subtype === 'success' && !line.is_error ? 'stop' : line.subtype === 'error_max_turns' ? 'cap' : 'error';
      return [
        ...denied,
        ...usage,
        { type: 'done', ended, ...(ended === 'error' && { error: line.result || line.subtype || 'claude failed' }) },
      ];
    });
  },
});
