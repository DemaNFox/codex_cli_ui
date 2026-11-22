import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteRepository } from './database.js';
import { ChatScheduleStore } from './schedules.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'codex-schedule-test-'));
  dirs.push(dir);
  const filename = path.join(dir, 'data.sqlite3');
  const repository = new SqliteRepository(filename, 100);
  const projectId = '11111111-1111-4111-8111-111111111111';
  const threadId = 'thread-test';
  repository.database
    .prepare(
      `INSERT INTO projects(id,name,path,archived,default_model,default_reasoning_effort,default_permission_preset,created_at,updated_at)
    VALUES(?,?,?,0,NULL,NULL,'workspace-write',?,?)`,
    )
    .run(projectId, 'test', dir, new Date().toISOString(), new Date().toISOString());
  repository.database
    .prepare(
      `INSERT INTO threads(id,project_id,name,preview,model,status,active_turn_id,archived,instruction_sources_json,created_at,updated_at)
    VALUES(?,?,NULL,'',NULL,'idle',NULL,0,'[]',?,?)`,
    )
    .run(threadId, projectId, new Date().toISOString(), new Date().toISOString());
  return { filename, repository, store: new ChatScheduleStore(repository.database), threadId };
}

describe('persistent chat schedules', () => {
  it('queues one occurrence, restores it after restart, then schedules the next run after completion', () => {
    const { filename, repository, store, threadId } = fixture();
    const start = new Date('2026-11-22T12:00:00.000Z');
    const schedule = store.create(
      {
        owner: 'local-admin',
        threadId,
        instruction: 'check',
        intervalSeconds: 60,
        request: { permissionPreset: 'workspace-write' },
      },
      start,
    );
    expect(store.listDue('2026-11-22T12:00:59.000Z')).toHaveLength(0);
    expect(store.listDue('2026-11-22T12:01:00.000Z')).toHaveLength(1);
    const first = store.enqueueDue(schedule.id, new Date('2026-11-22T12:01:00.000Z'))!;
    expect(first.state).toBe('queued');
    expect(store.enqueueDue(schedule.id, new Date('2026-11-22T12:02:00.000Z'))).toBeNull();
    expect(repository.getQueuedTurn(first.queuedTurnId)?.request.text).toBe('check');
    repository.close();

    const reopened = new SqliteRepository(filename, 100);
    const restored = new ChatScheduleStore(reopened.database);
    expect(restored.listOpenRuns()).toHaveLength(1);
    expect(restored.listDue('2026-11-22T12:20:00.000Z')).toHaveLength(0);
    restored.started(first.queuedTurnId, 'turn-one');
    restored.terminal(threadId, 'turn-one', 'Завершено');
    restored.finish(first.id, 'Завершено', new Date('2026-11-22T12:03:00.000Z'));
    expect(restored.listDue('2026-11-22T12:03:59.000Z')).toHaveLength(0);
    expect(restored.listDue('2026-11-22T12:04:00.000Z')).toHaveLength(1);
    const second = restored.enqueueDue(schedule.id, new Date('2026-11-22T12:04:00.000Z'))!;
    expect(second.id).not.toBe(first.id);
    expect(second.threadId).toBe(first.threadId);
    restored.update(schedule.id, { state: 'stopped' }, new Date('2026-11-22T12:04:01.000Z'));
    expect(restored.listDue('2026-11-23T12:00:00.000Z')).toHaveLength(0);
    reopened.close();
  });

  it('pauses and resumes without losing history', () => {
    const { repository, store, threadId } = fixture();
    const schedule = store.create(
      { owner: 'local-admin', threadId, instruction: 'once', intervalSeconds: 300, request: {} },
      new Date('2026-11-22T12:00:00.000Z'),
    );
    store.update(schedule.id, { state: 'paused' }, new Date('2026-11-22T12:01:00.000Z'));
    expect(store.listDue('2026-11-22T13:00:00.000Z')).toHaveLength(0);
    const resumed = store.update(
      schedule.id,
      { state: 'active' },
      new Date('2026-11-22T12:02:00.000Z'),
    )!;
    expect(resumed.nextRunAt).toBe('2026-11-22T12:07:00.000Z');
    expect(store.listRuns(schedule.id)).toHaveLength(0);
    repository.close();
  });

  it('keeps one run fenced through an uncertain start and recovers its native turn', () => {
    const { filename, repository, store, threadId } = fixture();
    const schedule = store.create(
      { owner: 'local-admin', threadId, instruction: 'review', intervalSeconds: 60, request: {} },
      new Date('2026-11-22T12:00:00.000Z'),
    );
    const run = store.enqueueDue(schedule.id, new Date('2026-11-22T12:01:00.000Z'))!;
    expect(repository.claimQueuedTurn(run.queuedTurnId)).toBeDefined();
    expect(repository.markQueuedTurnUnknown(run.queuedTurnId, 'IDEMPOTENCY_OUTCOME_UNKNOWN')).toBe(
      true,
    );
    store.needsReview(run.queuedTurnId);
    repository.close();
    const reopened = new SqliteRepository(filename, 100);
    const restored = new ChatScheduleStore(reopened.database);
    expect(restored.listDue('2026-11-23T00:00:00.000Z')).toHaveLength(0);
    expect(restored.listOpenRuns()).toMatchObject([{ id: run.id, state: 'needsReview' }]);
    expect(reopened.completeQueuedTurn(run.queuedTurnId, 'native-turn')).toBe(true);
    expect(restored.recoverStarted(run.id)).toBe('native-turn');
    restored.started(run.queuedTurnId, 'native-turn');
    expect(restored.listRuns(schedule.id)).toMatchObject([{ id: run.id, turnId: 'native-turn' }]);
    reopened.close();
  });

  it('keeps scheduled input distinct when native history is reconciled', () => {
    const { repository, threadId } = fixture();
    repository.appendEvent({
      threadId,
      turnId: 'scheduled-turn',
      kind: 'user-message',
      phase: 'completed',
      payload: { text: 'check', attachments: [], source: 'schedule', scheduleId: 'schedule-1' },
    });
    const appended = repository.reconcileThreadHistoryEvents(threadId, [
      {
        threadId,
        turnId: 'scheduled-turn',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: 'check', attachments: [] },
      },
    ]);
    expect(appended).toHaveLength(0);
    expect(
      repository.listEvents(threadId, 0).filter((event) => event.kind === 'user-message'),
    ).toHaveLength(1);
    repository.close();
  });
});
