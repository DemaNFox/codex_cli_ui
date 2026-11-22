import { createConnection } from 'node:net';
import readline from 'node:readline';

const socketPath = process.argv[2] ?? '';
if (!socketPath) process.exit(2);

function respond(id: string | number, result: unknown): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function callServer(input: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const connection = createConnection(socketPath);
    let response = '';
    connection.setTimeout(10_000, () => {
      connection.destroy();
      reject(new Error('SCHEDULE_SERVER_TIMEOUT'));
    });
    connection.once('connect', () => connection.write(JSON.stringify(input) + '\n'));
    connection.on('data', (chunk: Buffer) => {
      response += chunk.toString('utf8');
      if (Buffer.byteLength(response) > 65_536) {
        connection.destroy();
        reject(new Error('SCHEDULE_SERVER_RESPONSE_TOO_LARGE'));
        return;
      }
      const end = response.indexOf('\n');
      if (end === -1) return;
      connection.destroy();
      try {
        const result = JSON.parse(response.slice(0, end)) as { result?: unknown; error?: string };
        if (result.error) reject(new Error(result.error));
        else resolve(result.result);
      } catch (error) {
        reject(error instanceof Error ? error : new Error('SCHEDULE_SERVER_RESPONSE_INVALID'));
      }
    });
    connection.once('error', reject);
  });
}

const tool = {
  name: 'chat_schedule',
  description:
    'Manage only the periodic task for this Codex Web UI chat. Call only after the user explicitly asks to create, inspect, change, pause, resume, or stop its schedule. Stopping the schedule does not interrupt the current turn.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['create', 'get', 'update', 'pause', 'resume', 'stop'] },
      instruction: { type: 'string', description: 'Instruction repeated in each scheduled turn.' },
      intervalMinutes: { type: 'integer', minimum: 1, maximum: 1440 },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  let message: { id?: string | number; method?: string; params?: Record<string, unknown> };
  try {
    message = JSON.parse(line) as typeof message;
  } catch {
    continue;
  }
  if (message.id === undefined) continue;
  if (message.method === 'initialize') {
    respond(message.id, {
      protocolVersion:
        typeof message.params?.protocolVersion === 'string'
          ? message.params.protocolVersion
          : '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'codex-web-ui-schedules', version: '1.0.0' },
    });
  } else if (message.method === 'tools/list') {
    respond(message.id, { tools: [tool] });
  } else if (message.method === 'tools/call') {
    const params = message.params ?? {};
    const args =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
    const meta =
      params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta)
        ? (params._meta as Record<string, unknown>)
        : {};
    const threadId = typeof meta.threadId === 'string' ? meta.threadId : null;
    if (params.name !== tool.name || !threadId) {
      respond(message.id, {
        content: [{ type: 'text', text: 'This tool requires a bound chat context.' }],
        isError: true,
      });
      continue;
    }
    try {
      const result = await callServer({
        threadId,
        action: args.action,
        instruction: args.instruction,
        intervalSeconds:
          typeof args.intervalMinutes === 'number' ? args.intervalMinutes * 60 : undefined,
      });
      respond(message.id, { content: [{ type: 'text', text: JSON.stringify(result) }] });
    } catch (error) {
      respond(message.id, {
        content: [
          { type: 'text', text: error instanceof Error ? error.message : 'Schedule tool failed' },
        ],
        isError: true,
      });
    }
  } else {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: 'Method not found' },
      }) + '\n',
    );
  }
}
