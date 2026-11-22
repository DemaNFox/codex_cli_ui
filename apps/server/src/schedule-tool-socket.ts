import { chmod, lstat, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Server } from 'node:net';

export interface ScheduleToolRequest {
  threadId: string;
  action: 'create' | 'get' | 'update' | 'pause' | 'resume' | 'stop';
  instruction?: string;
  intervalSeconds?: number;
}

export class ScheduleToolSocket {
  private server: Server | null = null;
  constructor(
    private readonly socketPath: string,
    private readonly handle: (input: ScheduleToolRequest) => unknown,
  ) {}

  async start(): Promise<void> {
    try {
      const existing = await lstat(this.socketPath);
      if (!existing.isSocket()) throw new Error('SCHEDULE_TOOL_PATH_UNSAFE');
      const active = await new Promise<boolean>((resolve) => {
        const probe = createConnection(this.socketPath);
        probe.once('connect', () => {
          probe.destroy();
          resolve(true);
        });
        probe.once('error', () => resolve(false));
        probe.setTimeout(1_000, () => {
          probe.destroy();
          resolve(true);
        });
      });
      if (active) throw new Error('SCHEDULE_TOOL_ALREADY_RUNNING');
      await unlink(this.socketPath);
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'))
        throw error;
    }
    this.server = createServer((connection) => {
      let buffer = '';
      connection.setTimeout(10_000, () => connection.destroy());
      connection.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        if (Buffer.byteLength(buffer) > 65_536) {
          connection.destroy();
          return;
        }
        const end = buffer.indexOf('\n');
        if (end === -1) return;
        connection.removeAllListeners('data');
        try {
          const input = JSON.parse(buffer.slice(0, end)) as ScheduleToolRequest;
          connection.end(JSON.stringify({ result: this.handle(input) }) + '\n');
        } catch (error) {
          const code = error instanceof Error ? error.message : 'SCHEDULE_TOOL_FAILED';
          connection.end(JSON.stringify({ error: code }) + '\n');
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.socketPath, resolve);
    });
    await chmod(this.socketPath, 0o660);
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await unlink(this.socketPath).catch(() => undefined);
  }
}
