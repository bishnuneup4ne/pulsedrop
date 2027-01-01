import readline from 'node:readline';
import {
  controlRequest, DEFAULT_CLAIM_TTL_MS,
} from '../../server/src/index.ts';

// Minimal MCP (Model Context Protocol) server over stdio: newline-
// delimited JSON-RPC 2.0, initialize / ping / tools/list / tools/call.
// It is a thin front-end over the running host/join daemon's control
// socket, so an agent (Claude Code, Codex, ...) can see who else is in
// the room, what they are touching, recent changes, and claim/release
// files before editing them. No daemon -> tools return an error result
// telling the agent to start `bylane host` / `bylane join`.

export interface McpOptions {
  dir: string;
  agent?: string;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: 'bylane_status',
    description:
      'Room status: host, dev-server URL if shared, peers/agents online, '
      + 'active file claims, recent activity. Call before starting work.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'bylane_peers',
    description:
      'List peers/agents in the room: online state, last sync, and which '
      + 'files each is currently touching or has claimed.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'bylane_claims',
    description: 'List active soft file claims (who holds which file, until when).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'bylane_recent_changes',
    description:
      'Recent activity feed: pushes, pulls, host edits, deletes, '
      + 'conflicts, claims. Use to see what the other agent just did.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max events (default 50)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'bylane_claim',
    description:
      'Soft-claim a file before editing it so the other agent knows to '
      + 'stay away. Fails with heldBy if another agent holds it; claims '
      + 'expire after the TTL. Sync still works without a claim, but '
      + 'simultaneous edits create conflict copies.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project-relative file path' },
        ttlSeconds: { type: 'number', description: 'Claim TTL seconds (default 600)' },
        force: { type: 'boolean', description: 'Take over an existing claim' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'bylane_release',
    description: 'Release your soft claim on a file when done editing it.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project-relative file path' },
        force: { type: 'boolean', description: 'Release even if held by another agent' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
] as const;

function toolResult(value: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    }],
    ...(value && typeof value === 'object' && !Array.isArray(value)
      ? { structuredContent: value } : {}),
    isError,
  };
}

/** Handle one JSON-RPC message; returns the response or null (notification). */
export async function handleMcpMessage(
  opts: McpOptions, msg: JsonRpcRequest,
): Promise<Record<string, unknown> | null> {
  const isNotification = msg.id === undefined || msg.id === null;
  const reply = (result: unknown) => (isNotification
    ? null
    : { jsonrpc: '2.0', id: msg.id, result });
  const fail = (code: number, message: string) => (isNotification
    ? null
    : { jsonrpc: '2.0', id: msg.id, error: { code, message } });

  switch (msg.method) {
    case 'initialize': {
      const requested = msg.params?.protocolVersion;
      return reply({
        protocolVersion: typeof requested === 'string' ? requested : '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'bylane', version: '0.1.0' },
        instructions:
          'ByLane project sync: another agent may be editing the same '
          + 'working tree on another PC. Call bylane_status first, '
          + 'bylane_claim a file before editing it, bylane_release when '
          + 'done, and check bylane_recent_changes to see the other '
          + 'agent\'s edits. Files sync automatically; simultaneous '
          + 'edits produce .conflict-* copies instead of overwriting.',
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = String(msg.params?.name ?? '');
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        switch (name) {
          case 'bylane_status':
            return reply(toolResult(await controlRequest(opts.dir, 'status')));
          case 'bylane_peers':
            return reply(toolResult(await controlRequest(opts.dir, 'peers')));
          case 'bylane_claims':
            return reply(toolResult(await controlRequest(opts.dir, 'claims')));
          case 'bylane_recent_changes':
            return reply(toolResult(await controlRequest(opts.dir, 'log', {
              limit: Number(args.limit ?? 50),
            })));
          case 'bylane_claim': {
            if (typeof args.path !== 'string' || !args.path) {
              return fail(-32602, 'bylane_claim requires a path');
            }
            const ttlMs = args.ttlSeconds !== undefined
              ? Number(args.ttlSeconds) * 1000 : DEFAULT_CLAIM_TTL_MS;
            const result = await controlRequest(opts.dir, 'claim', {
              path: args.path, ttlMs,
              force: args.force === true, agent: opts.agent,
            }) as { ok: boolean };
            return reply(toolResult(result, !result.ok));
          }
          case 'bylane_release': {
            if (typeof args.path !== 'string' || !args.path) {
              return fail(-32602, 'bylane_release requires a path');
            }
            const result = await controlRequest(opts.dir, 'release', {
              path: args.path, force: args.force === true, agent: opts.agent,
            }) as { ok: boolean };
            return reply(toolResult(result, !result.ok));
          }
          default:
            return fail(-32602, `unknown tool: ${name}`);
        }
      } catch (err) {
        // Tool execution failures are results with isError, not
        // JSON-RPC errors, so the agent can read and react.
        return reply(toolResult(
          err instanceof Error ? err.message : String(err), true));
      }
    }
    default:
      return fail(-32601, `method not found: ${String(msg.method)}`);
  }
}

/** Serve MCP on stdio until stdin closes. */
export async function runMcpServer(
  opts: McpOptions,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const rl = readline.createInterface({ input, terminal: false });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(line) as JsonRpcRequest;
    } catch {
      output.write(`${JSON.stringify({
        jsonrpc: '2.0', id: null,
        error: { code: -32700, message: 'parse error' },
      })}\n`);
      continue;
    }
    const response = await handleMcpMessage(opts, msg);
    if (response) output.write(`${JSON.stringify(response)}\n`);
  }
}
