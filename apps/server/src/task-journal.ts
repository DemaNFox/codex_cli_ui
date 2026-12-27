import { z } from 'zod';
import { HttpError } from './auth.js';
import type { SqliteRepository } from './database.js';
import type { AppServerClient } from './app-server.js';

const count = z.number().int().nonnegative().safe();
const goal = z.object({
  threadId: z.string(),
  objective: z.string().min(1).max(20000),
  status: z.enum(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']),
  tokenBudget: count.nullish(),
  tokensUsed: count,
  timeUsedSeconds: count,
  createdAt: count,
  updatedAt: count,
});
export const taskChange = z
  .object({
    action: z.enum([
      'create',
      'pause',
      'resume',
      'clear',
      'checkout',
      'return',
      'note',
      'reconcile',
    ]),
    revision: count,
    idempotencyKey: z.string().uuid(),
    objective: z.string().trim().min(1).max(12000).optional(),
    note: z.string().trim().min(1).max(4000).optional(),
    profile: z.enum(['read-only', 'workspace-write']).optional(),
    tokenBudget: count.min(1).optional(),
  })
  .strict();

export async function readGoal(client: AppServerClient, threadId: string) {
  const response = z
    .object({ goal: goal.nullish() })
    .parse(await client.request('thread/goal/get', { threadId }));
  if (response.goal && response.goal.threadId !== threadId)
    throw new HttpError(502, 'GOAL_THREAD_MISMATCH');
  return response.goal ?? null;
}

export async function changeGoal(
  client: AppServerClient,
  threadId: string,
  input: z.infer<typeof taskChange>,
  beforeChange: () => void,
) {
  const current = await readGoal(client, threadId);
  const params = { threadId, origin: 'user' };
  if (input.action === 'clear') {
    if (!current || current.status === 'active') throw new HttpError(409, 'PAUSE_GOAL_FIRST');
    beforeChange();
    z.object({ cleared: z.literal(true) }).parse(await client.request('thread/goal/clear', params));
    return;
  }
  if (
    input.action === 'create'
      ? current || !input.objective
      : !current ||
        current.status === 'complete' ||
        (input.action === 'pause') !== (current.status === 'active')
  )
    throw new HttpError(409, 'GOAL_STATE_CHANGED');
  beforeChange();
  const status = input.action === 'resume' ? 'active' : 'paused';
  const result = z.object({ goal }).parse(
    await client.request('thread/goal/set', {
      ...params,
      status,
      ...(input.action === 'create'
        ? { objective: input.objective, tokenBudget: input.tokenBudget ?? null }
        : {}),
    }),
  );
  if (
    result.goal.threadId !== threadId ||
    result.goal.status !== status ||
    (input.action === 'create' && result.goal.objective !== input.objective)
  )
    throw new HttpError(502, 'GOAL_CHANGE_UNCONFIRMED');
}

export class TaskJournal {
  constructor(private readonly repo: SqliteRepository) {
    repo.database.exec(`CREATE TABLE IF NOT EXISTS task_journal(
 id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 owner TEXT NOT NULL CHECK(owner IN ('pc','server')), profile TEXT NOT NULL,
 action TEXT NOT NULL, note TEXT NOT NULL, at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS task_journal_thread ON task_journal(thread_id,id);
 CREATE TABLE IF NOT EXISTS project_execution(
 project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
 thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
 owner TEXT NOT NULL CHECK(owner IN ('pc','server','checking')));
    CREATE TABLE IF NOT EXISTS task_progress (
      id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      source TEXT NOT NULL, receipt TEXT NOT NULL, note TEXT NOT NULL, at TEXT NOT NULL,
      UNIQUE(thread_id,source,receipt));
    CREATE INDEX IF NOT EXISTS task_progress_recent ON task_progress(thread_id,id DESC);
    CREATE TRIGGER IF NOT EXISTS task_progress_bound AFTER INSERT ON task_progress BEGIN
      DELETE FROM task_progress WHERE thread_id=NEW.thread_id AND id<=(
      SELECT id FROM task_progress WHERE thread_id=NEW.thread_id ORDER BY id DESC LIMIT 1 OFFSET 60);
    END;
    CREATE TRIGGER IF NOT EXISTS task_progress_events AFTER INSERT ON events
    WHEN NEW.kind IN ('user-message','turn','plan') OR
      (NEW.kind='agent-message' AND NEW.phase='completed' AND json_extract(NEW.payload_json,'$.messagePhase')='final_answer')
    BEGIN
      INSERT OR IGNORE INTO task_progress(thread_id,source,receipt,note,at)
      VALUES(NEW.thread_id,'server',CAST(NEW.id AS TEXT),
        NEW.kind||' · '||NEW.phase||' '||substr(coalesce(json_extract(NEW.payload_json,'$.text'),json_extract(NEW.payload_json,'$.explanation'),''),1,2000),NEW.created_at);
    END;
    CREATE TABLE IF NOT EXISTS automatic_updates(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL);
    INSERT OR IGNORE INTO automatic_updates VALUES(1,0);`);
  }
  lock(project: string) {
    return this.repo.database
      .prepare('SELECT thread_id as threadId, owner FROM project_execution WHERE project_id=?')
      .get(project) as { threadId: string; owner: string } | undefined;
  }
  hold(project: string, thread: string, owner: 'pc' | 'server' | 'checking') {
    const old = this.lock(project);
    if (old && old.threadId !== thread) throw new HttpError(409, 'PROJECT_IN_USE');
    this.repo.database
      .prepare('INSERT OR REPLACE INTO project_execution VALUES(?,?,?)')
      .run(project, thread, owner);
  }
  release(project: string, thread: string) {
    this.repo.database
      .prepare('DELETE FROM project_execution WHERE project_id=? AND thread_id=?')
      .run(project, thread);
  }
  snapshot(thread: string) {
    const entries = this.repo.database
      .prepare(
        'SELECT id,owner,profile,action,note,at FROM task_journal WHERE thread_id=? ORDER BY id DESC LIMIT 30',
      )
      .all(thread) as {
      id: number;
      owner: string;
      profile: 'read-only' | 'workspace-write';
      note: string;
      action: string;
      at: string;
    }[];
    return {
      entries,
      progress: this.repo.database
        .prepare(
          'SELECT id,source,note,at FROM task_progress WHERE thread_id=? ORDER BY id DESC LIMIT 60',
        )
        .all(thread),
      revision: entries[0]?.id ?? 0,
      owner: entries[0]?.owner ?? 'server',
      profile: entries[0]?.profile ?? 'read-only',
    };
  }
  append(project: string, thread: string, change: z.infer<typeof taskChange>) {
    const old = this.snapshot(thread);
    if (old.revision !== change.revision) throw new HttpError(409, 'TASK_REVISION_CHANGED');
    const owner =
      change.action === 'checkout' ? 'pc' : change.action === 'return' ? 'server' : old.owner;
    this.repo.database
      .prepare(
        'INSERT INTO task_journal(thread_id,project_id,owner,profile,action,note,at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        thread,
        project,
        owner,
        change.action === 'create' ? (change.profile ?? 'read-only') : old.profile,
        change.action,
        change.note ?? '',
        new Date().toISOString(),
      );
  }
}
