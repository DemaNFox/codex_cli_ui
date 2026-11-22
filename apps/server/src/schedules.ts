import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { StartTurnRequest } from '@codex-web/contracts';
import { MAX_QUEUED_TURNS } from './database.js';

export type ScheduleState = 'active' | 'paused' | 'stopped';
export type ScheduleRunState = 'queued' | 'running' | 'needsReview' | 'completed' | 'failed';

export interface ChatSchedule {
  id: string;
  owner: string;
  threadId: string;
  instruction: string;
  intervalSeconds: number;
  state: ScheduleState;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastResult: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatScheduleRun {
  id: string;
  scheduleId: string;
  threadId: string;
  dueAt: string;
  queuedTurnId: number;
  turnId: string | null;
  state: ScheduleRunState;
  result: string | null;
  createdAt: string;
  finishedAt: string | null;
}

interface ScheduleRow {
  id: string;
  owner: string;
  thread_id: string;
  instruction: string;
  interval_seconds: number;
  state: ScheduleState;
  next_run_at: string | null;
  last_run_at: string | null;
  last_result: string | null;
  created_at: string;
  updated_at: string;
}

interface RunRow {
  id: string;
  schedule_id: string;
  thread_id: string;
  due_at: string;
  queued_turn_id: number;
  turn_id: string | null;
  state: ScheduleRunState;
  result: string | null;
  created_at: string;
  finished_at: string | null;
}

const scheduleFromRow = (row: ScheduleRow): ChatSchedule => ({
  id: row.id,
  owner: row.owner,
  threadId: row.thread_id,
  instruction: row.instruction,
  intervalSeconds: row.interval_seconds,
  state: row.state,
  nextRunAt: row.next_run_at,
  lastRunAt: row.last_run_at,
  lastResult: row.last_result,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const runFromRow = (row: RunRow): ChatScheduleRun => ({
  id: row.id,
  scheduleId: row.schedule_id,
  threadId: row.thread_id,
  dueAt: row.due_at,
  queuedTurnId: row.queued_turn_id,
  turnId: row.turn_id,
  state: row.state,
  result: row.result,
  createdAt: row.created_at,
  finishedAt: row.finished_at,
});

export class ChatScheduleStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_schedules (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE RESTRICT,
        instruction TEXT NOT NULL,
        interval_seconds INTEGER NOT NULL CHECK(interval_seconds BETWEEN 60 AND 86400),
        state TEXT NOT NULL CHECK(state IN ('active','paused','stopped')),
        next_run_at TEXT,
        last_run_at TEXT,
        last_result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS chat_schedules_live_thread_idx
        ON chat_schedules(thread_id) WHERE state != 'stopped';
      CREATE INDEX IF NOT EXISTS chat_schedules_due_idx ON chat_schedules(state,next_run_at);
      CREATE TABLE IF NOT EXISTS chat_schedule_settings (
        schedule_id TEXT PRIMARY KEY REFERENCES chat_schedules(id) ON DELETE RESTRICT,
        request_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES chat_schedules(id) ON DELETE RESTRICT,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE RESTRICT,
        due_at TEXT NOT NULL,
        queued_turn_id INTEGER NOT NULL UNIQUE,
        idempotency_key TEXT NOT NULL UNIQUE,
        turn_id TEXT,
        state TEXT NOT NULL CHECK(state IN ('queued','running','needsReview','completed','failed')),
        result TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT,
        UNIQUE(schedule_id,due_at)
      );
      CREATE INDEX IF NOT EXISTS chat_schedule_runs_thread_idx
        ON chat_schedule_runs(thread_id,created_at DESC);
      CREATE INDEX IF NOT EXISTS chat_schedule_runs_turn_idx
        ON chat_schedule_runs(thread_id,turn_id);
    `);
  }

  getForThread(threadId: string): ChatSchedule | null {
    const row = this.db
      .prepare(
        "SELECT * FROM chat_schedules WHERE thread_id=? AND state!='stopped' ORDER BY created_at DESC LIMIT 1",
      )
      .get(threadId) as ScheduleRow | undefined;
    return row ? scheduleFromRow(row) : null;
  }

  getLatestForThread(threadId: string): ChatSchedule | null {
    const row = this.db
      .prepare('SELECT * FROM chat_schedules WHERE thread_id=? ORDER BY created_at DESC LIMIT 1')
      .get(threadId) as ScheduleRow | undefined;
    return row ? scheduleFromRow(row) : null;
  }

  get(id: string): ChatSchedule | null {
    const row = this.db.prepare('SELECT * FROM chat_schedules WHERE id=?').get(id) as
      ScheduleRow | undefined;
    return row ? scheduleFromRow(row) : null;
  }

  listDue(now: string): ChatSchedule[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM chat_schedules WHERE state='active' AND next_run_at<=? ORDER BY next_run_at,id LIMIT 25",
        )
        .all(now) as unknown as ScheduleRow[]
    ).map(scheduleFromRow);
  }

  listOpenRuns(): ChatScheduleRun[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM chat_schedule_runs WHERE state IN ('queued','running','needsReview') ORDER BY created_at LIMIT 100",
        )
        .all() as unknown as RunRow[]
    ).map(runFromRow);
  }

  listRuns(scheduleId: string, limit = 20): ChatScheduleRun[] {
    return (
      this.db
        .prepare(
          'SELECT * FROM chat_schedule_runs WHERE schedule_id=? ORDER BY created_at DESC LIMIT ?',
        )
        .all(scheduleId, limit) as unknown as RunRow[]
    ).map(runFromRow);
  }

  runForQueuedTurn(queuedTurnId: number): ChatScheduleRun | null {
    const row = this.db
      .prepare('SELECT * FROM chat_schedule_runs WHERE queued_turn_id=?')
      .get(queuedTurnId) as RunRow | undefined;
    return row ? runFromRow(row) : null;
  }

  create(
    input: {
      owner: string;
      threadId: string;
      instruction: string;
      intervalSeconds: number;
      request: Omit<StartTurnRequest, 'text' | 'idempotencyKey' | 'attachmentIds'>;
    },
    now = new Date(),
  ): ChatSchedule {
    const existing = this.getForThread(input.threadId);
    if (existing) throw new Error('SCHEDULE_EXISTS');
    const stamp = now.toISOString();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO chat_schedules(id,owner,thread_id,instruction,interval_seconds,state,next_run_at,last_run_at,last_result,created_at,updated_at)
      VALUES(?,?,?,?,?,'active',?,NULL,NULL,?,?)`,
      )
      .run(
        id,
        input.owner,
        input.threadId,
        input.instruction,
        input.intervalSeconds,
        new Date(now.getTime() + input.intervalSeconds * 1000).toISOString(),
        stamp,
        stamp,
      );
    this.db
      .prepare('INSERT INTO chat_schedule_settings(schedule_id,request_json) VALUES(?,?)')
      .run(id, JSON.stringify(input.request));
    return this.get(id)!;
  }

  update(
    id: string,
    input: { instruction?: string; intervalSeconds?: number; state?: ScheduleState },
    now = new Date(),
  ): ChatSchedule | null {
    const current = this.get(id);
    if (!current || current.state === 'stopped') return null;
    const state = input.state ?? current.state;
    const interval = input.intervalSeconds ?? current.intervalSeconds;
    const stamp = now.toISOString();
    const next =
      state === 'active'
        ? current.state === 'active' && input.intervalSeconds === undefined
          ? current.nextRunAt
          : new Date(now.getTime() + interval * 1000).toISOString()
        : null;
    this.db
      .prepare(
        'UPDATE chat_schedules SET instruction=?,interval_seconds=?,state=?,next_run_at=?,updated_at=? WHERE id=?',
      )
      .run(input.instruction ?? current.instruction, interval, state, next, stamp, id);
    return this.get(id);
  }

  pauseUnavailable(id: string, reason: string): void {
    this.db
      .prepare(
        "UPDATE chat_schedules SET state='paused',next_run_at=NULL,last_result=?,updated_at=? WHERE id=? AND state='active'",
      )
      .run(reason, new Date().toISOString(), id);
  }

  enqueueDue(scheduleId: string, now = new Date()): ChatScheduleRun | null {
    const stamp = now.toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const schedule = this.get(scheduleId);
      if (
        !schedule ||
        schedule.state !== 'active' ||
        !schedule.nextRunAt ||
        schedule.nextRunAt > stamp
      ) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const open = this.db
        .prepare(
          "SELECT 1 FROM chat_schedule_runs WHERE schedule_id=? AND state IN ('queued','running','needsReview') LIMIT 1",
        )
        .get(scheduleId);
      if (open) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const settings = this.db
        .prepare('SELECT request_json FROM chat_schedule_settings WHERE schedule_id=?')
        .get(scheduleId) as { request_json: string };
      const settingsValue = JSON.parse(settings.request_json) as Record<string, unknown>;
      const request: StartTurnRequest = {
        ...settingsValue,
        text: schedule.instruction,
        attachmentIds: [],
        idempotencyKey: randomUUID(),
      };
      const requestJson = JSON.stringify(request);
      const hash = createHash('sha256').update(requestJson).digest('hex');
      const count = this.db
        .prepare("SELECT COUNT(*) AS n FROM queued_turns WHERE status IN ('queued','dispatching')")
        .get() as { n: number };
      if (count.n >= MAX_QUEUED_TURNS) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const claimToken = randomUUID();
      const inserted = this.db
        .prepare(
          `INSERT INTO queued_turns(thread_id,idempotency_key,request_hash,request_json,claim_token,status,error_code,created_at,updated_at)
        VALUES(?,?,?,?,?,'queued',NULL,?,?)`,
        )
        .run(
          schedule.threadId,
          request.idempotencyKey,
          hash,
          requestJson,
          claimToken,
          stamp,
          stamp,
        );
      const queuedTurnId = Number(inserted.lastInsertRowid);
      this.db
        .prepare(
          `INSERT INTO idempotency(operation,key,request_hash,state,response_json,created_at,updated_at)
        VALUES(?,?,?,'completed',?,?,?)`,
        )
        .run(
          `turn:${schedule.threadId}`,
          request.idempotencyKey,
          hash,
          JSON.stringify({
            data: {
              status: 'queued',
              queuedTurn: {
                id: queuedTurnId,
                threadId: schedule.threadId,
                status: 'queued',
                position: 1,
                textPreview: request.text.slice(0, 240),
                attachmentCount: 0,
                createdAt: stamp,
              },
            },
          }),
          stamp,
          stamp,
        );
      const runId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO chat_schedule_runs(id,schedule_id,thread_id,due_at,queued_turn_id,idempotency_key,turn_id,state,result,created_at,finished_at)
        VALUES(?,?,?,?,?,?,NULL,'queued',NULL,?,NULL)`,
        )
        .run(
          runId,
          schedule.id,
          schedule.threadId,
          schedule.nextRunAt,
          queuedTurnId,
          request.idempotencyKey,
          stamp,
        );
      this.db
        .prepare('UPDATE chat_schedules SET next_run_at=NULL,updated_at=? WHERE id=?')
        .run(stamp, schedule.id);
      this.db.exec('COMMIT');
      return this.runForQueuedTurn(queuedTurnId);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  started(queuedTurnId: number, turnId: string): void {
    this.db
      .prepare(
        "UPDATE chat_schedule_runs SET state='running',turn_id=? WHERE queued_turn_id=? AND state IN ('queued','needsReview')",
      )
      .run(turnId, queuedTurnId);
  }

  isThreadBlocked(threadId: string): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM queued_turns WHERE thread_id=? AND status IN ('queued','dispatching','unknown') LIMIT 1",
        )
        .get(threadId) !== undefined ||
      this.db
        .prepare(
          "SELECT 1 FROM approvals WHERE thread_id=? AND status IN ('pending','resolving') LIMIT 1",
        )
        .get(threadId) !== undefined
    );
  }

  terminal(threadId: string, turnId: string, result: string): void {
    this.db
      .prepare(
        "UPDATE chat_schedule_runs SET result=? WHERE thread_id=? AND turn_id=? AND state='running'",
      )
      .run(result, threadId, turnId);
  }

  needsReview(queuedTurnId: number): void {
    this.db
      .prepare(
        "UPDATE chat_schedule_runs SET state='needsReview',result='Запуск требует проверки' WHERE queued_turn_id=? AND state='queued'",
      )
      .run(queuedTurnId);
  }

  deferred(queuedTurnId: number): void {
    this.db
      .prepare(
        "UPDATE chat_schedule_runs SET result='Запуск отложен; сервер повторит попытку' WHERE queued_turn_id=? AND state='queued'",
      )
      .run(queuedTurnId);
  }

  recoverStarted(runId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT i.response_json FROM chat_schedule_runs r JOIN idempotency i
      ON i.operation='turn:'||r.thread_id AND i.key=r.idempotency_key WHERE r.id=? AND i.state='completed'`,
      )
      .get(runId) as { response_json: string | null } | undefined;
    if (!row?.response_json) return null;
    try {
      const response = JSON.parse(row.response_json) as { data?: { turnId?: unknown } };
      return typeof response.data?.turnId === 'string' ? response.data.turnId : null;
    } catch {
      return null;
    }
  }

  recoverTerminal(threadId: string, turnId: string): string | null {
    const row = this.db
      .prepare(
        "SELECT phase FROM events WHERE thread_id=? AND turn_id=? AND kind='turn' AND phase IN ('completed','failed') ORDER BY id DESC LIMIT 1",
      )
      .get(threadId, turnId) as { phase: string } | undefined;
    return row ? (row.phase === 'completed' ? 'Завершено' : 'Ошибка выполнения') : null;
  }

  finish(runId: string, result: string, now = new Date()): void {
    const run = this.db.prepare('SELECT * FROM chat_schedule_runs WHERE id=?').get(runId) as
      RunRow | undefined;
    if (!run || run.state === 'completed' || run.state === 'failed') return;
    const stamp = now.toISOString();
    const finalState = result === 'Завершено' ? 'completed' : 'failed';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('UPDATE chat_schedule_runs SET state=?,result=?,finished_at=? WHERE id=?')
        .run(finalState, result, stamp, runId);
      const schedule = this.get(run.schedule_id);
      if (schedule)
        this.db
          .prepare(
            'UPDATE chat_schedules SET last_run_at=?,last_result=?,next_run_at=?,updated_at=? WHERE id=?',
          )
          .run(
            stamp,
            result,
            schedule.state === 'active'
              ? new Date(now.getTime() + schedule.intervalSeconds * 1000).toISOString()
              : null,
            stamp,
            schedule.id,
          );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
