import { AuthService } from './auth.js';
import { randomUUID } from 'node:crypto';
import {
  capabilitySchema,
  type Attachment,
  type CodexUpdateSnapshot,
  type SafeEvent,
  type Thread,
  type TurnNavigationEntry,
} from '@codex-web/contracts';
import { hash } from 'argon2';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  INITIALIZED_NOTIFICATION,
  INITIALIZE_PARAMS,
  AppServerRequestError,
  CodexAppServerSocketClient,
  CodexAppServerSupervisor,
  buildCodexEnvironment,
  type AppServerClient,
  type AppServerInbound,
  type AppServerLifecycleEvent,
  type RpcId,
} from './app-server.js';
import { AttachmentStore } from './attachment-store.js';
import type { AudioTranscriptionClient, TranscriptionUpload } from './audio-transcription.js';
import type { CodexUpdateBroker } from './codex-update-broker.js';
import type { CodexVersionChecker } from './codex-version-checker.js';
import { loadConfig, type ServerConfig } from './config.js';
import { MAX_QUEUED_TURNS, SqliteRepository } from './database.js';
import { normalizeNotification, sanitizeEventPayload } from './event-normalizer.js';
import { normalizeThreadHistory } from './history-normalizer.js';
import { ProjectPathPolicy } from './path-policy.js';
import type { BrokerResourceSnapshot, ResourceBroker } from './resource-broker.js';
import type { PushNotificationPayload, PushSender } from './push-notifications.js';
import type { PushSubscriptionInput } from '@codex-web/contracts';
import { buildServer, projectFileReadStream } from './server.js';
import { createSseDelivery, SSE_LIVE_QUEUE_LIMIT } from './sse.js';
import type { ThreadTitleGenerator } from './thread-title-generator.js';

/* eslint-disable @typescript-eslint/require-await -- fake protocol methods intentionally implement async production interfaces. */

class FakeAppServer implements AppServerClient {
  ready = false;
  generation = 0;
  readonly requests: { method: string; params: unknown }[] = [];
  readonly responses: { id: RpcId; result: unknown }[] = [];
  readonly responseErrors: { id: RpcId; code: number; message: string }[] = [];
  private readonly listeners = new Set<(message: AppServerInbound) => void>();
  private readonly lifecycleListeners = new Set<(event: AppServerLifecycleEvent) => void>();
  private threadCounter = 0;
  private goals = new Map<string, Record<string, unknown>>();
  private turnCounter = 0;
  private readonly threads = new Map<string, Record<string, unknown>>();
  private listPageSize = Number.POSITIVE_INFINITY;
  private turnStartGate: Promise<void> | null = null;
  private signalTurnStart: (() => void) | null = null;
  private threadReadGate: Promise<void> | null = null;
  private signalThreadRead: (() => void) | null = null;
  private accountLoginStartGate: Promise<void> | null = null;
  private signalAccountLoginStart: (() => void) | null = null;
  private threadStartGate: Promise<void> | null = null;
  private signalThreadStart: (() => void) | null = null;
  private threadListGate: Promise<void> | null = null;
  private signalThreadList: (() => void) | null = null;
  private resetCreditGate: Promise<void> | null = null;
  private signalResetCredit: (() => void) | null = null;
  private failArchiveAfterMutation = false;
  private failArchiveReconciliationList = false;
  private readonly archivedThreadIds = new Set<string>();
  private readonly unloadedThreadIds = new Set<string>();
  failNextRequestWith: Error | null = null;
  failNextRequestMethod: string | null = null;
  failTurnStartWith: Error | null = null;
  failSteerWith: Error | null = null;
  failNextResponseWith: Error | null = null;
  failAccountStatusReads = false;
  failThreadUsageReads = false;
  historyItemsView: 'full' | 'summary' = 'full';
  failAccountLoginCancels = false;
  accountLoginCancelStatus: 'canceled' | 'notFound' = 'canceled';
  beforeThreadReadReturn: (() => Promise<void>) | null = null;
  account: Record<string, unknown> | null = {
    type: 'chatgpt',
    email: 'owner@example.test',
    planType: 'plus',
    accessToken: 'must-not-leak',
  };
  accountLoginResponse: Record<string, unknown> = {
    type: 'chatgptDeviceCode',
    loginId: 'login-1',
    userCode: 'ABCD-EFGH',
    verificationUrl: 'https://auth.openai.com/codex/device',
  };
  threadUsageResponse: unknown = null;
  rateLimitsResponse: unknown = {
    accountId: 'private-account-id',
    ordinaryUsageAllowed: true,
    rateLimitResetCredits: { availableCount: 0, credits: [] },
    rateLimits: { limitId: 'legacy', primary: { usedPercent: 99 } },
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        limitName: 'Codex',
        planType: 'plus',
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 },
        secondary: null,
        credits: { balance: 'secret', hasCredits: true, unlimited: false },
      },
    },
  };
  resetCreditOutcome: 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed' = 'reset';
  afterResetRateLimitsResponse: unknown = null;

  blockTurnStarts(): { entered: Promise<void>; release: () => void } {
    let releaseGate!: () => void;
    let signalEntered!: () => void;
    this.turnStartGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    this.signalTurnStart = signalEntered;
    return { entered, release: releaseGate };
  }

  blockResetCreditConsume(): { entered: Promise<void>; release: () => void } {
    let releaseGate!: () => void;
    let signalEntered!: () => void;
    this.resetCreditGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    this.signalResetCredit = signalEntered;
    return { entered, release: releaseGate };
  }

  blockThreadReads(): { entered: Promise<void>; release: () => void } {
    let releaseGate!: () => void;
    let signalEntered!: () => void;
    this.threadReadGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    this.signalThreadRead = signalEntered;
    return { entered, release: releaseGate };
  }

  blockAccountLoginStarts(): { entered: Promise<void>; release: () => void } {
    let releaseGate!: () => void;
    let signalEntered!: () => void;
    this.accountLoginStartGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    this.signalAccountLoginStart = signalEntered;
    return { entered, release: releaseGate };
  }

  blockThreadStarts(): { entered: Promise<void>; release: () => void } {
    let releaseGate!: () => void;
    let signalEntered!: () => void;
    this.threadStartGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    this.signalThreadStart = signalEntered;
    return { entered, release: releaseGate };
  }

  blockThreadLists(): { entered: Promise<void>; release: () => void } {
    let releaseGate!: () => void;
    let signalEntered!: () => void;
    this.threadListGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    this.signalThreadList = signalEntered;
    return { entered, release: releaseGate };
  }

  failNextArchiveResponseAfterMutation(): void {
    this.failArchiveAfterMutation = true;
  }

  failNextArchiveResponseAndReconciliation(): void {
    this.failArchiveAfterMutation = true;
    this.failArchiveReconciliationList = true;
  }

  setThreadTurns(threadId: string, turns: unknown[]): void {
    const thread = this.threads.get(threadId);
    if (thread) thread.turns = turns;
  }

  setThreadStatus(threadId: string, type: 'notLoaded' | 'idle' | 'active' | 'systemError'): void {
    const thread = this.threads.get(threadId);
    if (thread) thread.status = { type };
  }

  setThreadUpdatedAt(threadId: string, updatedAt: number): void {
    const thread = this.threads.get(threadId);
    if (thread) thread.updatedAt = updatedAt;
  }

  setThreadCwd(threadId: string, cwd: string): void {
    const thread = this.threads.get(threadId);
    if (thread) thread.cwd = cwd;
  }

  setThreadListPageSize(size: number): void {
    this.listPageSize = size;
  }

  restart(): void {
    this.ready = true;
    this.generation += 1;
  }

  disconnect(): void {
    this.ready = false;
    const event: AppServerLifecycleEvent = {
      type: 'disconnected',
      generation: this.generation,
    };
    for (const listener of this.lifecycleListeners) listener(event);
  }

  addExternalThread(cwd: string, threadSource: string | null = null): string {
    const id = `external-${++this.threadCounter}`;
    const now = Math.floor(Date.now() / 1_000);
    this.threads.set(id, {
      id,
      name: 'Existing CLI chat',
      preview: 'existing',
      model: 'gpt-test',
      status: { type: 'notLoaded' },
      createdAt: now,
      updatedAt: now,
      cwd,
      threadSource,
      turns: [],
    });
    return id;
  }

  addSubagentThread(
    id: string,
    cwd: string,
    status: 'notLoaded' | 'idle' | 'active' | 'systemError',
  ): void {
    const now = Math.floor(Date.now() / 1_000);
    this.threads.set(id, {
      id,
      name: null,
      preview: '',
      model: 'gpt-test',
      status: { type: status },
      createdAt: now,
      updatedAt: now,
      cwd,
      turns: [],
    });
  }

  async start(): Promise<void> {
    this.ready = true;
    this.generation += 1;
  }
  async stop(): Promise<void> {
    this.ready = false;
  }
  subscribe(listener: (message: AppServerInbound) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeLifecycle(listener: (event: AppServerLifecycleEvent) => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }
  emit(message: AppServerInbound): void {
    for (const listener of this.listeners) listener(message);
  }
  respond(id: RpcId, result: unknown): void {
    if (this.failNextResponseWith) {
      const error = this.failNextResponseWith;
      this.failNextResponseWith = null;
      throw error;
    }
    this.responses.push({ id, result });
  }
  respondError(id: RpcId, code: number, message: string): void {
    this.responseErrors.push({ id, code, message });
  }

  async request(method: string, params: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (
      this.failNextRequestWith &&
      (!this.failNextRequestMethod || this.failNextRequestMethod === method)
    ) {
      const error = this.failNextRequestWith;
      this.failNextRequestWith = null;
      this.failNextRequestMethod = null;
      throw error;
    }
    const values = params as Record<string, unknown>;
    if (method === 'thread/fork') {
      const out = (await this.request('thread/start', params)) as Record<string, unknown>;
      return {
        ...out,
        sandbox: { type: 'readOnly', networkAccess: false },
        approvalPolicy: values.approvalPolicy,
        approvalsReviewer: values.approvalsReviewer,
      };
    }
    if (method === 'thread/start') {
      this.signalThreadStart?.();
      this.signalThreadStart = null;
      if (this.threadStartGate) await this.threadStartGate;
      this.threadStartGate = null;
      const id = `thread-${++this.threadCounter}`;
      const now = Math.floor(Date.now() / 1_000);
      const thread = {
        id,
        name: null,
        preview: '',
        model: values.model ?? null,
        status: { type: 'idle' },
        createdAt: now,
        updatedAt: now,
        cwd: values.cwd,
        threadSource: values.threadSource ?? null,
        turns: [],
      };
      this.threads.set(id, thread);
      return {
        thread,
        model: values.model ?? 'gpt-test',
        instructionSources: [`${String(values.cwd)}/AGENTS.md`],
      };
    }
    if (method === 'thread/list') {
      if (this.failArchiveReconciliationList) {
        this.failArchiveReconciliationList = false;
        throw new Error('APP_SERVER_REQUEST_FAILED');
      }
      const offset = values.cursor === null ? 0 : Number(values.cursor);
      const archived = values.archived === true;
      const threads = [...this.threads.entries()]
        .filter(([id]) => this.archivedThreadIds.has(id) === archived)
        .map(([, thread]) => ({ ...thread }));
      this.signalThreadList?.();
      this.signalThreadList = null;
      if (this.threadListGate) await this.threadListGate;
      this.threadListGate = null;
      const end = Math.min(threads.length, offset + this.listPageSize);
      return {
        data: threads.slice(offset, end),
        nextCursor: end < threads.length ? String(end) : null,
      };
    }
    if (method === 'thread/read') {
      this.signalThreadRead?.();
      this.signalThreadRead = null;
      if (this.threadReadGate) await this.threadReadGate;
      this.threadReadGate = null;
      const thread = this.threads.get(String(values.threadId));
      if (this.beforeThreadReadReturn) {
        const beforeReturn = this.beforeThreadReadReturn;
        this.beforeThreadReadReturn = null;
        await beforeReturn();
      }
      return {
        thread: thread && values.includeTurns === false ? { ...thread, turns: undefined } : thread,
        model: thread?.model ?? 'gpt-test',
        instructionSources: [],
      };
    }
    if (method === 'thread/turns/list') {
      const turns = this.threads.get(String(values.threadId))?.turns;
      const descending: Record<string, unknown>[] = Array.isArray(turns)
        ? (turns as Record<string, unknown>[]).slice().reverse()
        : [];
      const offset = values.cursor === undefined ? 0 : Number(values.cursor);
      const end = Math.min(descending.length, offset + Number(values.limit));
      return {
        data: descending.slice(offset, end).map((turn) => ({
          ...turn,
          items: values.itemsView === 'notLoaded' ? [] : turn.items,
          itemsView: values.itemsView === 'notLoaded' ? 'notLoaded' : this.historyItemsView,
        })),
        nextCursor: end < descending.length ? String(end) : null,
      };
    }
    if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
    if (method === 'thread/resume') {
      const thread = this.threads.get(String(values.threadId));
      this.unloadedThreadIds.delete(String(values.threadId));
      return {
        thread,
        model: thread?.model ?? 'gpt-test',
        instructionSources: [],
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: {
          type: values.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite',
          networkAccess: false,
        },
      };
    }
    if (method === 'thread/goal/get')
      return { goal: this.goals.get(String(values.threadId)) ?? null };
    if (method === 'thread/goal/clear')
      return { cleared: this.goals.delete(String(values.threadId)) };
    if (method === 'thread/goal/set') {
      const id = String(values.threadId);
      const goal = {
        threadId: id,
        objective: values.objective ?? this.goals.get(id)?.objective,
        status: values.status,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: 1,
        updatedAt: 2,
      };
      this.goals.set(id, goal);
      return { goal };
    }
    if (method === 'thread/name/set') {
      const thread = this.threads.get(String(values.threadId));
      if (thread) thread.name = values.name;
      return {};
    }
    if (method === 'thread/archive' || method === 'thread/unarchive') {
      const threadId = String(values.threadId);
      if (method === 'thread/archive') {
        this.archivedThreadIds.add(threadId);
        this.unloadedThreadIds.add(threadId);
      } else this.archivedThreadIds.delete(threadId);
      if (this.failArchiveAfterMutation) {
        this.failArchiveAfterMutation = false;
        throw new Error('APP_SERVER_REQUEST_FAILED');
      }
      return {};
    }
    if (method === 'turn/interrupt') return {};
    if (method === 'turn/start') {
      if (this.unloadedThreadIds.has(String(values.threadId)))
        throw new Error('APP_SERVER_REQUEST_FAILED');
      this.signalTurnStart?.();
      this.signalTurnStart = null;
      if (this.turnStartGate) await this.turnStartGate;
      this.turnStartGate = null;
      if (this.failTurnStartWith) {
        const error = this.failTurnStartWith;
        this.failTurnStartWith = null;
        throw error;
      }
      this.setThreadStatus(String(values.threadId), 'active');
      return { turn: { id: `turn-${++this.turnCounter}` } };
    }
    if (method === 'turn/steer') {
      if (this.failSteerWith) {
        const error = this.failSteerWith;
        this.failSteerWith = null;
        throw error;
      }
      return { turnId: values.expectedTurnId };
    }
    if (method === 'model/list')
      return {
        data: [
          {
            id: 'model-id',
            model: 'gpt-test',
            displayName: 'Test',
            isDefault: true,
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'High' }],
          },
        ],
      };
    if (method === 'skills/list')
      return {
        data: ((values.cwds as string[] | undefined) ?? []).map((cwd) => ({
          cwd,
          skills: [],
          errors: [],
        })),
      };
    if (method === 'account/login/start') {
      if (values.type === 'apiKey') {
        this.account = { type: 'apiKey' };
        return { type: 'apiKey' };
      }
      this.signalAccountLoginStart?.();
      this.signalAccountLoginStart = null;
      if (this.accountLoginStartGate) await this.accountLoginStartGate;
      this.accountLoginStartGate = null;
      return this.accountLoginResponse;
    }
    if (method === 'account/login/cancel') {
      if (this.failAccountLoginCancels) throw new Error('APP_SERVER_REQUEST_FAILED');
      return { status: this.accountLoginCancelStatus };
    }
    if (method === 'account/read') return { account: this.account, requiresOpenaiAuth: true };
    if (method === 'account/rateLimits/read') {
      if (this.failAccountStatusReads) throw new Error('unsupported status method');
      return this.rateLimitsResponse;
    }
    if (method === 'account/rateLimitResetCredit/consume') {
      this.signalResetCredit?.();
      this.signalResetCredit = null;
      if (this.resetCreditGate) await this.resetCreditGate;
      this.resetCreditGate = null;
      if (this.afterResetRateLimitsResponse !== null)
        this.rateLimitsResponse = this.afterResetRateLimitsResponse;
      return { outcome: this.resetCreditOutcome };
    }
    if (method === 'account/usage/read') {
      const requestedThreadId =
        params !== null && typeof params === 'object'
          ? (params as Record<string, unknown>).threadId
          : undefined;
      if (typeof requestedThreadId === 'string') {
        if (this.failThreadUsageReads) throw new Error('thread usage unavailable');
        return (
          this.threadUsageResponse ?? {
            summary: {},
            threadUsage: {
              threadId: requestedThreadId,
              groups: [
                {
                  inputTokens: 1_000,
                  cachedInputTokens: 400,
                  netNewInputTokens: 600,
                  outputTokens: 200,
                  totalTokens: 1_200,
                  estimatedUsageCreditsMicros: 123_000,
                  model: 'must-not-leak',
                },
                {
                  inputTokens: 500,
                  cachedInputTokens: null,
                  netNewInputTokens: 500,
                  outputTokens: 100,
                  totalTokens: 600,
                  estimatedUsageCreditsMicros: 61_000,
                },
              ],
              estimatedUsageCreditsMicros: 184_000,
              estimatedUsageUsdMicros: 20_000,
              billingRoute: 'must-not-leak',
            },
          }
        );
      }
      if (this.failAccountStatusReads) throw new Error('unsupported status method');
      return {
        summary: {
          lifetimeTokens: 10_000,
          currentStreakDays: 2,
          longestStreakDays: 5,
          peakDailyTokens: 2_000,
          longestRunningTurnSec: 60,
          email: 'private@example.test',
        },
        dailyUsageBuckets: [{ startDate: '2026-09-27', tokens: 500 }],
      };
    }
    throw new Error(`Unexpected method: ${method}`);
  }
}

type BrokerApplyRequest = Parameters<ResourceBroker['apply']>[0];

class FakeResourceBroker implements ResourceBroker {
  readonly applyRequests: BrokerApplyRequest[] = [];
  failApply = false;
  private applyGate: Promise<void> | null = null;
  private signalApply: (() => void) | null = null;
  private snapshotGate: Promise<void> | null = null;
  private signalSnapshot: (() => void) | null = null;
  failNextSnapshot = false;
  current: BrokerResourceSnapshot = {
    capacity: {
      cpuQuotaPercent: 800,
      memoryBytes: 16 * 1_024 * 1_024 * 1_024,
      memoryAvailableBytes: 8 * 1_024 * 1_024 * 1_024,
      tasks: 4_096,
      measuredAt: new Date(0).toISOString(),
    },
    effective: {
      cpuQuotaPercent: 700,
      memoryMaxBytes: 13 * 1_024 * 1_024 * 1_024,
      memoryCurrentBytes: 1 * 1_024 * 1_024 * 1_024,
      tasksMax: 3_500,
    },
    policy: { mode: 'auto', cpuQuotaPercent: null, memoryMaxBytes: null, tasksMax: null },
    generation: 1,
  };

  blockApplies(): { entered: Promise<void>; release: () => void } {
    let release!: () => void;
    let entered!: () => void;
    this.applyGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    this.signalApply = entered;
    return { entered: enteredPromise, release };
  }

  blockSnapshots(): { entered: Promise<void>; release: () => void } {
    let release!: () => void;
    let entered!: () => void;
    this.snapshotGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    this.signalSnapshot = entered;
    return { entered: enteredPromise, release };
  }

  async snapshot(): Promise<BrokerResourceSnapshot> {
    this.signalSnapshot?.();
    this.signalSnapshot = null;
    if (this.snapshotGate) {
      await this.snapshotGate;
      this.snapshotGate = null;
    }
    if (this.failNextSnapshot) {
      this.failNextSnapshot = false;
      throw new Error('broker snapshot failed');
    }
    return this.current;
  }

  async apply(request: BrokerApplyRequest): Promise<BrokerResourceSnapshot> {
    this.applyRequests.push(request);
    this.signalApply?.();
    this.signalApply = null;
    if (this.applyGate) {
      await this.applyGate;
      this.applyGate = null;
    }
    if (this.failApply) throw new Error('broker failed');
    this.current = {
      ...this.current,
      policy: request,
      effective: {
        cpuQuotaPercent: request.cpuQuotaPercent ?? 700,
        memoryMaxBytes: request.memoryMaxBytes ?? 13 * 1_024 * 1_024 * 1_024,
        memoryCurrentBytes: this.current.effective.memoryCurrentBytes,
        tasksMax: request.tasksMax ?? 3_500,
      },
      generation: this.current.generation + 1,
    };
    return this.current;
  }
}

class FakeCodexUpdateBroker implements CodexUpdateBroker {
  statusReads = 0;
  applyCalls = 0;
  failStatus = false;
  failApply = false;
  current: CodexUpdateSnapshot = {
    state: 'ready',
    currentVersion: 'codex-cli 0.153.4',
    availableVersion: 'codex-cli 0.154.0',
    candidateReleaseId: '20261001-update-a1b2c3d4',
    lastResult: null,
  };

  async status(): Promise<CodexUpdateSnapshot> {
    this.statusReads += 1;
    if (this.failStatus) throw new Error('ambiguous update broker status');
    return this.current;
  }

  async apply(): Promise<CodexUpdateSnapshot> {
    this.applyCalls += 1;
    if (this.failApply) throw new Error('ambiguous update broker failure');
    this.current = { ...this.current, state: 'applying' };
    return this.current;
  }
}

class FailingRemoveAttachmentStore extends AttachmentStore {
  failRemove = true;

  override async remove(projectId: string, threadId: string, storageName: string): Promise<void> {
    if (this.failRemove) throw new Error('simulated attachment remove failure');
    await super.remove(projectId, threadId, storageName);
  }
}

class SelectiveFailRemoveAttachmentStore extends AttachmentStore {
  constructor(
    root: string,
    private readonly failingStorageNames: ReadonlySet<string>,
  ) {
    super(root);
  }

  override async remove(projectId: string, threadId: string, storageName: string): Promise<void> {
    if (this.failingStorageNames.has(storageName))
      throw new Error('simulated persistent attachment remove failure');
    await super.remove(projectId, threadId, storageName);
  }
}

class BlockingWriteAttachmentStore extends AttachmentStore {
  readonly written: Promise<{
    projectId: string;
    threadId: string;
    storageName: string;
  }>;
  private readonly writeGate: Promise<void>;
  private signalWritten!: (value: {
    projectId: string;
    threadId: string;
    storageName: string;
  }) => void;
  private releaseWrite!: () => void;

  constructor(root: string) {
    super(root);
    this.written = new Promise((resolve) => {
      this.signalWritten = resolve;
    });
    this.writeGate = new Promise((resolve) => {
      this.releaseWrite = resolve;
    });
  }

  release(): void {
    this.releaseWrite();
  }

  override async write(
    projectId: string,
    threadId: string,
    name: string,
    bytes: Buffer,
  ): Promise<{ id: string; storageName: string }> {
    const stored = await super.write(projectId, threadId, name, bytes);
    this.signalWritten({ projectId, threadId, storageName: stored.storageName });
    await this.writeGate;
    return stored;
  }
}

class FakeAudioTranscriptionClient implements AudioTranscriptionClient {
  readonly uploads: TranscriptionUpload[] = [];

  async transcribe(upload: TranscriptionUpload): Promise<string> {
    this.uploads.push(upload);
    return 'Распознанный текст';
  }
}

class FakePushSender implements PushSender {
  readonly calls: { subscription: PushSubscriptionInput; payload: PushNotificationPayload }[] = [];
  readonly deliveries: { subscription: PushSubscriptionInput; payload: PushNotificationPayload }[] =
    [];
  failures: Error[] = [];

  async send(subscription: PushSubscriptionInput, payload: PushNotificationPayload): Promise<void> {
    this.calls.push({ subscription, payload });
    const failure = this.failures.shift();
    if (failure !== undefined) throw failure;
    this.deliveries.push({ subscription, payload });
  }
}

let passwordHash: string;
const openApps: Awaited<ReturnType<typeof buildServer>>[] = [];

beforeAll(async () => {
  passwordHash = await hash('correct horse battery staple', { type: 2 });
});
afterEach(async () => {
  await Promise.all(openApps.splice(0).map(async (app) => app.close()));
});

async function fixture(
  maxConcurrentTurns = 2,
  seed?: (context: { repository: SqliteRepository; projectPath: string }) => void,
  attachmentStoreFactory: (root: string) => AttachmentStore = (root) => new AttachmentStore(root),
  resourceBroker?: ResourceBroker,
  transcriptionClient?: AudioTranscriptionClient,
  pushSender?: PushSender,
  accountLoginTimeoutMs?: number,
  codexUpdateBroker?: CodexUpdateBroker,
  codexVersionChecker?: CodexVersionChecker,
  codexUpdateStartupRetryMs?: number,
  configOverrides: Partial<Pick<ServerConfig, 'eventRetentionPerThread' | 'runnerMode'>> = {},
  persistent?: { temp: string; appServer: FakeAppServer },
  threadTitleGenerator?: ThreadTitleGenerator,
  executionReconcileIntervalMs?: number,
  beforeProjectFileOpenForTest?: (canonicalPath: string) => void | Promise<void>,
) {
  const temp = persistent?.temp ?? (await mkdtemp(path.join(os.tmpdir(), 'codex-web-server-')));
  const root = path.join(temp, 'projects');
  const projectPath = path.join(root, 'demo');
  await mkdir(projectPath, { recursive: true });
  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 3000,
    databasePath: path.join(temp, 'codex-web.sqlite3'),
    attachmentStoragePath: path.join(temp, 'attachments'),
    username: 'owner',
    passwordHash,
    sessionSecret: '0123456789abcdef0123456789abcdef',
    sessionTtlMs: 60_000,
    webOrigin: 'https://codex.test',
    projectRoots: [root],
    runnerMode: 'restricted',
    codexBinary: 'codex',
    codexVersionPin: 'codex-cli 0.153.4',
    cookieSecure: true,
    cookieName: '__Host-codex_web_session',
    eventRetentionPerThread: 1_000,
    maxEventBytes: 4_096,
    maxConcurrentTurns,
    resourceBrokerSocket: path.join(temp, 'resource-broker.sock'),
    codexUpdateBrokerSocket: path.join(temp, 'codex-update-broker.sock'),
    transcriptionModelCachePath: '/opt/codex-web-ui/current/models',
    transcriptionModel: 'onnx-community/whisper-base',
    transcriptionModelRevision: '1846881b6b3a3024392c1eea3ad983695bc23925',
    transcriptionLanguage: 'russian',
    ...(pushSender
      ? {
          vapid: {
            publicKey: 'A'.repeat(64),
            privateKey: 'B'.repeat(64),
            subject: 'mailto:owner@codex.test',
          },
        }
      : {}),
    ...configOverrides,
  };
  const repository = new SqliteRepository(
    persistent ? config.databasePath : ':memory:',
    config.eventRetentionPerThread,
  );
  seed?.({ repository, projectPath });
  const appServer = persistent?.appServer ?? new FakeAppServer();
  const attachmentStore = attachmentStoreFactory(config.attachmentStoragePath);
  const upgradeDrainPath = path.join(temp, 'upgrade-drain');
  const pathPolicy = await ProjectPathPolicy.create([root]);
  const app = await buildServer({
    config,
    repository,
    pathPolicy,
    appServer,
    attachmentStore,
    upgradeDrainPath,
    ...(resourceBroker ? { resourceBroker } : {}),
    ...(codexUpdateBroker ? { codexUpdateBroker } : {}),
    ...(codexVersionChecker ? { codexVersionChecker } : {}),
    ...(transcriptionClient ? { transcriptionClient } : {}),
    ...(pushSender ? { pushSender } : {}),
    ...(accountLoginTimeoutMs === undefined ? {} : { accountLoginTimeoutMs }),
    ...(codexUpdateStartupRetryMs === undefined ? {} : { codexUpdateStartupRetryMs }),
    ...(threadTitleGenerator ? { threadTitleGenerator } : {}),
    ...(executionReconcileIntervalMs === undefined ? {} : { executionReconcileIntervalMs }),
    ...(beforeProjectFileOpenForTest === undefined ? {} : { beforeProjectFileOpenForTest }),
  });
  openApps.push(app);
  await app.ready();
  return {
    app,
    config,
    repository,
    appServer,
    attachmentStore,
    projectPath,
    root,
    pathPolicy,
    upgradeDrainPath,
  };
}

function fixtureWithExecutionReconciliation(
  executionReconcileIntervalMs: number,
  pushSender?: PushSender,
) {
  return fixture(
    2,
    undefined,
    (root) => new AttachmentStore(root),
    undefined,
    undefined,
    pushSender,
    undefined,
    undefined,
    undefined,
    undefined,
    {},
    undefined,
    undefined,
    executionReconcileIntervalMs,
  );
}

async function login(app: Awaited<ReturnType<typeof buildServer>>) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { origin: 'https://codex.test' },
    payload: { username: 'owner', password: 'correct horse battery staple' },
  });
  expect(response.statusCode).toBe(200);
  const body = response.json<{ csrfToken: string }>();
  const cookie = response.cookies.map((item) => `${item.name}=${item.value}`).join('; ');
  return {
    cookie,
    csrf: body.csrfToken,
    headers: { origin: 'https://codex.test', cookie, 'x-csrf-token': body.csrfToken },
  };
}

async function createProject(
  app: Awaited<ReturnType<typeof buildServer>>,
  projectPath: string,
  headers: Record<string, string>,
) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers,
    payload: { name: 'Demo', path: projectPath },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ data: { id: string } }>().data;
}

async function createThread(
  app: Awaited<ReturnType<typeof buildServer>>,
  projectId: string,
  headers: Record<string, string>,
) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/threads',
    headers,
    payload: { projectId },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ data: { id: string } }>().data.id;
}

function seedUnknownQueuedTurn(
  repository: SqliteRepository,
  threadId: string,
  idempotencyKey: string,
  text = 'possibly delivered',
  desktopFull = false,
) {
  const requestHashValue = `hash:${idempotencyKey}`;
  repository.reserveIdempotent(`turn:${threadId}`, idempotencyKey, requestHashValue);
  const queued = repository.enqueueTurn({
    threadId,
    idempotencyKey,
    requestHash: requestHashValue,
    request: { text, attachmentIds: [], idempotencyKey },
    claimToken: `queued:${threadId}:${idempotencyKey}`,
  }).record;
  expect(repository.claimQueuedTurn(queued.id)).toBeDefined();
  if (desktopFull)
    expect(repository.setQueuedTurnAccountFingerprint(queued.id, null, 'full-access')).toBe(true);
  expect(repository.markQueuedTurnUnknown(queued.id, 'IDEMPOTENCY_OUTCOME_UNKNOWN')).toBe(true);
  return queued;
}

function multipartFile(
  name: string,
  mimeType: string | undefined,
  bytes: Buffer,
  boundary = 'codex-web-test',
) {
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n${mimeType === undefined ? '' : `Content-Type: ${mimeType}\r\n`}\r\n`,
      ),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

function voiceWav(sample = 2_000): Buffer {
  const bytes = Buffer.alloc(48);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(40, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16_000, 24);
  bytes.writeUInt32LE(32_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(4, 40);
  bytes.writeInt16LE(sample, 44);
  bytes.writeInt16LE(-sample, 46);
  return bytes;
}

describe('security and repository boundary', () => {
  it('allowlists only the exact account status and device-code login methods', async () => {
    const supervisor = new CodexAppServerSupervisor({
      executable: 'codex',
      expectedVersion: 'codex-cli 0.153.4',
    });
    await expect(supervisor.request('account/rateLimits/read', null)).rejects.toThrow(
      'APP_SERVER_UNAVAILABLE',
    );
    await expect(supervisor.request('account/usage/read', null)).rejects.toThrow(
      'APP_SERVER_UNAVAILABLE',
    );
    await expect(
      supervisor.request('account/rateLimitResetCredit/consume', {
        idempotencyKey: '0199ee8d-239b-7000-8000-000000000001',
      }),
    ).rejects.toThrow('APP_SERVER_UNAVAILABLE');
    await expect(
      supervisor.request('account/login/start', { type: 'chatgptDeviceCode' }),
    ).rejects.toThrow('APP_SERVER_UNAVAILABLE');
    await expect(
      supervisor.request('account/login/cancel', { loginId: 'login-1' }),
    ).rejects.toThrow('APP_SERVER_UNAVAILABLE');
    await expect(supervisor.request('account/credentials/read', {})).rejects.toThrow(
      'APP_SERVER_METHOD_NOT_ALLOWED',
    );
  });

  it('uses a bounded Unix-stream JSON-RPC connection and reconnects after protocol abuse', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'codex-web-socket-'));
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\codex-web-${process.pid}-${Date.now()}`
        : path.join(root, 'app-server.sock');
    let connections = 0;
    let sentOversizedLine = false;
    const receivedMethods: string[] = [];
    const listener = createNetServer((socket) => {
      connections += 1;
      socket.on('error', () => undefined);
      let buffered = '';
      socket.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        while (true) {
          const newline = buffered.indexOf('\n');
          if (newline === -1) break;
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          const message = JSON.parse(line) as { id?: RpcId; method?: string };
          if (message.method) receivedMethods.push(message.method);
          if (message.method === 'initialize' && message.id !== undefined) {
            socket.write(`${JSON.stringify({ id: message.id, result: { serverInfo: {} } })}\n`);
          } else if (message.method === 'initialized' && !sentOversizedLine) {
            sentOversizedLine = true;
            socket.write('x'.repeat(1_048_577));
          } else if (message.id !== undefined) {
            socket.write(`${JSON.stringify({ id: message.id, result: { ok: true } })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(socketPath, resolve);
    });
    const client = new CodexAppServerSocketClient({
      socketPath,
      requestTimeoutMs: 2_000,
      maxLineBytes: 1_024,
    });
    const disconnected = vi.fn();
    client.subscribeLifecycle(() => {
      throw new Error('listener failure');
    });
    client.subscribeLifecycle(disconnected);
    try {
      await client.start();
      await expect.poll(() => client.generation, { timeout: 3_000 }).toBe(2);
      await expect(client.request('account/read', {})).resolves.toEqual({ ok: true });
      await expect(client.request('account/credentials/read', {})).rejects.toThrow(
        'APP_SERVER_METHOD_NOT_ALLOWED',
      );
      expect(connections).toBe(2);
      expect(receivedMethods.filter((method) => method === 'initialize')).toHaveLength(2);
      expect(disconnected).toHaveBeenCalledExactlyOnceWith({
        type: 'disconnected',
        generation: 1,
      });
    } finally {
      await client.stop();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve())),
      );
    }
    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it('accepts a bounded multi-megabyte thread response without reconnecting', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'codex-web-large-rpc-'));
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\codex-web-large-${process.pid}-${Date.now()}`
        : path.join(root, 'app-server.sock');
    const largeText = 'x'.repeat(3_200_000);
    let connections = 0;
    const listener = createNetServer((socket) => {
      connections += 1;
      socket.on('error', () => undefined);
      let buffered = '';
      socket.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        while (true) {
          const newline = buffered.indexOf('\n');
          if (newline === -1) break;
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          const message = JSON.parse(line) as { id?: RpcId; method?: string };
          if (message.method === 'initialize' && message.id !== undefined) {
            socket.write(`${JSON.stringify({ id: message.id, result: { serverInfo: {} } })}\n`);
          } else if (message.method === 'thread/read' && message.id !== undefined) {
            socket.write(`${JSON.stringify({ id: message.id, result: { text: largeText } })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(socketPath, resolve);
    });
    const client = new CodexAppServerSocketClient({ socketPath, requestTimeoutMs: 5_000 });
    try {
      await client.start();
      await expect(client.request('thread/read', {})).resolves.toEqual({ text: largeText });
      expect(client.generation).toBe(1);
      expect(connections).toBe(1);
    } finally {
      await client.stop();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('clears a connected socket after initialize timeout so a retry can reconnect', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'codex-web-init-timeout-'));
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\codex-web-timeout-${process.pid}-${Date.now()}`
        : path.join(root, 'app-server.sock');
    let connections = 0;
    const listener = createNetServer((socket) => {
      connections += 1;
      socket.on('error', () => undefined);
      let buffered = '';
      socket.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        const newline = buffered.indexOf('\n');
        if (newline === -1) return;
        const message = JSON.parse(buffered.slice(0, newline)) as { id?: RpcId; method?: string };
        if (connections > 1 && message.method === 'initialize' && message.id !== undefined) {
          socket.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(socketPath, resolve);
    });
    const client = new CodexAppServerSocketClient({ socketPath, requestTimeoutMs: 100 });
    try {
      await expect(client.start()).rejects.toThrow('APP_SERVER_REQUEST_TIMEOUT');
      await expect(client.start()).resolves.toBeUndefined();
      expect(client.generation).toBe(1);
      expect(connections).toBeGreaterThanOrEqual(2);
    } finally {
      await client.stop();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('hard-caps retained event count and serialized event bytes', () => {
    const environment = {
      CODEX_WEB_ADMIN_USERNAME: 'owner',
      CODEX_WEB_ADMIN_PASSWORD_HASH: '$argon2id$valid-format',
      CODEX_WEB_SESSION_SECRET: '0123456789abcdef0123456789abcdef',
      CODEX_WEB_PUBLIC_ORIGIN: 'https://codex.test',
      CODEX_WEB_PROJECT_ROOTS: '/srv/projects',
      CODEX_WEB_CODEX_VERSION_PIN: 'codex-cli 0.153.4',
    };
    expect(loadConfig(environment)).toMatchObject({
      runnerMode: 'restricted',
      eventRetentionPerThread: 1_000,
      maxEventBytes: 32_768,
      transcriptionModel: 'onnx-community/whisper-base',
      transcriptionModelCachePath: '/opt/codex-web-ui/current/models',
      transcriptionModelRevision: '1846881b6b3a3024392c1eea3ad983695bc23925',
      transcriptionLanguage: 'russian',
    });
    expect(loadConfig(environment)).not.toHaveProperty('vapid');
    expect(
      loadConfig({
        ...environment,
        OPENAI_API_KEY: 'legacy-unused-key',
        CODEX_WEB_TRANSCRIPTION_MODEL: 'gpt-transcribe',
      }),
    ).toMatchObject({ transcriptionModel: 'onnx-community/whisper-base' });
    expect(
      loadConfig({
        ...environment,
        CODEX_WEB_PROJECT_PATH_BROKER_SOCKET: '/run/codex-web-ui/project-path-broker.sock',
      }),
    ).toMatchObject({
      projectPathBrokerSocket: '/run/codex-web-ui/project-path-broker.sock',
    });
    expect(
      loadConfig({
        ...environment,
        CODEX_WEB_VAPID_PUBLIC_KEY: 'A'.repeat(64),
        CODEX_WEB_VAPID_PRIVATE_KEY: 'B'.repeat(64),
        CODEX_WEB_VAPID_SUBJECT: 'mailto:owner@codex.test',
      }),
    ).toMatchObject({
      vapid: {
        publicKey: 'A'.repeat(64),
        privateKey: 'B'.repeat(64),
        subject: 'mailto:owner@codex.test',
      },
    });
    expect(() =>
      loadConfig({ ...environment, CODEX_WEB_VAPID_PUBLIC_KEY: 'A'.repeat(64) }),
    ).toThrow('VAPID configuration must provide');
    expect(
      loadConfig({
        ...environment,
        CODEX_WEB_TRANSCRIPTION_MODEL_CACHE_PATH: '/var/lib/codex-web-ui/models',
        CODEX_WEB_TRANSCRIPTION_MODEL: 'local/custom-transcribe',
        CODEX_WEB_TRANSCRIPTION_MODEL_REVISION: 'a'.repeat(40),
        CODEX_WEB_TRANSCRIPTION_LANGUAGE: 'ukrainian',
      }),
    ).toMatchObject({
      transcriptionModelCachePath: '/var/lib/codex-web-ui/models',
      transcriptionModel: 'local/custom-transcribe',
      transcriptionModelRevision: 'a'.repeat(40),
      transcriptionLanguage: 'ukrainian',
    });
    expect(() =>
      loadConfig({ ...environment, CODEX_WEB_TRANSCRIPTION_MODEL: '../unsafe model' }),
    ).toThrow();
    expect(() =>
      loadConfig({ ...environment, CODEX_WEB_EVENT_RETENTION_PER_THREAD: '1001' }),
    ).toThrow();
    expect(() => loadConfig({ ...environment, CODEX_WEB_MAX_EVENT_BYTES: '32769' })).toThrow();
    expect(loadConfig({ ...environment, CODEX_WEB_RUNNER_MODE: 'host-admin' })).toMatchObject({
      runnerMode: 'host-admin',
    });
    expect(() => loadConfig({ ...environment, CODEX_WEB_RUNNER_MODE: 'invalid' })).toThrow();
    expect(
      loadConfig({
        ...environment,
        CODEX_WEB_APP_SERVER_SOCKET: '/run/codex-web-ui/app-server.sock',
      }),
    ).toMatchObject({ appServerSocket: '/run/codex-web-ui/app-server.sock' });
    expect(() =>
      loadConfig({
        ...environment,
        CODEX_WEB_APP_SERVER_SOCKET: '/run/codex-web-ui/app-server.sock',
        CODEX_HOME: '/srv/codex-home',
      }),
    ).toThrow('CODEX_HOME must not be provided to the API');
  });

  it('requires exact Origin and persists only hashed session tokens', async () => {
    const { app, repository } = await fixture();
    const denied = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'https://evil.test' },
      payload: { username: 'owner', password: 'correct horse battery staple' },
    });
    expect(denied.statusCode).toBe(403);
    const session = await login(app);
    const rawToken = session.cookie.match(/__Host-codex_web_session=([^;]+)/)?.[1];
    const stored = repository.database.prepare('SELECT token_hash FROM sessions').get() as {
      token_hash: string;
    };
    expect(stored.token_hash).not.toBe(rawToken);
    expect(stored.token_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('locks repeated invalid logins and never discloses credential validity', async () => {
    const { app } = await fixture();
    for (let index = 0; index < 5; index += 1) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { origin: 'https://codex.test' },
        payload: { username: 'owner', password: 'incorrect password value' },
      });
      expect(response.statusCode).toBe(401);
    }
    const locked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'https://codex.test' },
      payload: { username: 'owner', password: 'correct horse battery staple' },
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.json()).toMatchObject({ error: { code: 'LOGIN_LOCKED' } });
  });

  it('uses the trusted loopback proxy client address for isolated login lockouts', async () => {
    const { app } = await fixture();
    for (let index = 0; index < 5; index += 1) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { origin: 'https://codex.test', 'x-forwarded-for': '203.0.113.10' },
        payload: { username: 'owner', password: 'incorrect password value' },
      });
      expect(response.statusCode).toBe(401);
    }
    const otherClient = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'https://codex.test', 'x-forwarded-for': '203.0.113.11' },
      payload: { username: 'owner', password: 'correct horse battery staple' },
    });
    expect(otherClient.statusCode).toBe(200);
  });

  it('passes only allowlisted non-secret environment variables to Codex', () => {
    const environment = buildCodexEnvironment(
      {
        PATH: '/usr/bin',
        HOME: '/home/codex',
        LANG: 'C.UTF-8',
        HTTPS_PROXY: 'http://proxy.test',
        CODEX_WEB_ADMIN_PASSWORD_HASH: '$argon2id$secret',
        CODEX_WEB_SESSION_SECRET: 'session-secret',
        CODEX_WEB_DATABASE_PATH: '/private/database.sqlite3',
        DATABASE_URL: 'postgres://private',
      },
      '/srv/codex-home',
    );
    expect(environment).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/codex',
      LANG: 'C.UTF-8',
      CODEX_HOME: '/srv/codex-home',
    });
    expect(JSON.stringify(environment)).not.toContain('secret');
    expect(JSON.stringify(environment)).not.toContain('database.sqlite3');
  });

  it('rejects a real path outside allowlisted project roots', async () => {
    const { root } = await fixture();
    const policy = await ProjectPathPolicy.create([root]);
    await expect(policy.canonicalize(path.dirname(root))).rejects.toMatchObject({
      code: 'PATH_OUTSIDE_ROOTS',
    });
  });

  it('delegates canonicalization for host-admin paths the API identity cannot traverse', async () => {
    const requests: Array<{ candidate: string; kind: 'existing' | 'directory' }> = [];
    const policy = await ProjectPathPolicy.create(['/'], {
      async canonicalize(candidate, kind) {
        requests.push({ candidate, kind });
        return candidate;
      },
    });
    await expect(policy.canonicalize('/root/private-project')).resolves.toBe(
      '/root/private-project',
    );
    expect(requests).toEqual([
      { candidate: '/', kind: 'directory' },
      { candidate: '/root/private-project', kind: 'directory' },
    ]);
  });
});

describe('Codex routes', () => {
  it('refuses a mismatched native sandbox before activating a goal', async () => {
    const { app, appServer, projectPath } = await fixture();
    const { headers } = await login(app);
    const project = await createProject(app, projectPath, headers);
    const id = await createThread(app, project.id, headers);
    const orig = appServer.request.bind(appServer);
    appServer.request = async (method, params) => {
      const x = await orig(method, params);
      return method === 'thread/resume'
        ? { ...(x as object), sandbox: { type: 'dangerFullAccess' } }
        : x;
    };
    const res = await app.inject({
      method: 'POST',
      url: '/api/threads/' + id + '/task',
      headers,
      payload: { action: 'create', revision: 0, objective: 'Check', idempotencyKey: randomUUID() },
    });
    expect(res.statusCode).toBe(409);
    expect(
      appServer.requests.filter((r) => r.method === 'thread/goal/set').map((r) => r.params),
    ).toMatchObject([{ status: 'paused' }]);
  });

  it('hands an existing Web chat to Desktop and atomically queues exactly one restricted return', async () => {
    const { app, repository, projectPath, config } = await fixture();
    const project = await createProject(app, projectPath, (await login(app)).headers);
    const id = await createThread(app, project.id, (await login(app)).headers);
    const url = '/api/desktop/' + id;
    const auth = new AuthService(config, repository);
    const token = (scope: 'handoff' | 'submit') => ({
      authorization:
        'Bearer ' +
        auth.issueClientToken('test', [scope], new Date(Date.now() + 60000).toISOString()).token,
    });
    const headers = token('handoff');
    expect((await app.inject({ url, headers: token('submit') })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/remote-projects', headers })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/desktop', headers })).body).toContain(id);
    repository.appendEvent({
      threadId: id,
      turnId: 'x',
      kind: 'user-message',
      phase: 'completed',
      payload: { text: 'visible' },
    });
    repository.appendEvent({
      threadId: id,
      turnId: 'x',
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'hidden', messagePhase: 'commentary' },
    });
    const post = (payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url, headers, payload });
    const check = { action: 'checkout', revision: 0, note: 'pc', idempotencyKey: randomUUID() };
    repository.database.exec(
      "INSERT INTO queued_turns(thread_id,idempotency_key,request_hash,request_json,claim_token,status,error_code,created_at,updated_at) VALUES('" +
        id +
        "','key','test','{}','test','unknown','IDEMPOTENCY_OUTCOME_UNKNOWN','now','now')",
    );
    expect((await app.inject({ url, headers })).json()).toMatchObject({
      data: { block: 'IDEMPOTENCY_OUTCOME_UNKNOWN' },
    });
    expect((await post(check)).statusCode).toBe(409);
    repository.database.exec("DELETE FROM queued_turns WHERE claim_token='test'");
    const first = await post(check);
    expect(first.statusCode, first.body).toBe(200);
    const revision = first.json<{ data: { revision: number } }>().data.revision;
    expect((await post(check)).json()).toEqual(first.json());
    const checkpoint = () =>
      app.inject({
        method: 'POST',
        url: url + '/progress',
        headers,
        payload: { revision, note: 'verified', receipt: 'a'.repeat(64) },
      });
    expect((await checkpoint()).statusCode).toBe(200);
    expect((await checkpoint()).statusCode).toBe(200);
    const page = await app.inject({ url: url + '?after=0&revision=' + revision, headers });
    expect(page.body.match(/verified/g)).toHaveLength(1);
    expect(page.body).toContain('user-message');
    expect(page.body).toContain('visible');
    expect(page.body).not.toContain('hidden');
    const back = {
      action: 'return',
      revision,
      note: 'server',
      context: 'continue',
      idempotencyKey: randomUUID(),
    };
    expect((await post({ ...back, revision: 0 })).statusCode).toBe(409);
    expect((await post({ ...back, permissionPreset: 'full-access' })).statusCode).toBe(400);
    repository.database.exec(
      "CREATE TRIGGER fail_queue BEFORE INSERT ON queued_turns BEGIN SELECT RAISE(ABORT,'test'); END",
    );
    expect((await post(back)).statusCode).toBeGreaterThanOrEqual(400);
    expect(
      (await app.inject({ url, headers })).json<{ data: { owner: string } }>().data.owner,
    ).toBe('pc');
    repository.database.exec('DROP TRIGGER fail_queue');
    const ok = await post(back);
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await checkpoint()).statusCode).toBe(409);
    expect((await post(back)).json()).toEqual(ok.json());
    expect((await post({ ...back, context: 'different' })).statusCode).toBe(409);
    expect(repository.getQueuedTurnByIdempotency(id, back.idempotencyKey)?.request).toMatchObject({
      approvalPolicy: 'on-request',
      permissionPreset: 'workspace-write',
    });
    expect(
      (await app.inject({ url: url + '?after=0&revision=' + revision, headers })).statusCode,
    ).toBe(409);
  });
  it.each([
    'trusted',
    'account',
    'client',
    'project',
    'cwd',
    'settings',
    'restricted',
    'downgrade',
  ])('scopes Desktop dispatch to operator binding: %s', async (mode) => {
    const { app, repository, projectPath, config, appServer } = await fixture();
    const project = await createProject(app, projectPath, (await login(app)).headers);
    const issued = new AuthService(config, repository).issueClientToken(
      'owner',
      ['handoff'],
      new Date(Date.now() + 60000).toISOString(),
    );
    const headers = { authorization: 'Bearer ' + issued.token };
    const account = createHash('sha256').update('private-account-id').digest('hex');
    Object.assign(config, {
      runnerMode: mode === 'restricted' ? 'restricted' : 'host-admin',
      trustedDesktop: {
        clientId: mode === 'client' ? randomUUID() : issued.record.id,
        projectId: mode === 'project' ? randomUUID() : project.id,
        cwd: mode === 'cwd' ? projectPath + '-other' : projectPath,
        account: mode === 'account' ? 'b'.repeat(64) : account,
      },
    });
    repository.setRuntimePreferences({
      permissionPreset: 'full-access',
      approvalPolicy: mode === 'settings' ? 'on-request' : 'never',
      model: null,
      reasoningEffort: null,
    });
    if (mode === 'downgrade') {
      const limits = appServer.rateLimitsResponse;
      Object.defineProperty(appServer, 'rateLimitsResponse', {
        get() {
          repository.updateProject(project.id, { defaultPermissionPreset: 'read-only' });
          return limits;
        },
      });
    }
    const payload = { projectId: project.id, requestId: randomUUID(), context: 'checkpoint' };
    const first = await app.inject({ url: '/api/desktop', method: 'POST', headers, payload });
    expect(first.statusCode).toBe(202);
    const id = first.json<{ data: { threadId: string } }>().data.threadId;
    const starts = () => appServer.requests.filter((r) => r.method === 'turn/start');
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    const full = mode === 'trusted';
    expect(starts()[0]?.params).toMatchObject({
      approvalPolicy: full ? 'never' : 'on-request',
      sandboxPolicy: {
        type: full ? 'dangerFullAccess' : mode === 'downgrade' ? 'readOnly' : 'workspaceWrite',
      },
    });
    const url = '/api/desktop/' + id;
    const status = await app.inject({ url, headers });
    expect(status.json()).toMatchObject({
      data: {
        execution: {
          permissionPreset: full
            ? 'full-access'
            : mode === 'downgrade'
              ? 'read-only'
              : 'workspace-write',
          approvalPolicy: full ? 'never' : 'on-request',
        },
      },
    });
    if (!full) return;
    appServer.setThreadStatus(id, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId: id, turn: { id: 'turn-1', status: 'completed' } },
    });
    const change = (action: string, revision: number) =>
      app.inject({
        url,
        headers,
        method: 'POST',
        payload: {
          action,
          revision,
          idempotencyKey: randomUUID(),
          note: 'progress',
          ...(action === 'return' ? { context: 'continue' } : {}),
        },
      });
    const out = await change(
      'checkout',
      status.json<{ data: { revision: number } }>().data.revision,
    );
    expect(out.statusCode).toBe(200);
    expect(
      (await change('return', out.json<{ data: { revision: number } }>().data.revision)).statusCode,
    ).toBe(200);
    await vi.waitFor(() => expect(starts()).toHaveLength(2));
    expect(starts()[1]?.params).toMatchObject({
      threadId: id,
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    });
  });

  it('deduplicates a new Desktop chat', async () => {
    const { app, repository, projectPath, config } = await fixture();
    const project = await createProject(app, projectPath, (await login(app)).headers);
    const headers = {
      authorization:
        'Bearer ' +
        new AuthService(config, repository).issueClientToken(
          'test',
          ['handoff'],
          new Date(Date.now() + 60000).toISOString(),
        ).token,
    };
    const payload = { projectId: project.id, requestId: randomUUID(), context: 'checkpoint' };
    const post = () => app.inject({ url: '/api/desktop', method: 'POST', headers, payload });
    const first = await post();
    expect(first.statusCode, first.body).toBe(202);
    expect((await post()).json<{ data: { threadId: string } }>().data.threadId).toBe(
      first.json<{ data: { threadId: string } }>().data.threadId,
    );
    expect(repository.listThreads(project.id, false)).toHaveLength(1);
  });

  it('forks a scoped side chat once and never starts a parent turn', async () => {
    const { app, appServer, projectPath } = await fixture();
    const { headers } = await login(app);
    const project = await createProject(app, projectPath, headers);
    const id = await createThread(app, project.id, headers);
    const url = '/api/threads/' + id + '/side';
    const key = randomUUID();
    const fork = () => app.inject({ url, method: 'POST', headers, payload: { key } });
    expect(
      (await app.inject({ url, method: 'POST', headers, payload: { key, cwd: '/tmp' } }))
        .statusCode,
    ).toBe(400);
    const response = await fork();
    expect(response.statusCode, response.body).toBe(201);
    expect((await fork()).json()).toEqual(response.json());
    expect((await app.inject({ url, headers })).json()).toMatchObject({
      data: [{ projectId: project.id }],
    });
    expect(appServer.requests.filter((x) => x.method === 'thread/fork')).toMatchObject([
      { params: { threadId: id, sandbox: 'read-only', excludeTurns: true } },
    ]);
    expect(appServer.requests.filter((x) => x.method === 'turn/start')).toHaveLength(0);
  });
  it('serializes goals and hands the project to a PC without replaying work', async () => {
    const { app, appServer, projectPath } = await fixture();
    const { headers } = await login(app);
    const project = await createProject(app, projectPath, headers);
    const id = await createThread(app, project.id, headers),
      peer = await createThread(app, project.id, headers);
    const url = '/api/threads/' + id + '/task';
    const post = (action: string, revision: number, key = randomUUID(), extra = {}) =>
      app.inject({
        method: 'POST',
        url,
        headers,
        payload: { action, revision, idempotencyKey: key, ...extra },
      });
    expect((await app.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url, headers })).json<{ data: { goal: unknown } }>().data
        .goal,
    ).toBeNull();
    const key = randomUUID(),
      body = { objective: 'Check test status', profile: 'read-only' };
    const start = await post('create', 0, key, body);
    expect(start.statusCode, start.body).toBe(200);
    expect((await post('create', 0, key, body)).body).toBe(start.body);
    expect(appServer.requests.filter((r) => r.method === 'thread/goal/set')).toHaveLength(2);
    expect((await post('checkout', 1, randomUUID(), { note: 'busy' })).statusCode).toBe(409);
    expect((await post('pause', 1)).statusCode).toBe(200);
    expect((await post('checkout', 2, randomUUID(), { note: 'committed' })).statusCode).toBe(200);
    expect((await post('resume', 3)).statusCode).toBe(409);
    for (const t of [id, peer])
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/threads/' + t + '/turns',
            headers,
            payload: { text: 'prevent duplicate', idempotencyKey: randomUUID() },
          })
        ).statusCode,
      ).toBe(409);
    expect((await post('return', 2, randomUUID(), { note: 'stale' })).statusCode).toBe(409);
    expect((await post('return', 3, randomUUID(), { note: 'PC done' })).statusCode).toBe(200);
    expect((await post('resume', 4)).statusCode).toBe(200);
    expect((await post('pause', 5)).statusCode).toBe(200);
    expect((await post('clear', 6)).statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url, headers })).json<{ data: unknown }>().data,
    ).toMatchObject({
      revision: 7,
      goal: null,
      lock: null,
      owner: 'server',
    });
  });

  it('persists a schedule, starts sequential turns in one chat, and stops future runs', async () => {
    const { app, appServer, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    if (process.platform !== 'win32') {
      const started = appServer.requests.find((entry) => entry.method === 'thread/start');
      expect(started?.params).toMatchObject({
        config: {
          mcp_servers: {
            codex_web_schedule: { default_tools_approval_mode: 'approve' },
          },
        },
      });
    }
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/threads/${threadId}/schedule`,
          payload: { instruction: 'not authorized', intervalSeconds: 60 },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/threads/${threadId}/schedule`,
          headers: { cookie: session.cookie, origin: 'https://codex.test' },
          payload: { instruction: 'no csrf', intervalSeconds: 60 },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/threads/${threadId}/schedule`,
          headers: session.headers,
          payload: { instruction: 'too early', intervalSeconds: 60 },
        })
      ).statusCode,
    ).toBe(409);
    repository.appendEvent({
      threadId,
      turnId: 'seed-turn',
      kind: 'user-message',
      phase: 'completed',
      payload: { text: 'Start chat' },
    });
    const created = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/schedule`,
      headers: session.headers,
      payload: { instruction: 'Check the current queue', intervalSeconds: 60 },
    });
    expect(created.statusCode).toBe(201);
    const scheduleId = created.json<{ data: { id: string } }>().data.id;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/threads/${threadId}/schedule`,
          headers: session.headers,
          payload: { instruction: 'duplicate', intervalSeconds: 60 },
        })
      ).statusCode,
    ).toBe(409);
    repository.database
      .prepare("UPDATE chat_schedules SET next_run_at='2000-01-01T00:00:00.000Z' WHERE id=?")
      .run(scheduleId);
    repository.updateThreadRuntime(threadId, { status: 'active', activeTurnId: 'busy-turn' });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(appServer.requests.filter((entry) => entry.method === 'turn/start')).toHaveLength(0);
    repository.updateThreadRuntime(threadId, { status: 'idle', activeTurnId: null });
    await vi.waitFor(
      () =>
        expect(appServer.requests.filter((entry) => entry.method === 'turn/start')).toHaveLength(1),
      { timeout: 3_000 },
    );
    let snapshot = (
      await app.inject({
        method: 'GET',
        url: `/api/threads/${threadId}/schedule`,
        headers: session.headers,
      })
    ).json<{
      data: {
        runs: Array<{ turnId: string | null; state: string }>;
        schedule: { nextRunAt: string | null };
      };
    }>().data;
    expect(snapshot.runs).toHaveLength(1);
    expect(snapshot.runs[0]?.turnId).toBe('turn-1');
    expect(snapshot.schedule.nextRunAt).toBeNull();
    appServer.setThreadStatus(threadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-1', status: 'completed' } },
    });
    await vi.waitFor(
      async () => {
        const result = (
          await app.inject({
            method: 'GET',
            url: `/api/threads/${threadId}/schedule`,
            headers: session.headers,
          })
        ).json<{ data: { runs: Array<{ state: string }> } }>().data;
        expect(result.runs[0]?.state).toBe('completed');
      },
      { timeout: 3_000 },
    );
    repository.database
      .prepare("UPDATE chat_schedules SET next_run_at='2000-01-02T00:00:00.000Z' WHERE id=?")
      .run(scheduleId);
    await vi.waitFor(
      () =>
        expect(appServer.requests.filter((entry) => entry.method === 'turn/start')).toHaveLength(2),
      { timeout: 3_000 },
    );
    snapshot = (
      await app.inject({
        method: 'GET',
        url: `/api/threads/${threadId}/schedule`,
        headers: session.headers,
      })
    ).json<{ data: typeof snapshot }>().data;
    expect(snapshot.runs).toHaveLength(2);
    expect(snapshot.runs[0]?.turnId).toBe('turn-2');
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/threads/${threadId}/schedule`,
          headers: session.headers,
          payload: { action: 'stop' },
        })
      ).statusCode,
    ).toBe(200);
    appServer.setThreadStatus(threadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-2', status: 'completed' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(appServer.requests.filter((entry) => entry.method === 'turn/start')).toHaveLength(2);
  }, 12_000);
  it('exposes transcription capability and protects the paid endpoint with auth, Origin and CSRF', async () => {
    const client = new FakeAudioTranscriptionClient();
    const { app } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      client,
    );
    const audio = multipartFile('voice.wav', 'audio/wav', voiceWav());
    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/audio/transcriptions',
      headers: { origin: 'https://codex.test', 'content-type': audio.contentType },
      payload: audio.body,
    });
    expect(anonymous.statusCode).toBe(401);

    const session = await login(app);
    const missingOrigin = await app.inject({
      method: 'POST',
      url: '/api/audio/transcriptions',
      headers: {
        cookie: session.cookie,
        'x-csrf-token': session.csrf,
        'content-type': audio.contentType,
      },
      payload: audio.body,
    });
    expect(missingOrigin.statusCode).toBe(403);
    expect(missingOrigin.json()).toMatchObject({ error: { code: 'ORIGIN_REQUIRED' } });

    const missingCsrf = await app.inject({
      method: 'POST',
      url: '/api/audio/transcriptions',
      headers: {
        origin: 'https://codex.test',
        cookie: session.cookie,
        'content-type': audio.contentType,
      },
      payload: audio.body,
    });
    expect(missingCsrf.statusCode).toBe(403);

    expect(missingCsrf.json()).toMatchObject({ error: { code: 'CSRF_REQUIRED' } });

    const missingIdempotency = await app.inject({
      method: 'POST',
      url: '/api/audio/transcriptions',
      headers: { ...session.headers, 'content-type': audio.contentType },
      payload: audio.body,
    });
    expect(missingIdempotency.statusCode).toBe(400);
    expect(missingIdempotency.json()).toMatchObject({
      error: { code: 'IDEMPOTENCY_KEY_INVALID' },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/audio/transcriptions',
      headers: {
        ...session.headers,
        'content-type': audio.contentType,
        'idempotency-key': '00000000-0000-4000-8000-000000000201',
      },
      payload: audio.body,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ text: 'Распознанный текст' });
    expect(client.uploads).toHaveLength(1);
    expect(client.uploads[0]).toMatchObject({ name: 'voice.wav', mimeType: 'audio/wav' });

    const replay = await app.inject({
      method: 'POST',
      url: '/api/audio/transcriptions',
      headers: {
        ...session.headers,
        'content-type': audio.contentType,
        'idempotency-key': '00000000-0000-4000-8000-000000000201',
      },
      payload: audio.body,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ text: 'Распознанный текст' });
    expect(client.uploads).toHaveLength(1);

    const changedAudio = multipartFile('voice.wav', 'audio/wav', voiceWav(3_000));
    const conflict = await app.inject({
      method: 'POST',
      url: '/api/audio/transcriptions',
      headers: {
        ...session.headers,
        'content-type': changedAudio.contentType,
        'idempotency-key': '00000000-0000-4000-8000-000000000201',
      },
      payload: changedAudio.body,
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });

    const capabilities = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: { cookie: session.cookie },
    });
    expect(capabilities.statusCode).toBe(200);
    expect(capabilities.json()).toMatchObject({
      transcription: {
        available: true,
        model: 'onnx-community/whisper-base',
        maxBytes: 10 * 1_024 * 1_024,
        maxDurationSeconds: 120,
      },
    });
  });

  it('fails closed without a configured transcription client', async () => {
    const { app } = await fixture();
    const session = await login(app);
    const capabilities = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: { cookie: session.cookie },
    });
    expect(capabilities.json()).toMatchObject({ transcription: { available: false } });
    const audio = multipartFile('voice.wav', 'audio/wav', voiceWav());
    const response = await app.inject({
      method: 'POST',
      url: '/api/audio/transcriptions',
      headers: { ...session.headers, 'content-type': audio.contentType },
      payload: audio.body,
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: 'TRANSCRIPTION_UNAVAILABLE' } });
  });

  it('rate-limits transcription calls per session and globally bounds concurrency', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blockingClient: AudioTranscriptionClient = {
      async transcribe() {
        entered();
        await gate;
        return 'done';
      },
    };
    const { app } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      blockingClient,
    );
    const session = await login(app);
    const audio = multipartFile('voice.wav', 'audio/wav', voiceWav());
    let requestIndex = 0;
    const request = () => {
      requestIndex += 1;
      const key = `00000000-0000-4000-8000-${String(requestIndex).padStart(12, '0')}`;
      return app.inject({
        method: 'POST',
        url: '/api/audio/transcriptions',
        headers: {
          ...session.headers,
          'content-type': audio.contentType,
          'idempotency-key': key,
        },
        payload: audio.body,
      });
    };
    const first = request();
    await started;
    const concurrent = await request();
    expect(concurrent.statusCode).toBe(429);
    expect(concurrent.json()).toMatchObject({ error: { code: 'TRANSCRIPTION_BUSY' } });
    release();
    expect((await first).statusCode).toBe(200);

    const client = new FakeAudioTranscriptionClient();
    const { app: rateLimitedApp } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      client,
    );
    const rateSession = await login(rateLimitedApp);
    for (let index = 0; index < 10; index += 1) {
      const allowed = await rateLimitedApp.inject({
        method: 'POST',
        url: '/api/audio/transcriptions',
        headers: {
          ...rateSession.headers,
          'content-type': audio.contentType,
          'idempotency-key': `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        },
        payload: audio.body,
      });
      expect(allowed.statusCode).toBe(200);
    }
    const limited = await rateLimitedApp.inject({
      method: 'POST',
      url: '/api/audio/transcriptions',
      headers: {
        ...rateSession.headers,
        'content-type': audio.contentType,
        'idempotency-key': '10000000-0000-4000-8000-000000000010',
      },
      payload: audio.body,
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { code: 'TRANSCRIPTION_RATE_LIMITED' } });
    expect(client.uploads).toHaveLength(10);
  });

  it('uploads, downloads, lists and deletes a signature-checked attachment without exposing local paths', async () => {
    const { app, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const png = multipartFile(
      'diagram.png',
      'image/png',
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]),
    );
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/attachments`,
      headers: { ...session.headers, 'content-type': png.contentType },
      payload: png.body,
    });
    expect(uploaded.statusCode).toBe(201);
    const attachment = uploaded.json<{ data: Attachment }>().data;
    expect(attachment).toMatchObject({
      name: 'diagram.png',
      mediaType: 'image/png',
      kind: 'image',
      sizeBytes: 12,
      threadId,
    });
    expect(Object.keys(attachment).sort()).toEqual([
      'createdAt',
      'id',
      'kind',
      'mediaType',
      'name',
      'sizeBytes',
      'threadId',
      'url',
    ]);

    const listed = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/attachments`,
      headers: { cookie: session.cookie },
    });
    expect(listed.json()).toEqual({ data: [attachment] });
    const downloaded = await app.inject({
      method: 'GET',
      url: attachment.url,
      headers: { cookie: session.cookie },
    });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.rawPayload).toEqual(
      png.body.subarray(
        png.body.indexOf(Buffer.from('\r\n\r\n')) + 4,
        png.body.lastIndexOf(Buffer.from('\r\n--')),
      ),
    );
    expect(downloaded.headers['x-content-type-options']).toBe('nosniff');

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${threadId}/attachments/${attachment.id}`,
      headers: session.headers,
    });
    expect(deleted.statusCode).toBe(204);
  });

  it('downloads generated project files without allowing traversal outside the selected project', async () => {
    const { app, projectPath, root } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const reports = path.join(projectPath, 'reports');
    await mkdir(reports);
    const generatedFile = path.join(reports, 'итоговый аудит.md');
    await writeFile(generatedFile, '# Готово\n', 'utf8');
    await writeFile(path.join(root, 'outside.md'), 'outside', 'utf8');
    await symlink(path.join(root, 'outside.md'), path.join(projectPath, 'outside-link.md'), 'file');

    const url = `/api/threads/${threadId}/project-files/download?path=${encodeURIComponent('reports/итоговый аудит.md')}`;
    const unauthenticated = await app.inject({ method: 'GET', url });
    expect(unauthenticated.statusCode).toBe(401);

    const unauthenticatedHead = await app.inject({ method: 'HEAD', url });
    expect(unauthenticatedHead.statusCode).toBe(401);

    const available = await app.inject({
      method: 'HEAD',
      url,
      headers: { cookie: session.cookie },
    });
    expect(available.statusCode).toBe(200);
    expect(available.rawPayload).toHaveLength(0);
    expect(available.headers['content-type']).toBe('application/octet-stream');
    expect(available.headers['content-length']).toBe(String(Buffer.byteLength('# Готово\n')));
    expect(available.headers['content-disposition']).toContain(
      "filename*=UTF-8''%D0%B8%D1%82%D0%BE%D0%B3%D0%BE%D0%B2%D1%8B%D0%B9%20%D0%B0%D1%83%D0%B4%D0%B8%D1%82.md",
    );
    expect(available.headers['x-content-type-options']).toBe('nosniff');
    expect(available.headers['cache-control']).toBe('private, no-store');

    const downloaded = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: session.cookie },
    });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.body).toBe('# Готово\n');
    expect(downloaded.headers['content-type']).toBe('application/octet-stream');
    expect(downloaded.headers['content-disposition']).toContain(
      "filename*=UTF-8''%D0%B8%D1%82%D0%BE%D0%B3%D0%BE%D0%B2%D1%8B%D0%B9%20%D0%B0%D1%83%D0%B4%D0%B8%D1%82.md",
    );
    expect(downloaded.headers['x-content-type-options']).toBe('nosniff');
    expect(downloaded.headers['cache-control']).toBe('private, no-store');

    const missing = await app.inject({
      method: 'HEAD',
      url: `/api/threads/${threadId}/project-files/download?path=reports%2Fmissing.md`,
      headers: { cookie: session.cookie },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: 'PROJECT_FILE_NOT_FOUND' } });
    expect(missing.body).not.toContain(projectPath);

    for (const method of ['GET', 'HEAD'] as const) {
      const traversal = await app.inject({
        method,
        url: `/api/threads/${threadId}/project-files/download?path=${encodeURIComponent('../outside.md')}`,
        headers: { cookie: session.cookie },
      });
      expect(traversal.statusCode).toBe(404);
      expect(traversal.json()).toMatchObject({ error: { code: 'PROJECT_FILE_NOT_FOUND' } });
      expect(traversal.body).not.toContain(root);

      const symlinkEscape = await app.inject({
        method,
        url: `/api/threads/${threadId}/project-files/download?path=outside-link.md`,
        headers: { cookie: session.cookie },
      });
      expect(symlinkEscape.statusCode).toBe(404);
      expect(symlinkEscape.json()).toMatchObject({
        error: { code: 'PROJECT_FILE_NOT_FOUND' },
      });
      expect(symlinkEscape.body).not.toContain(root);

      const absolute = await app.inject({
        method,
        url: `/api/threads/${threadId}/project-files/download?path=${encodeURIComponent(path.join(root, 'outside.md'))}`,
        headers: { cookie: session.cookie },
      });
      expect(absolute.statusCode).toBe(400);
      expect(absolute.json()).toMatchObject({ error: { code: 'PROJECT_FILE_PATH_INVALID' } });
      expect(absolute.body).not.toContain(root);
    }

    await unlink(generatedFile);
    const removedAfterHead = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: session.cookie },
    });
    expect(removedAfterHead.statusCode).toBe(404);
    expect(removedAfterHead.json()).toMatchObject({
      error: { code: 'PROJECT_FILE_NOT_FOUND' },
    });
  });

  it('rejects a parent-directory swap after project file validation', async () => {
    let beforeOpenCalls = 0;
    let outsideDirectory = '';
    const { app, projectPath, root } = await fixture(
      2,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async (canonicalPath) => {
        beforeOpenCalls += 1;
        const reports = path.dirname(canonicalPath);
        await rename(reports, `${reports}.original`);
        await symlink(outsideDirectory, reports, process.platform === 'win32' ? 'junction' : 'dir');
      },
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const reports = path.join(projectPath, 'reports');
    outsideDirectory = path.join(root, 'outside-reports');
    await mkdir(reports);
    await mkdir(outsideDirectory);
    const generatedFile = path.join(reports, 'report.md');
    const outsideFile = path.join(outsideDirectory, 'report.md');
    await writeFile(generatedFile, 'safe project file', 'utf8');
    await writeFile(outsideFile, 'outside secret', 'utf8');
    const url = `/api/threads/${threadId}/project-files/download?path=reports%2Freport.md`;

    const available = await app.inject({
      method: 'HEAD',
      url,
      headers: { cookie: session.cookie },
    });
    expect(available.statusCode).toBe(200);
    expect(beforeOpenCalls).toBe(0);

    const downloaded = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: session.cookie },
    });
    expect(beforeOpenCalls).toBe(1);
    expect(downloaded.statusCode).toBe(404);
    expect(downloaded.body).not.toContain('outside secret');
    expect(downloaded.body).not.toContain(outsideFile);
    expect(downloaded.json()).toMatchObject({ error: { code: 'PROJECT_FILE_NOT_FOUND' } });
  });

  it('closes a project file handle exactly once when its stream is destroyed before reading', async () => {
    const handle = {
      read: vi.fn(),
      close: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof projectFileReadStream>[0];
    const stream = projectFileReadStream(handle, 128);
    const closed = new Promise<void>((resolve) => stream.once('close', resolve));

    stream.destroy();
    stream.destroy();
    await closed;

    expect(handle.read).not.toHaveBeenCalled();
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('closes an empty project file handle without attempting a read', async () => {
    const handle = {
      read: vi.fn(),
      close: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof projectFileReadStream>[0];
    const stream = projectFileReadStream(handle, 0);
    const closed = new Promise<void>((resolve) => stream.once('close', resolve));

    stream.resume();
    await closed;

    expect(handle.read).not.toHaveBeenCalled();
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('keeps attachment metadata retryable when filesystem deletion fails', async () => {
    const { app, repository, attachmentStore, projectPath } = await fixture(
      2,
      undefined,
      (root) => new FailingRemoveAttachmentStore(root),
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const upload = multipartFile('retry.txt', 'text/plain', Buffer.from('keep me'));
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/attachments`,
      headers: { ...session.headers, 'content-type': upload.contentType },
      payload: upload.body,
    });
    const attachment = uploaded.json<{ data: Attachment }>().data;
    const failed = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${threadId}/attachments/${attachment.id}`,
      headers: session.headers,
    });
    expect(failed.statusCode).toBe(500);
    expect(repository.getAttachment(attachment.id)?.turnId).toBeNull();
    (attachmentStore as FailingRemoveAttachmentStore).failRemove = false;
    const retried = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${threadId}/attachments/${attachment.id}`,
      headers: session.headers,
    });
    expect(retried.statusCode).toBe(204);
    expect(repository.getAttachment(attachment.id)).toBeUndefined();
  });

  it('passes images as localImage and files as private server text while journaling safe metadata only', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const uploads = [
      multipartFile('picture.png', 'image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])),
      multipartFile('notes.txt', 'text/plain', Buffer.from('hello attachment')),
    ];
    const attachments: Attachment[] = [];
    for (const upload of uploads) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/threads/${threadId}/attachments`,
        headers: { ...session.headers, 'content-type': upload.contentType },
        payload: upload.body,
      });
      expect(response.statusCode).toBe(201);
      attachments.push(response.json<{ data: Attachment }>().data);
    }
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: '',
        attachmentIds: attachments.map((attachment) => attachment.id),
        idempotencyKey: '00000000-0000-4000-8000-000000000099',
      },
    });
    expect(turn.statusCode).toBe(202);
    const request = [...appServer.requests]
      .reverse()
      .find((entry) => entry.method === 'turn/start')!;
    const input = (request.params as { input: Record<string, unknown>[] }).input;
    const localImage = input.find((item) => item.type === 'localImage')!;
    expect(String(localImage.path)).toContain(attachments[0]!.id);
    const privateText = String(input.find((item) => item.type === 'text')?.text);
    expect(privateText).toContain('notes.txt:');
    expect(privateText).toContain(attachments[1]!.id);
    const userEvent = repository
      .listEvents(threadId, 0)
      .reverse()
      .find((event) => event.kind === 'user-message')!;
    expect(userEvent.payload).toEqual({ text: '', attachments });
    expect(JSON.stringify(userEvent)).not.toContain(String(localImage.path));

    appServer.emit({
      method: 'item/completed',
      params: {
        threadId,
        turnId: 'turn-1',
        item: { type: 'userMessage', content: [{ type: 'localImage', path: localImage.path }] },
      },
    });
    expect(repository.listEvents(threadId, 0).filter((event) => event.kind === 'tool')).toEqual([]);
    const privatePath = String(localImage.path);
    const split = Math.floor(privatePath.length / 2);
    for (const delta of [`read ${privatePath.slice(0, split)}`, privatePath.slice(split)]) {
      appServer.emit({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId: 'turn-1', delta },
      });
    }
    for (const delta of [privatePath.slice(0, split), privatePath.slice(split)]) {
      appServer.emit({
        method: 'item/commandExecution/outputDelta',
        params: { threadId, turnId: 'turn-1', delta },
      });
    }
    expect(repository.listEvents(threadId, 0).filter((event) => event.phase === 'delta')).toEqual(
      [],
    );
    expect(
      repository.listEvents(threadId, 0).filter((event) => event.kind === 'agent-message'),
    ).toEqual([]);
    appServer.emit({
      method: 'item/completed',
      params: {
        threadId,
        turnId: 'turn-1',
        item: { type: 'agentMessage', phase: 'final_answer', text: `read ${privatePath}` },
      },
    });
    const agentEvent = repository
      .listEvents(threadId, 0)
      .find((event) => event.kind === 'agent-message')!;
    expect(agentEvent.phase).toBe('completed');
    expect(agentEvent.payload.messagePhase).toBe('final_answer');
    expect(JSON.stringify(agentEvent)).not.toContain(privatePath);
    expect(JSON.stringify(agentEvent)).toContain('[attachment-storage]');
    const hydrated = normalizeThreadHistory(
      threadId,
      [
        {
          id: 'turn-history',
          status: 'completed',
          items: [
            {
              type: 'userMessage',
              content: [
                {
                  type: 'text',
                  text: `visible\n\n[Codex Web attachment references (server-local; do not repeat paths):\nsecret.txt: C:\\private\\secret.txt\n]`,
                },
              ],
            },
          ],
        },
      ],
      4_096,
    );
    expect(hydrated.map((event) => event.kind)).toEqual(['user-message', 'turn']);
    expect(hydrated[0]?.payload).toEqual({ text: 'visible' });
    expect(JSON.stringify(hydrated)).not.toContain('C:\\private');
  });

  it('rejects traversal names, spoofed images, cross-thread IDs, duplicates and sent attachment reuse', async () => {
    const { app, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const firstThread = await createThread(app, project.id, session.headers);
    const secondThread = await createThread(app, project.id, session.headers);
    for (const upload of [
      multipartFile('../escape.txt', 'text/plain', Buffer.from('no')),
      multipartFile('fake.png', 'image/png', Buffer.from('not an image')),
      multipartFile('archive.zip', 'application/zip', Buffer.from('PK')),
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/threads/${firstThread}/attachments`,
        headers: { ...session.headers, 'content-type': upload.contentType },
        payload: upload.body,
      });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(response.statusCode).toBeLessThan(500);
    }
    const text = multipartFile('safe.txt', 'text/plain', Buffer.from('safe'));
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThread}/attachments`,
      headers: { ...session.headers, 'content-type': text.contentType },
      payload: text.body,
    });
    const attachment = uploaded.json<{ data: Attachment }>().data;
    const basePayload = { text: 'inspect', idempotencyKey: '00000000-0000-4000-8000-000000000101' };
    const crossThread = await app.inject({
      method: 'POST',
      url: `/api/threads/${secondThread}/turns`,
      headers: session.headers,
      payload: { ...basePayload, attachmentIds: [attachment.id] },
    });
    expect(crossThread.statusCode).toBe(400);
    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThread}/turns`,
      headers: session.headers,
      payload: { ...basePayload, attachmentIds: [attachment.id, attachment.id] },
    });
    expect(duplicate.statusCode).toBe(400);
    const sent = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThread}/turns`,
      headers: session.headers,
      payload: { ...basePayload, attachmentIds: [attachment.id] },
    });
    expect(sent.statusCode).toBe(202);
    const replayed = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThread}/turns`,
      headers: session.headers,
      payload: { ...basePayload, attachmentIds: [attachment.id] },
    });
    expect(replayed.statusCode).toBe(200);
    expect(replayed.json()).toEqual(sent.json());
    const reused = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThread}/turns`,
      headers: session.headers,
      payload: {
        ...basePayload,
        idempotencyKey: '00000000-0000-4000-8000-000000000102',
        attachmentIds: [attachment.id],
      },
    });
    expect(reused.statusCode).toBe(409);
  });

  it('steers an active turn with attachment-only input and journals public metadata', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const attachments: Attachment[] = [];
    for (const upload of [
      multipartFile('active.png', 'image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])),
      multipartFile('context.txt', 'text/plain', Buffer.from('additional context')),
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/threads/${threadId}/attachments`,
        headers: { ...session.headers, 'content-type': upload.contentType },
        payload: upload.body,
      });
      expect(response.statusCode).toBe(201);
      attachments.push(response.json<{ data: Attachment }>().data);
    }
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-active', status: 'inProgress', items: [] } },
    });

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/steer`,
      headers: session.headers,
      payload: {
        text: '',
        attachmentIds: attachments.map((attachment) => attachment.id),
        expectedTurnId: 'turn-active',
      },
    });

    expect(response.statusCode).toBe(202);
    const request = [...appServer.requests]
      .reverse()
      .find((entry) => entry.method === 'turn/steer')!;
    const input = (request.params as { input: Record<string, unknown>[] }).input;
    expect(String(input.find((item) => item.type === 'text')?.text)).toContain('context.txt:');
    const localImage = input.find((item) => item.type === 'localImage')!;
    expect(String(localImage.path)).toContain(attachments[0]!.id);
    expect(repository.getAttachment(attachments[0]!.id)?.turnId).toBe('turn-active');
    expect(repository.getAttachment(attachments[1]!.id)?.turnId).toBe('turn-active');
    const event = repository.listEvents(threadId, 0).at(-1)!;
    expect(event).toMatchObject({
      turnId: 'turn-active',
      kind: 'user-message',
      phase: 'completed',
      payload: { text: '', attachments },
    });
    expect(JSON.stringify(event)).not.toContain(String(localImage.path));
  });

  it('rejects duplicate, cross-thread and already-bound steer attachments', async () => {
    const { app, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const firstThread = await createThread(app, project.id, session.headers);
    const secondThread = await createThread(app, project.id, session.headers);
    const upload = multipartFile('steer.txt', 'text/plain', Buffer.from('active context'));
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThread}/attachments`,
      headers: { ...session.headers, 'content-type': upload.contentType },
      payload: upload.body,
    });
    const attachment = uploaded.json<{ data: Attachment }>().data;
    const payload = {
      text: 'continue',
      expectedTurnId: 'turn-active',
      attachmentIds: [attachment.id],
    };
    const crossThread = await app.inject({
      method: 'POST',
      url: `/api/threads/${secondThread}/steer`,
      headers: session.headers,
      payload,
    });
    expect(crossThread.statusCode).toBe(400);
    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThread}/steer`,
      headers: session.headers,
      payload: { ...payload, attachmentIds: [attachment.id, attachment.id] },
    });
    expect(duplicate.statusCode).toBe(400);
    const sent = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThread}/steer`,
      headers: session.headers,
      payload,
    });
    expect(sent.statusCode).toBe(202);
    const reused = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThread}/steer`,
      headers: session.headers,
      payload,
    });
    expect(reused.statusCode).toBe(409);
    expect(reused.json()).toMatchObject({ error: { code: 'ATTACHMENT_ALREADY_SENT' } });
  });

  it('releases rejected steer attachments but preserves ambiguous claims', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const uploadAttachment = async (name: string): Promise<Attachment> => {
      const upload = multipartFile(name, 'text/plain', Buffer.from(name));
      const response = await app.inject({
        method: 'POST',
        url: `/api/threads/${threadId}/attachments`,
        headers: { ...session.headers, 'content-type': upload.contentType },
        payload: upload.body,
      });
      expect(response.statusCode).toBe(201);
      return response.json<{ data: Attachment }>().data;
    };
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-active', status: 'inProgress', items: [] } },
    });

    const unavailableAttachment = await uploadAttachment('unavailable.txt');
    appServer.failSteerWith = new Error('APP_SERVER_UNAVAILABLE');
    const unavailable = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/steer`,
      headers: session.headers,
      payload: {
        text: 'retry later',
        attachmentIds: [unavailableAttachment.id],
        expectedTurnId: 'turn-active',
      },
    });
    expect(unavailable.statusCode).toBeGreaterThanOrEqual(500);
    expect(repository.getAttachment(unavailableAttachment.id)?.turnId).toBeNull();

    const rejectedAttachment = await uploadAttachment('rejected.txt');
    appServer.setThreadStatus(threadId, 'idle');
    appServer.failSteerWith = new Error('APP_SERVER_REQUEST_FAILED');
    const rejected = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/steer`,
      headers: session.headers,
      payload: {
        text: 'rejected context',
        attachmentIds: [rejectedAttachment.id],
        expectedTurnId: 'turn-active',
      },
    });
    expect(rejected.statusCode).toBe(409);
    expect(repository.getAttachment(rejectedAttachment.id)?.turnId).toBeNull();

    const ambiguousAttachment = await uploadAttachment('ambiguous.txt');
    appServer.setThreadStatus(threadId, 'active');
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-active', status: 'inProgress', items: [] } },
    });
    appServer.failSteerWith = new Error('APP_SERVER_REQUEST_TIMEOUT');
    const ambiguous = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/steer`,
      headers: session.headers,
      payload: {
        text: '',
        attachmentIds: [ambiguousAttachment.id],
        expectedTurnId: 'turn-active',
      },
    });
    expect(ambiguous.statusCode).toBe(502);
    expect(repository.getAttachment(ambiguousAttachment.id)?.turnId).toMatch(/^pending:steer:/);
    expect(repository.listEvents(threadId, 0).at(-1)).toMatchObject({
      turnId: 'turn-active',
      kind: 'user-message',
      phase: 'state',
      payload: {
        text: '',
        attachments: [ambiguousAttachment],
        outcomeUnknown: true,
      },
    });
  });

  it('allows inert Office documents but rejects generic zip uploads', async () => {
    const { app, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    for (const [name, mimeType] of [
      ['report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ] as const) {
      const upload = multipartFile(name, mimeType, Buffer.from([0x50, 0x4b, 0x03, 0x04, 1]));
      const response = await app.inject({
        method: 'POST',
        url: `/api/threads/${threadId}/attachments`,
        headers: { ...session.headers, 'content-type': upload.contentType },
        payload: upload.body,
      });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({ data: { name, mediaType: mimeType, kind: 'file' } });
    }
    for (const [name, mediaType] of [
      ['source.ts', 'video/mp2t'],
      ['script.py', 'application/octet-stream'],
      ['notes.md', undefined],
    ] as const) {
      const upload = multipartFile(name, mediaType, Buffer.from('safe source text'));
      const response = await app.inject({
        method: 'POST',
        url: `/api/threads/${threadId}/attachments`,
        headers: { ...session.headers, 'content-type': upload.contentType },
        payload: upload.body,
      });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({
        data: { name, mediaType: name.endsWith('.md') ? 'text/markdown' : 'text/plain' },
      });
    }
    const executable = multipartFile('payload.exe', 'application/octet-stream', Buffer.from('MZ'));
    const rejected = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/attachments`,
      headers: { ...session.headers, 'content-type': executable.contentType },
      payload: executable.body,
    });
    expect(rejected.statusCode).toBe(415);
  });

  it('uses the exact initialized notification and never exposes upstream error details', async () => {
    expect(INITIALIZED_NOTIFICATION).toEqual({ method: 'initialized', params: {} });
    expect(INITIALIZE_PARAMS).toMatchObject({ capabilities: { experimentalApi: true } });
    const { app, appServer } = await fixture();
    const session = await login(app);
    appServer.failNextRequestWith = new Error(
      'failed at /srv/private/customer-project with token sk-secret',
    );
    const response = await app.inject({
      method: 'GET',
      url: '/api/models',
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(500);
    expect(response.body).toBe(
      JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Request failed' } }),
    );
    expect(response.body).not.toContain('/srv/private');
    expect(response.body).not.toContain('sk-secret');
  });

  it('persists project-scoped threads and maps archive/unarchive to app-server', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const started = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(started.statusCode).toBe(201);
    const threadId = started.json<{ data: { id: string } }>().data.id;
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Keep this chat',
        idempotencyKey: '00000000-0000-4000-8000-000000000060',
      },
    });
    expect(turn.statusCode).toBe(202);
    appServer.setThreadStatus(threadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-1', status: 'completed' } },
    });

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/threads/${threadId}/archive`,
          headers: session.headers,
        })
      ).statusCode,
    ).toBe(200);
    const archived = await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=true`,
      headers: { cookie: session.cookie },
    });
    expect(archived.json<{ data: { id: string; archived: boolean }[] }>().data).toEqual([
      expect.objectContaining({ id: threadId, archived: true }),
    ]);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/threads/${threadId}/unarchive`,
          headers: session.headers,
        })
      ).statusCode,
    ).toBe(200);
    expect(appServer.requests.map((item) => item.method)).toContain('thread/archive');
    expect(appServer.requests.map((item) => item.method)).toContain('thread/unarchive');
  });

  it('archives and restores a project without mutating native threads or stored chat state', async () => {
    const { app, appServer, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const activeListThreadId = await createThread(app, project.id, session.headers);
    const archivedListThreadId = await createThread(app, project.id, session.headers);
    repository.setThreadArchived(archivedListThreadId, true);
    repository.appendEvent({
      threadId: activeListThreadId,
      turnId: 'turn-history',
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'preserved history' },
    });
    const nativeArchiveCallsBefore = appServer.requests.filter(
      (request) => request.method === 'thread/archive' || request.method === 'thread/unarchive',
    ).length;

    const missingCsrf = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/archive`,
      headers: { origin: 'https://codex.test', cookie: session.cookie },
    });
    expect(missingCsrf.statusCode).toBe(403);

    const archived = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/archive`,
      headers: session.headers,
    });
    expect(archived.statusCode).toBe(200);
    expect(archived.json()).toMatchObject({ data: { id: project.id, archived: true } });
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/projects',
          headers: { cookie: session.cookie },
        })
      )
        .json<{ data: { id: string }[] }>()
        .data.map((item) => item.id),
    ).not.toContain(project.id);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/projects?archived=true',
          headers: { cookie: session.cookie },
        })
      ).json<{ data: { id: string }[] }>().data,
    ).toEqual([expect.objectContaining({ id: project.id })]);
    expect(repository.getThread(activeListThreadId)?.archived).toBe(false);
    expect(repository.getThread(archivedListThreadId)?.archived).toBe(true);
    expect(repository.listEvents(activeListThreadId, 0)).toContainEqual(
      expect.objectContaining({ turnId: 'turn-history', payload: { text: 'preserved history' } }),
    );
    expect(
      appServer.requests.filter(
        (request) => request.method === 'thread/archive' || request.method === 'thread/unarchive',
      ),
    ).toHaveLength(nativeArchiveCallsBefore);

    const newThread = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(newThread.statusCode).toBe(409);
    expect(newThread.json()).toMatchObject({ error: { code: 'PROJECT_ARCHIVED' } });
    const newTurn = await app.inject({
      method: 'POST',
      url: `/api/threads/${activeListThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'must not resume',
        idempotencyKey: '00000000-0000-4000-8000-000000000201',
      },
    });
    expect(newTurn.statusCode).toBe(409);
    expect(newTurn.json()).toMatchObject({ error: { code: 'PROJECT_ARCHIVED' } });
    const blockedUpload = multipartFile(
      'blocked.txt',
      'text/plain',
      Buffer.from('must not be stored'),
    );
    const newAttachment = await app.inject({
      method: 'POST',
      url: `/api/threads/${activeListThreadId}/attachments`,
      headers: { ...session.headers, 'content-type': blockedUpload.contentType },
      payload: blockedUpload.body,
    });
    expect(newAttachment.statusCode).toBe(409);
    expect(newAttachment.json()).toMatchObject({ error: { code: 'PROJECT_ARCHIVED' } });
    expect(repository.listAttachments(activeListThreadId)).toHaveLength(0);

    const restored = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/unarchive`,
      headers: session.headers,
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({ data: { id: project.id, archived: false } });
    expect(repository.getThread(activeListThreadId)?.archived).toBe(false);
    expect(repository.getThread(archivedListThreadId)?.archived).toBe(true);
    expect(repository.listEvents(activeListThreadId, 0)).toContainEqual(
      expect.objectContaining({ turnId: 'turn-history', payload: { text: 'preserved history' } }),
    );
    const audits = repository.database
      .prepare(
        "SELECT action,outcome FROM audit_events WHERE action IN ('project.archive','project.unarchive') ORDER BY id",
      )
      .all() as unknown as { action: string; outcome: string }[];
    expect(audits).toEqual([
      { action: 'project.archive', outcome: 'succeeded' },
      { action: 'project.unarchive', outcome: 'succeeded' },
    ]);
  });

  it('removes an uploaded file when its project is archived before attachment persistence', async () => {
    let attachmentStore!: BlockingWriteAttachmentStore;
    const { app, projectPath, repository } = await fixture(
      2,
      undefined,
      (root) => (attachmentStore = new BlockingWriteAttachmentStore(root)),
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const upload = multipartFile('race.txt', 'text/plain', Buffer.from('archive wins'));
    const uploading = app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/attachments`,
      headers: { ...session.headers, 'content-type': upload.contentType },
      payload: upload.body,
    });
    const stored = await attachmentStore.written;

    const archived = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/archive`,
      headers: session.headers,
    });
    expect(archived.statusCode).toBe(200);
    attachmentStore.release();

    const response = await uploading;
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'PROJECT_ARCHIVED' } });
    expect(repository.listAttachments(threadId)).toHaveLength(0);
    await expect(
      attachmentStore.read(stored.projectId, stored.threadId, stored.storageName),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      repository.database
        .prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='attachment.upload'")
        .get(),
    ).toEqual({ count: 0 });
  });

  it.each([
    ['active root status', 'active'],
    ['active turn id', 'activeTurnId'],
    ['queued turn', 'queued'],
    ['dispatching turn', 'dispatching'],
    ['unknown turn outcome', 'unknown'],
    ['pending descendant', 'pendingInit'],
    ['running descendant', 'running'],
  ] as const)('rejects project archive with %s', async (_label, state) => {
    const { app, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    if (state === 'active') repository.updateThreadRuntime(threadId, { status: 'active' });
    else if (state === 'activeTurnId')
      repository.updateThreadRuntime(threadId, { activeTurnId: 'turn-active' });
    else if (state === 'pendingInit' || state === 'running')
      repository.upsertSubagent({
        id: `child-${state}`,
        rootThreadId: threadId,
        parentThreadId: threadId,
        agentPath: `/root/child-${state}`,
        nickname: null,
        role: null,
        model: null,
        reasoningEffort: null,
        status: state,
        message: null,
        startedAt: '2026-10-07T00:00:00.000Z',
        lastActivityAt: '2026-10-07T00:00:00.000Z',
        completedAt: null,
      });
    else {
      const idempotencyKey = `00000000-0000-4000-8000-00000000020${state === 'queued' ? '2' : state === 'dispatching' ? '3' : '4'}`;
      const requestHash = `hash-${state}`;
      expect(
        repository.reserveIdempotent(`turn:${threadId}`, idempotencyKey, requestHash),
      ).toMatchObject({
        reserved: true,
      });
      const queued = repository.enqueueTurn({
        threadId,
        idempotencyKey,
        requestHash,
        request: {
          text: state,
          attachmentIds: [],
          approvalPolicy: 'on-request',
          idempotencyKey,
        },
        claimToken: `claim-${state}`,
      }).record;
      if (state !== 'queued') repository.claimQueuedTurn(queued.id);
      if (state === 'unknown') repository.markQueuedTurnUnknown(queued.id, 'OUTCOME_UNKNOWN');
    }

    const response = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/archive`,
      headers: session.headers,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'PROJECT_HAS_ACTIVE_WORK' } });
    expect(repository.getProject(project.id)?.archived).toBe(false);
    const audit = repository.database
      .prepare(
        "SELECT outcome,metadata_json FROM audit_events WHERE action='project.archive' ORDER BY id DESC LIMIT 1",
      )
      .get() as { outcome: string; metadata_json: string };
    expect(audit.outcome).toBe('rejected');
    expect(JSON.parse(audit.metadata_json)).toEqual({
      projectId: project.id,
      reason: 'active_work',
    });
  });

  it('rejects project archive while a thread or turn start is in flight', async () => {
    const { app, appServer, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);

    const threadGate = appServer.blockThreadStarts();
    const startingThread = app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    await threadGate.entered;
    const duringThreadStart = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/archive`,
      headers: session.headers,
    });
    expect(duringThreadStart.statusCode).toBe(409);
    expect(duringThreadStart.json()).toMatchObject({
      error: { code: 'PROJECT_HAS_ACTIVE_WORK' },
    });
    threadGate.release();
    const threadResponse = await startingThread;
    expect(threadResponse.statusCode).toBe(201);
    const threadId = threadResponse.json<{ data: { id: string } }>().data.id;

    const turnGate = appServer.blockTurnStarts();
    const startingTurn = app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'in flight',
        idempotencyKey: '00000000-0000-4000-8000-000000000205',
      },
    });
    await turnGate.entered;
    const duringTurnStart = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/archive`,
      headers: session.headers,
    });
    expect(duringTurnStart.statusCode).toBe(409);
    expect(duringTurnStart.json()).toMatchObject({
      error: { code: 'PROJECT_HAS_ACTIVE_WORK' },
    });
    expect(repository.getProject(project.id)?.archived).toBe(false);
    turnGate.release();
    expect((await startingTurn).statusCode).toBe(202);
  });

  it('does not enqueue a turn after its project is archived during capacity reconciliation', async () => {
    const { app, appServer, projectPath, root, repository } = await fixture(1);
    const session = await login(app);
    const busyProject = await createProject(app, projectPath, session.headers);
    const archivedProjectPath = path.join(root, 'archive-during-reconcile');
    await mkdir(archivedProjectPath, { recursive: true });
    const archivedProject = await createProject(app, archivedProjectPath, session.headers);
    const busyThreadId = await createThread(app, busyProject.id, session.headers);
    const targetThreadId = await createThread(app, archivedProject.id, session.headers);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/threads/${busyThreadId}/turns`,
          headers: session.headers,
          payload: {
            text: 'occupy capacity',
            idempotencyKey: '00000000-0000-4000-8000-000000000206',
          },
        })
      ).statusCode,
    ).toBe(202);

    const readGate = appServer.blockThreadReads();
    const startingTurn = app.inject({
      method: 'POST',
      url: `/api/threads/${targetThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'must not be queued after archive',
        idempotencyKey: '00000000-0000-4000-8000-000000000207',
      },
    });
    await readGate.entered;
    const archived = await app.inject({
      method: 'POST',
      url: `/api/projects/${archivedProject.id}/archive`,
      headers: session.headers,
    });
    expect(archived.statusCode).toBe(200);
    readGate.release();

    const result = await startingTurn;
    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ error: { code: 'PROJECT_ARCHIVED' } });
    expect(repository.listQueuedTurns(targetThreadId)).toHaveLength(0);
    expect(
      appServer.requests.filter(
        (request) =>
          request.method === 'turn/start' &&
          (request.params as { threadId?: string }).threadId === targetThreadId,
      ),
    ).toHaveLength(0);

    const restored = await app.inject({
      method: 'POST',
      url: `/api/projects/${archivedProject.id}/unarchive`,
      headers: session.headers,
    });
    expect(restored.statusCode).toBe(200);
    const retried = await app.inject({
      method: 'POST',
      url: `/api/threads/${targetThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'must not be queued after archive',
        idempotencyKey: '00000000-0000-4000-8000-000000000207',
      },
    });
    expect(retried.statusCode).toBe(202);
    expect(retried.json()).toMatchObject({ data: { status: 'queued' } });
    expect(repository.listQueuedTurns(targetThreadId)).toHaveLength(1);
  });

  it('does not let a stale active-thread list overwrite a concurrent archive', async () => {
    const { app, appServer, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const listGate = appServer.blockThreadLists();

    const staleList = app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    await listGate.entered;

    const archived = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/archive`,
      headers: session.headers,
    });
    expect(archived.statusCode).toBe(200);
    listGate.release();

    const staleResponse = await staleList;
    expect(staleResponse.statusCode).toBe(200);
    expect(staleResponse.json<{ data: { id: string }[] }>().data).not.toContainEqual(
      expect.objectContaining({ id: threadId }),
    );
    expect(repository.getThread(threadId)?.archived).toBe(true);
  });

  it('reconciles an archive whose upstream mutation succeeded but response failed', async () => {
    const { app, appServer, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Persisted before archive',
        idempotencyKey: '00000000-0000-4000-8000-000000000062',
      },
    });
    expect(turn.statusCode).toBe(202);
    appServer.setThreadStatus(threadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-1', status: 'completed' } },
    });
    appServer.failNextArchiveResponseAfterMutation();

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/archive`,
      headers: session.headers,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ data: { archived: boolean } }>().data.archived).toBe(true);
    expect(repository.getThread(threadId)?.archived).toBe(true);
    const [archiveRequest, reconciliationRequest] = appServer.requests.slice(-2);
    expect(archiveRequest?.method).toBe('thread/archive');
    expect(reconciliationRequest?.method).toBe('thread/list');
    expect(reconciliationRequest?.params).toMatchObject({ archived: true });
  });

  it('fails closed and invalidates loaded state when archive reconciliation is incomplete', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.failNextArchiveResponseAndReconciliation();

    const archive = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/archive`,
      headers: session.headers,
    });
    expect(archive.statusCode).toBe(500);

    const sent = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Continue after ambiguous archive',
        idempotencyKey: '00000000-0000-4000-8000-000000000064',
      },
    });

    expect(sent.statusCode).toBe(202);
    const resumeIndex = appServer.requests.findIndex(
      (request) => request.method === 'thread/resume',
    );
    const turnStartIndex = appServer.requests.findIndex(
      (request) => request.method === 'turn/start',
    );
    expect(resumeIndex).toBeGreaterThan(-1);
    expect(turnStartIndex).toBeGreaterThan(resumeIndex);
  });

  it('fails closed when archive reconciliation finds the thread under another cwd', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.setThreadCwd(threadId, `${projectPath}-other`);
    appServer.failNextArchiveResponseAfterMutation();

    const archive = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/archive`,
      headers: session.headers,
    });

    expect(archive.statusCode).toBe(500);
    expect(archive.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Request failed' },
    });
  });

  it('resumes a restored thread before starting its next turn', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);

    const archived = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/archive`,
      headers: session.headers,
    });
    expect(archived.statusCode).toBe(200);
    const restored = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/unarchive`,
      headers: session.headers,
    });
    expect(restored.statusCode).toBe(200);

    const sent = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Continue after restore',
        idempotencyKey: '00000000-0000-4000-8000-000000000063',
      },
    });

    expect(sent.statusCode).toBe(202);
    const resumeIndex = appServer.requests.findIndex(
      (request) => request.method === 'thread/resume',
    );
    const turnStartIndex = appServer.requests.findIndex(
      (request) => request.method === 'turn/start',
    );
    expect(resumeIndex).toBeGreaterThan(-1);
    expect(turnStartIndex).toBeGreaterThan(resumeIndex);
  });

  it('archives an unconfirmed start locally, survives list refresh and restores the same review card without replay', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const { headers } = await login(app);
    const project = await createProject(app, projectPath, headers);
    const id = await createThread(app, project.id, headers);
    const key = '42000000-0000-4000-8000-000000000077';
    const queued = seedUnknownQueuedTurn(repository, id, key);
    const post = (action: string) =>
      app.inject({ method: 'POST', url: '/api/threads/' + id + '/' + action, headers });
    repository.updateThreadRuntime(id, { status: 'active', activeTurnId: 'running' });
    expect((await post('archive')).statusCode).toBe(409);
    expect(repository.getThread(id)?.archived).toBe(false);
    repository.updateThreadRuntime(id, { status: 'idle', activeTurnId: null });
    for (const action of ['archive', 'archive'])
      expect((await post(action)).json()).toMatchObject({ data: { archived: true } });
    const list = (archived: boolean) =>
      app.inject({
        url: '/api/threads?projectId=' + project.id + '&archived=' + String(archived),
        headers,
      });
    expect((await list(false)).json()).toMatchObject({ data: [] });
    expect((await list(true)).json()).toMatchObject({ data: [{ id, archived: true }] });
    expect((await post('unarchive')).json()).toMatchObject({ data: { archived: false } });
    expect(repository.listVisibleQueuedTurns(id)).toEqual([
      expect.objectContaining({ id: queued.id, status: 'unknown', dismissedAt: null }),
    ]);
    expect(repository.getIdempotent('turn:' + id, key)?.state).toBe('unknown');
    expect(
      appServer.requests.filter((r) =>
        ['thread/archive', 'thread/unarchive', 'turn/start', 'turn/interrupt'].includes(r.method),
      ),
    ).toHaveLength(0);
    expect((await post('archive')).statusCode).toBe(200);
    repository.updateThreadRuntime(id, { status: 'active', activeTurnId: 'late' });
    expect(repository.completeQueuedTurn(queued.id, 'late', null)).toBe(true);
    expect((await post('archive')).statusCode).toBe(409);
    expect(appServer.requests.some((r) => r.method === 'thread/archive')).toBe(false);
    expect(repository.getThread(id)?.archived).toBe(false);
  });

  it('archives an empty local chat when Codex has not persisted its thread yet', async () => {
    const { app, appServer, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    repository.appendEvent({
      threadId,
      turnId: null,
      kind: 'thread',
      phase: 'state',
      payload: { status: 'idle' },
    });

    const archived = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/archive`,
      headers: session.headers,
    });
    expect(archived.statusCode).toBe(200);
    expect(archived.json<{ data: { archived: boolean } }>().data.archived).toBe(true);

    appServer.failNextRequestWith = new Error('APP_SERVER_REQUEST_FAILED');
    const restored = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/unarchive`,
      headers: session.headers,
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json<{ data: { archived: boolean } }>().data.archived).toBe(false);
  });

  it('does not hide an upstream archive failure for a chat with history', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Persisted content',
        idempotencyKey: '00000000-0000-4000-8000-000000000061',
      },
    });
    expect(turn.statusCode).toBe(202);
    appServer.setThreadStatus(threadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-1', status: 'completed' } },
    });

    appServer.failNextRequestWith = new Error('APP_SERVER_REQUEST_FAILED');
    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/archive`,
      headers: session.headers,
    });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Request failed' },
    });
  });

  it('imports existing app-server threads for a registered cwd and reports live account auth safely', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const externalId = appServer.addExternalThread(projectPath);
    const secondExternalId = appServer.addExternalThread(projectPath);
    appServer.setThreadListPageSize(1);
    const listed = await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json<{ data: { id: string }[] }>().data).toContainEqual(
      expect.objectContaining({ id: externalId }),
    );
    expect(listed.json<{ data: { id: string }[] }>().data).toContainEqual(
      expect.objectContaining({ id: secondExternalId }),
    );
    const capabilities = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: { cookie: session.cookie },
    });
    expect(capabilities.statusCode).toBe(200);
    expect(capabilities.json()).toMatchObject({
      authenticated: true,
      account: { type: 'chatgpt', email: 'owner@example.test', planType: 'plus' },
      codexVersion: 'codex-cli 0.153.4',
      rateLimits: [
        {
          limitId: 'codex',
          limitName: 'Codex',
          planType: 'plus',
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 },
          secondary: null,
        },
      ],
      usage: {
        summary: { lifetimeTokens: 10_000, currentStreakDays: 2 },
        dailyUsageBuckets: [{ startDate: '2026-09-27', tokens: 500 }],
      },
    });
    expect(capabilities.body).not.toContain('private-account-id');
    expect(capabilities.body).not.toContain('private@example.test');
    expect(capabilities.body).not.toContain('balance');
    expect(capabilities.body).not.toContain('must-not-leak');
    appServer.failAccountStatusReads = true;
    const degraded = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: { cookie: session.cookie },
    });
    expect(degraded.statusCode).toBe(200);
    const degradedBody = degraded.json<{
      authenticated: boolean;
      rateLimits: unknown;
      usage: unknown;
      warnings: string[];
    }>();
    expect(degradedBody).toMatchObject({
      authenticated: true,
      rateLimits: null,
      usage: null,
    });
    expect(degradedBody.warnings).toContain('Codex rate limits are unavailable.');
    expect(degradedBody.warnings).toContain('Codex account usage is unavailable.');
    expect(appServer.requests.find((item) => item.method === 'thread/list')?.params).toMatchObject({
      sourceKinds: ['cli', 'vscode', 'appServer', 'exec'],
    });
    expect(appServer.requests.filter((item) => item.method === 'thread/list')).toHaveLength(2);
  });

  it('stores automatic reset consent per account with versioned compare-and-set', async () => {
    const { app, appServer } = await fixture();
    const session = await login(app);
    const initial = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: { cookie: session.cookie },
    });
    expect(initial.statusCode).toBe(200);
    const accountBinding = initial.json<{ rateLimitReset: { accountBinding: string } }>()
      .rateLimitReset.accountBinding;
    expect(initial.json()).toMatchObject({
      rateLimitReset: {
        supported: true,
        enabled: false,
        availableCount: 0,
        state: 'idle',
        version: 0,
      },
    });

    const enabled = await app.inject({
      method: 'PUT',
      url: '/api/system/rate-limit-reset',
      headers: session.headers,
      payload: { enabled: true, expectedVersion: 0, accountBinding },
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json()).toMatchObject({
      data: { supported: true, enabled: true, version: 1 },
    });
    expect(enabled.body).not.toContain('private-account-id');

    const stale = await app.inject({
      method: 'PUT',
      url: '/api/system/rate-limit-reset',
      headers: session.headers,
      payload: { enabled: false, expectedVersion: 0, accountBinding },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({
      error: {
        code: 'RATE_LIMIT_RESET_VERSION_CONFLICT',
        message: 'RATE_LIMIT_RESET_VERSION_CONFLICT',
      },
    });

    appServer.rateLimitsResponse = {
      ...(appServer.rateLimitsResponse as Record<string, unknown>),
      accountId: 'different-private-account-id',
    };
    const switched = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: { cookie: session.cookie },
    });
    expect(switched.statusCode).toBe(200);
    expect(switched.json()).toMatchObject({
      rateLimitReset: { supported: true, enabled: false, version: 0 },
    });
    expect(switched.body).not.toContain('different-private-account-id');
    const staleAccount = await app.inject({
      method: 'PUT',
      url: '/api/system/rate-limit-reset',
      headers: session.headers,
      payload: { enabled: true, expectedVersion: 0, accountBinding },
    });
    expect(staleAccount.statusCode).toBe(409);
    expect(staleAccount.json<{ error: { code: string } }>().error.code).toBe(
      'RATE_LIMIT_RESET_ACCOUNT_CHANGED',
    );
  });

  it('profile manager keeps historical unknown turns fenced without blocking unrelated enrollment', async () => {
    const { app, appServer, repository } = await fixture(2, ({ repository, projectPath }) => {
      const project = repository.createProject({
        name: 'Demo',
        path: projectPath,
        defaultModel: null,
        defaultReasoningEffort: null,
        defaultPermissionPreset: 'workspace-write',
      });
      const now = new Date().toISOString();
      repository.upsertThread({
        id: 'old-thread',
        projectId: project.id,
        name: null,
        preview: '',
        model: null,
        status: 'idle',
        activeTurnId: null,
        archived: false,
        instructionSources: [],
        createdAt: now,
        updatedAt: now,
      });
      seedUnknownQueuedTurn(repository, 'old-thread', '10000000-0000-4000-8000-000000000001');
    });
    const session = await login(app);
    const operation = vi.fn(async () => {});
    Object.assign(appServer, { profileOperation: operation });
    const save = () =>
      app.inject({
        method: 'POST',
        url: '/api/system/profiles',
        headers: session.headers,
        payload: {
          action: 'save',
          source: createHash('sha256').update('private-account-id').digest('hex'),
          name: 'First',
        },
      });
    expect((await save()).statusCode).toBe(200);
    expect(repository.hasUnknownQueuedTurn('old-thread')).toBe(true);
    seedUnknownQueuedTurn(repository, 'old-thread', '10000000-0000-4000-8000-000000000002');
    expect((await save()).statusCode).toBe(409);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(appServer.requests.some((r) => r.method === 'turn/start')).toBe(false);
  });
  it('profile manager validates identity, session and threshold', async () => {
    const { app, appServer } = await fixture(),
      session = await login(app),
      url = '/api/system/profiles';
    const send = (payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url, headers: session.headers, payload });
    const source = createHash('sha256').update('private-account-id').digest('hex');
    const operation = vi.fn(async () => {});
    Object.assign(appServer, { profileOperation: operation });
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          headers: { cookie: session.cookie },
          payload: { action: 'save', source, name: 'A' },
        })
      ).statusCode,
    ).toBe(403);
    const initial = await app.inject({ method: 'GET', url, headers: session.headers });
    expect(initial.json()).toMatchObject({
      threshold: 10,
      enabled: false,
      profiles: [],
      active: source,
      remaining: 75,
    });
    expect(initial.body).not.toContain('private-account-id');
    for (const threshold of [0, 100, 10.5])
      expect((await send({ action: 'configure', enabled: true, threshold })).statusCode).toBe(400);
    expect((await send({ action: 'save', source: 'a'.repeat(64), name: 'A' })).statusCode).toBe(
      409,
    );
    expect((await send({ action: 'select', source, target: '../file' })).statusCode).toBe(400);
    expect(operation).not.toHaveBeenCalled();
    expect((await send({ action: 'save', source, name: 'A' })).json()).toMatchObject({
      profiles: [{ id: source, name: 'A' }],
    });
    const status = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: session.headers,
    });
    expect(status.json()).toMatchObject({ profileName: 'A' });
    expect(status.body).not.toContain('private-account-id');
    expect(
      (await send({ action: 'configure', enabled: true, threshold: 17 })).json(),
    ).toMatchObject({ enabled: true, threshold: 17 });
  });
  it.each(['manual', 'auto', 'mismatch', 'fallback', 'quota'])(
    'profile manager %s continues only after interrupt and verified target',
    async (mode) => {
      const { app, appServer, repository, projectPath } = await fixture();
      const session = await login(app);
      const project = await createProject(app, projectPath, session.headers);
      const threadId = await createThread(app, project.id, session.headers);
      const source = createHash('sha256').update('private-account-id').digest('hex');
      const target = createHash('sha256').update('second-id').digest('hex');
      const third = createHash('sha256').update('third-id').digest('hex');
      const operation = vi.fn(async () => {
        appServer.generation++;
        appServer.rateLimitsResponse = {
          accountId:
            mode === 'mismatch'
              ? 'wrong'
              : mode === 'fallback' && operation.mock.calls.length === 2
                ? 'private-account-id'
                : mode === 'quota' && operation.mock.calls.length === 2
                  ? 'third-id'
                  : 'second-id',
          ordinaryUsageAllowed: true,
          rateLimits: { primary: { usedPercent: mode === 'fallback' ? 95 : 1 } },
        };
      });
      Object.assign(appServer, { profileOperation: operation });
      repository.saveProfileSettings({
        enabled: ['auto', 'quota', 'fallback'].includes(mode),
        threshold: 10,
        profiles: [
          { id: source, name: 'A' },
          { id: target, name: 'B' },
          ...(mode === 'quota' ? [{ id: third, name: 'C' }] : []),
        ],
      });
      const result = await app.inject({
        method: 'POST',
        url: '/api/threads/' + threadId + '/turns',
        headers: session.headers,
        payload: { text: 'Original', idempotencyKey: '09000000-0000-4000-8000-000000000001' },
      });
      expect(result.statusCode).toBe(202);
      const notify = () =>
        appServer.emit({ method: 'account/rateLimits/updated', params: { rateLimits: {} } });
      const count = (method: string) =>
        appServer.requests.filter((r) => r.method === method).length;
      if (['auto', 'quota', 'fallback'].includes(mode)) {
        notify();
        await new Promise((resolve) => setImmediate(resolve));
        expect(count('turn/interrupt')).toBe(0);
        appServer.rateLimitsResponse = {
          accountId: 'private-account-id',
          ordinaryUsageAllowed: true,
          rateLimits: {
            primary: { usedPercent: 1 },
            secondary: { usedPercent: mode === 'quota' ? 80 : 90 },
          },
        };
        notify();
        notify();
      }
      if (mode === 'quota') {
        appServer.setThreadStatus(threadId, 'idle');
        appServer.emit({
          method: 'turn/completed',
          params: {
            threadId,
            turn: {
              id: 'turn-1',
              status: 'failed',
              error: { codexErrorInfo: 'usageLimitExceeded' },
            },
          },
        });
        await vi.waitFor(() => expect(count('turn/start')).toBe(2));
        expect(count('turn/interrupt')).toBe(0);
        appServer.setThreadStatus(threadId, 'idle');
        appServer.emit({
          method: 'turn/completed',
          params: {
            threadId,
            turn: {
              id: 'turn-2',
              status: 'failed',
              error: { codexErrorInfo: 'usageLimitExceeded' },
            },
          },
        });
        await vi.waitFor(() => expect(count('turn/start')).toBe(3));
        expect(operation).toHaveBeenLastCalledWith({
          action: 'select',
          source: target,
          target: third,
        });
        return;
      }
      const pending =
        mode === 'auto' || mode === 'fallback'
          ? null
          : app
              .inject({
                method: 'POST',
                url: '/api/system/profiles',
                headers: session.headers,
                payload: { action: 'select', source, target },
              })
              .then((r) => r.statusCode);
      await vi.waitFor(() => expect(count('turn/interrupt')).toBe(1));
      expect(operation).not.toHaveBeenCalled();
      appServer.setThreadStatus(threadId, 'idle');
      appServer.emit({
        method: 'turn/completed',
        params: { threadId, turn: { id: 'turn-1', status: 'interrupted' } },
      });
      if (mode === 'mismatch') {
        expect(await pending).toBe(409);
        expect(operation).toHaveBeenCalledTimes(1);
        expect(count('turn/start')).toBe(1);
        expect(repository.listQueuedTurns()).toEqual([]);
        return;
      }
      if (pending) expect(await pending).toBe(200);
      await vi.waitFor(() => expect(count('turn/start')).toBe(2));
      if (mode === 'fallback')
        expect(operation).toHaveBeenLastCalledWith({
          action: 'select',
          source: target,
          target: source,
        });
      else expect(operation).toHaveBeenCalledExactlyOnceWith({ action: 'select', source, target });
      expect(
        appServer.requests.filter((r) => r.method === 'turn/start').at(-1)?.params,
      ).toMatchObject({ threadId });
      expect(repository.listQueuedTurns()).toEqual([]);
    },
  );
  it('blocks a new root turn before Codex can fall back to paid credits', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.rateLimitsResponse = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 1, credits: null },
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 100 },
        credits: { balance: '42', hasCredits: true, unlimited: false },
      },
      rateLimitsByLimitId: null,
    };
    const payload = {
      text: 'Do not spend credits',
      idempotencyKey: '09000000-0000-4000-8000-000000000001',
    };

    const blocked = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload,
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({
      error: {
        code: 'PAID_CREDIT_USAGE_BLOCKED',
        message:
          'Включённый лимит Codex исчерпан. Новая задача не запущена: использование платных кредитов на сервере запрещено.',
      },
    });
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
    expect(
      appServer.requests.filter(
        (request) => request.method === 'account/rateLimitResetCredit/consume',
      ),
    ).toHaveLength(0);

    appServer.rateLimitsResponse = {
      ...(appServer.rateLimitsResponse as Record<string, unknown>),
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 99 },
        credits: { balance: '42', hasCredits: true, unlimited: false },
      },
    };
    const retried = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload,
    });
    expect(retried.statusCode).toBe(202);
    expect(retried.json()).toMatchObject({ data: { status: 'started' } });
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  });

  it('holds an already queued root turn until included usage becomes available again', async () => {
    const { app, appServer, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const firstThreadId = await createThread(app, project.id, session.headers);
    const queuedThreadId = await createThread(app, project.id, session.headers);
    const start = (threadId: string, text: string, idempotencyKey: string) =>
      app.inject({
        method: 'POST',
        url: `/api/threads/${threadId}/turns`,
        headers: session.headers,
        payload: { text, idempotencyKey },
      });
    expect(
      (
        await start(firstThreadId, 'occupy the slot', '09000000-0000-4000-8000-000000000002')
      ).json(),
    ).toMatchObject({ data: { status: 'started' } });
    appServer.rateLimitsResponse = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 1, credits: null },
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 100 },
        credits: { balance: '42', hasCredits: true, unlimited: false },
      },
      rateLimitsByLimitId: null,
    };
    expect(
      (
        await start(queuedThreadId, 'wait without credits', '09000000-0000-4000-8000-000000000003')
      ).json(),
    ).toMatchObject({ data: { status: 'queued' } });
    appServer.setThreadStatus(firstThreadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId: firstThreadId, turn: { id: 'turn-1' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);

    appServer.rateLimitsResponse = {
      ...(appServer.rateLimitsResponse as Record<string, unknown>),
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 0 },
        credits: { balance: '42', hasCredits: true, unlimited: false },
      },
    };
    appServer.emit({ method: 'account/rateLimits/updated', params: { rateLimits: {} } });
    await vi.waitFor(() => {
      expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(
        2,
      );
    });
  });

  it('uses authoritative model-scoped buckets instead of stale legacy or unrelated limits', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.rateLimitsResponse = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      rateLimits: {
        limitId: 'legacy',
        primary: { usedPercent: 100 },
        credits: { balance: '42', hasCredits: true, unlimited: false },
      },
      rateLimitsByLimitId: {
        sol: {
          limitId: 'sol',
          normalModelSlug: 'gpt-6.1-sol',
          primary: { usedPercent: 0 },
          credits: { balance: '42', hasCredits: true, unlimited: false },
        },
        astra: {
          limitId: 'astra',
          normalModelSlug: 'gpt-6-astra',
          primary: { usedPercent: 100 },
          credits: { balance: '42', hasCredits: true, unlimited: false },
        },
      },
    };

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Use the included Sol bucket',
        model: 'gpt-6.1-sol',
        idempotencyKey: '09000000-0000-4000-8000-000000000005',
      },
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ data: { status: 'started' } });
  });

  it('blocks a steer that would extend an active turn through paid credits', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-credit-guard', status: 'inProgress', items: [] } },
    });
    appServer.rateLimitsResponse = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 100 },
        credits: { balance: '42', hasCredits: true, unlimited: false },
      },
      rateLimitsByLimitId: null,
    };

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/steer`,
      headers: session.headers,
      payload: { expectedTurnId: 'turn-credit-guard', text: 'Do more paid work' },
    });
    expect(response.statusCode).toBe(429);
    expect(response.json()).toMatchObject({ error: { code: 'PAID_CREDIT_USAGE_BLOCKED' } });
    expect(appServer.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(0);
  });

  it('checks the active turn model rather than the thread model before steer', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.rateLimitsResponse = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      rateLimits: { limitId: 'generic', primary: { usedPercent: 0 }, credits: null },
      rateLimitsByLimitId: {
        sol: {
          limitId: 'sol',
          normalModelSlug: 'gpt-6.1-sol',
          primary: { usedPercent: 0 },
          credits: { balance: '42', hasCredits: true, unlimited: false },
        },
        astra: {
          limitId: 'astra',
          normalModelSlug: 'gpt-6-astra',
          primary: { usedPercent: 0 },
          credits: { balance: '42', hasCredits: true, unlimited: false },
        },
      },
    };
    const started = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Run on Astra',
        model: 'gpt-6-astra',
        idempotencyKey: '09000000-0000-4000-8000-000000000006',
      },
    });
    const turnId = started.json<{ data: { turnId: string } }>().data.turnId;
    appServer.rateLimitsResponse = {
      ...(appServer.rateLimitsResponse as Record<string, unknown>),
      rateLimitsByLimitId: {
        sol: {
          limitId: 'sol',
          normalModelSlug: 'gpt-6.1-sol',
          primary: { usedPercent: 0 },
          credits: { balance: '42', hasCredits: true, unlimited: false },
        },
        astra: {
          limitId: 'astra',
          normalModelSlug: 'gpt-6-astra',
          primary: { usedPercent: 100 },
          credits: { balance: '42', hasCredits: true, unlimited: false },
        },
      },
    };

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/steer`,
      headers: session.headers,
      payload: { expectedTurnId: turnId, text: 'Continue Astra work' },
    });
    expect(response.statusCode).toBe(429);
    expect(response.json()).toMatchObject({ error: { code: 'PAID_CREDIT_USAGE_BLOCKED' } });
    expect(appServer.requests.filter((request) => request.method === 'turn/steer')).toHaveLength(0);
  });

  it('fails closed across all buckets when the selected model cannot be mapped', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.rateLimitsResponse = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      rateLimits: { limitId: 'legacy', primary: { usedPercent: 0 }, credits: null },
      rateLimitsByLimitId: {
        generic: { limitId: 'generic', primary: { usedPercent: 0 }, credits: null },
        scoped: {
          limitId: 'scoped',
          normalModelSlug: 'gpt-6-astra',
          primary: { usedPercent: 100 },
          credits: { balance: '42', hasCredits: true, unlimited: false },
        },
      },
    };

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Unknown alias must not bypass the guard',
        model: 'gpt-unknown-alias',
        idempotencyKey: '09000000-0000-4000-8000-000000000007',
      },
    });
    expect(response.statusCode).toBe(429);
    expect(response.json()).toMatchObject({ error: { code: 'PAID_CREDIT_USAGE_BLOCKED' } });
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
  });

  it('fails closed without consuming the idempotency key when credit safety cannot be read', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const payload = {
      text: 'Wait for a safe usage read',
      idempotencyKey: '09000000-0000-4000-8000-000000000004',
    };
    appServer.rateLimitsResponse = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: null,
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      rateLimits: { limitId: 'codex', primary: { usedPercent: 100 }, credits: null },
      rateLimitsByLimitId: null,
    };

    const unavailable = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload,
    });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toMatchObject({
      error: { code: 'CREDIT_USAGE_POLICY_UNAVAILABLE' },
    });
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);

    appServer.rateLimitsResponse = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      rateLimits: { limitId: 'codex', primary: { usedPercent: 25 }, credits: null },
      rateLimitsByLimitId: null,
    };
    const retried = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload,
    });
    expect(retried.statusCode).toBe(202);
    expect(retried.json()).toMatchObject({ data: { status: 'started' } });
  });

  it('persists an account-bound quota continuation across restart and discards it while opt-in is off', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-web-rate-limit-reset-'));
    const databasePath = path.join(temp, 'codex-web.sqlite3');
    const first = new SqliteRepository(databasePath, 1_000);
    const project = first.createProject({
      name: 'Demo',
      path: path.join(temp, 'demo'),
      defaultModel: 'gpt-6.1-sol',
      defaultReasoningEffort: 'high',
      defaultPermissionPreset: 'workspace-write',
    });
    const now = new Date().toISOString();
    first.upsertThread({
      id: 'thread-rate-limit',
      projectId: project.id,
      name: null,
      preview: '',
      model: null,
      status: 'idle',
      activeTurnId: null,
      archived: false,
      instructionSources: [],
      createdAt: now,
      updatedAt: now,
    });
    const accountFingerprint = createHash('sha256').update('private-account-id').digest('hex');
    first.recordTurnExecutionIntent(
      'turn-rate-limit',
      'thread-rate-limit',
      {
        text: 'Original task',
        attachmentIds: [],
        model: 'gpt-6.1-sol',
        reasoningEffort: 'high',
        permissionPreset: 'workspace-write',
        approvalPolicy: 'on-request',
        idempotencyKey: '00000000-0000-4000-8000-000000000071',
      },
      accountFingerprint,
    );
    expect(
      first.enqueueRateLimitContinuation({
        threadId: 'thread-rate-limit',
        originTurnId: 'turn-rate-limit',
        text: 'Continue safely.',
      })?.created,
    ).toBe(true);
    expect(first.hasBlockedRateLimitContinuations()).toBe(true);
    first.close();

    const restarted = new SqliteRepository(databasePath, 1_000);
    expect(restarted.hasBlockedRateLimitContinuations()).toBe(true);
    expect(restarted.discardBlockedRateLimitContinuations(accountFingerprint)).toBe(1);
    expect(restarted.hasBlockedRateLimitContinuations()).toBe(false);
    expect(restarted.listQueuedTurns()).toEqual([]);
    restarted.close();
  });

  it('consumes one earned reset and releases one deduplicated continuation after authoritative recovery', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const blockedLimits = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: false,
      rateLimitResetCredits: {
        availableCount: 1,
        credits: [
          {
            id: 'private-credit-id',
            resetType: 'codexRateLimits',
            status: 'available',
            grantedAt: 1_700_000_000,
            expiresAt: null,
          },
        ],
      },
      rateLimits: {
        limitId: 'codex',
        rateLimitReachedType: 'rate_limit_reached',
        primary: { usedPercent: 100 },
      },
      rateLimitsByLimitId: null,
    };
    appServer.rateLimitsResponse = blockedLimits;
    appServer.afterResetRateLimitsResponse = {
      ...blockedLimits,
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      rateLimits: { limitId: 'codex', rateLimitReachedType: null, primary: { usedPercent: 0 } },
    };
    const accountBinding = (
      await app.inject({
        method: 'GET',
        url: '/api/system/capabilities',
        headers: { cookie: session.cookie },
      })
    ).json<{ rateLimitReset: { accountBinding: string } }>().rateLimitReset.accountBinding;
    const enabled = await app.inject({
      method: 'PUT',
      url: '/api/system/rate-limit-reset',
      headers: session.headers,
      payload: { enabled: true, expectedVersion: 0, accountBinding },
    });
    expect(enabled.statusCode).toBe(200);
    repository.recordTurnExecutionIntent(
      'failed-limit-turn',
      threadId,
      {
        text: 'Finish the original task',
        attachmentIds: [],
        model: 'gpt-6.1-sol',
        reasoningEffort: 'high',
        permissionPreset: 'workspace-write',
        approvalPolicy: 'on-request',
        idempotencyKey: '00000000-0000-4000-8000-000000000072',
      },
      createHash('sha256').update('private-account-id').digest('hex'),
    );
    const failed = {
      method: 'turn/completed' as const,
      params: {
        threadId,
        turn: {
          id: 'failed-limit-turn',
          status: 'failed',
          error: { codexErrorInfo: 'usageLimitExceeded' },
        },
      },
    };
    appServer.emit(failed);
    appServer.emit(failed);

    await vi.waitFor(() => {
      expect(
        appServer.requests.filter(
          (request) => request.method === 'account/rateLimitResetCredit/consume',
        ),
      ).toHaveLength(1);
      expect(
        appServer.requests.filter(
          (request) =>
            request.method === 'turn/start' &&
            JSON.stringify(request.params).includes('Продолжи незавершённую работу'),
        ),
      ).toHaveLength(1);
    });
    expect(repository.listQueuedTurns()).toEqual([]);
    const capabilities = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: { cookie: session.cookie },
    });
    expect(capabilities.json()).toMatchObject({
      rateLimitReset: {
        enabled: true,
        state: 'idle',
        availableCount: 0,
        lastOutcome: 'reset',
        resumedTaskCount: 1,
      },
    });
    expect(capabilities.body).not.toContain('private-credit-id');
  });

  it('finishes an issued reset with the same key when the preference is disabled in flight', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const blockedLimits = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: false,
      rateLimitResetCredits: { availableCount: 1, credits: null },
      rateLimits: {
        limitId: 'codex',
        rateLimitReachedType: 'rate_limit_reached',
        primary: { usedPercent: 100 },
      },
      rateLimitsByLimitId: null,
    };
    appServer.rateLimitsResponse = blockedLimits;
    appServer.afterResetRateLimitsResponse = {
      ...blockedLimits,
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      rateLimits: { limitId: 'codex', rateLimitReachedType: null, primary: { usedPercent: 0 } },
    };
    const accountBinding = (
      await app.inject({
        method: 'GET',
        url: '/api/system/capabilities',
        headers: { cookie: session.cookie },
      })
    ).json<{ rateLimitReset: { accountBinding: string } }>().rateLimitReset.accountBinding;
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/system/rate-limit-reset',
          headers: session.headers,
          payload: { enabled: true, expectedVersion: 0, accountBinding },
        })
      ).statusCode,
    ).toBe(200);
    repository.recordTurnExecutionIntent(
      'failed-inflight-reset',
      threadId,
      {
        text: 'Finish safely',
        attachmentIds: [],
        approvalPolicy: 'on-request',
        idempotencyKey: '00000000-0000-4000-8000-000000000073',
      },
      createHash('sha256').update('private-account-id').digest('hex'),
    );
    const consume = appServer.blockResetCreditConsume();
    appServer.emit({
      method: 'turn/completed',
      params: {
        threadId,
        turn: {
          id: 'failed-inflight-reset',
          status: 'failed',
          error: { codexErrorInfo: 'rateLimitExceeded' },
        },
      },
    });
    await consume.entered;

    const loginDuringRecovery = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(loginDuringRecovery.statusCode).toBe(409);
    expect(loginDuringRecovery.json()).toMatchObject({
      error: { code: 'CODEX_ACCOUNT_LOGIN_BUSY' },
    });

    const disabled = await app.inject({
      method: 'PUT',
      url: '/api/system/rate-limit-reset',
      headers: session.headers,
      payload: { enabled: false, expectedVersion: 1, accountBinding },
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toMatchObject({ data: { enabled: false, version: 2 } });
    consume.release();

    await vi.waitFor(() => {
      expect(
        appServer.requests.filter(
          (request) => request.method === 'account/rateLimitResetCredit/consume',
        ),
      ).toHaveLength(1);
      expect(
        appServer.requests.filter(
          (request) =>
            request.method === 'turn/start' &&
            JSON.stringify(request.params).includes('Продолжи незавершённую работу'),
        ),
      ).toHaveLength(1);
    });
    expect(repository.hasBlockedRateLimitContinuations()).toBe(false);
  });

  it('reconstructs a missed quota completion before releasing capacity', async () => {
    const { app, appServer, repository, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const firstThreadId = await createThread(app, project.id, session.headers);
    const secondThreadId = await createThread(app, project.id, session.headers);
    const blockedLimits = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: false,
      rateLimitResetCredits: { availableCount: 1, credits: null },
      rateLimits: {
        limitId: 'codex',
        rateLimitReachedType: 'rate_limit_reached',
        primary: { usedPercent: 100 },
      },
      rateLimitsByLimitId: null,
    };
    appServer.rateLimitsResponse = blockedLimits;
    appServer.afterResetRateLimitsResponse = {
      ...blockedLimits,
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      rateLimits: { limitId: 'codex', rateLimitReachedType: null, primary: { usedPercent: 0 } },
    };
    const accountBinding = (
      await app.inject({
        method: 'GET',
        url: '/api/system/capabilities',
        headers: { cookie: session.cookie },
      })
    ).json<{ rateLimitReset: { accountBinding: string } }>().rateLimitReset.accountBinding;
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/system/rate-limit-reset',
          headers: session.headers,
          payload: { enabled: true, expectedVersion: 0, accountBinding },
        })
      ).statusCode,
    ).toBe(200);
    const started = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Long task interrupted by quota',
        idempotencyKey: '00000000-0000-4000-8000-000000000074',
      },
    });
    const turnId = started.json<{ data: { turnId: string } }>().data.turnId;
    appServer.setThreadStatus(firstThreadId, 'idle');
    appServer.setThreadTurns(firstThreadId, [
      {
        id: turnId,
        status: 'failed',
        error: { codexErrorInfo: 'usageLimitExceeded' },
        items: [],
      },
    ]);

    await app.inject({
      method: 'POST',
      url: `/api/threads/${secondThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Follower',
        idempotencyKey: '00000000-0000-4000-8000-000000000075',
      },
    });

    await vi.waitFor(() => {
      expect(
        appServer.requests.filter(
          (request) => request.method === 'account/rateLimitResetCredit/consume',
        ),
      ).toHaveLength(1);
      expect(
        repository
          .listQueuedTurns(firstThreadId)
          .some((record) => record.source === 'rate-limit-continuation' && !record.blocked),
      ).toBe(true);
    });
    expect(repository.hasBlockedRateLimitContinuations()).toBe(false);
  });

  it('reconstructs a quota completion missed across an API restart', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-web-quota-restart-'));
    const appServer = new FakeAppServer();
    const first = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { temp, appServer },
    );
    const firstSession = await login(first.app);
    const project = await createProject(first.app, first.projectPath, firstSession.headers);
    const firstThreadId = await createThread(first.app, project.id, firstSession.headers);
    const secondThreadId = await createThread(first.app, project.id, firstSession.headers);
    const blockedLimits = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: false,
      rateLimitResetCredits: { availableCount: 1, credits: null },
      rateLimits: {
        limitId: 'codex',
        rateLimitReachedType: 'rate_limit_reached',
        primary: { usedPercent: 100 },
      },
      rateLimitsByLimitId: null,
    };
    appServer.rateLimitsResponse = blockedLimits;
    appServer.afterResetRateLimitsResponse = {
      ...blockedLimits,
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      rateLimits: { limitId: 'codex', rateLimitReachedType: null, primary: { usedPercent: 0 } },
    };
    const accountBinding = (
      await first.app.inject({
        method: 'GET',
        url: '/api/system/capabilities',
        headers: { cookie: firstSession.cookie },
      })
    ).json<{ rateLimitReset: { accountBinding: string } }>().rateLimitReset.accountBinding;
    await first.app.inject({
      method: 'PUT',
      url: '/api/system/rate-limit-reset',
      headers: firstSession.headers,
      payload: { enabled: true, expectedVersion: 0, accountBinding },
    });
    const started = await first.app.inject({
      method: 'POST',
      url: `/api/threads/${firstThreadId}/turns`,
      headers: firstSession.headers,
      payload: {
        text: 'Survive an API restart',
        idempotencyKey: '00000000-0000-4000-8000-000000000078',
      },
    });
    const turnId = started.json<{ data: { turnId: string } }>().data.turnId;
    appServer.setThreadStatus(firstThreadId, 'idle');
    appServer.setThreadTurns(firstThreadId, [
      {
        id: turnId,
        status: 'failed',
        error: { codexErrorInfo: 'rateLimitExceeded' },
        items: [],
      },
    ]);
    await first.app.close();
    openApps.splice(openApps.indexOf(first.app), 1);

    const second = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { temp, appServer },
    );
    const secondSession = await login(second.app);
    await second.app.inject({
      method: 'POST',
      url: `/api/threads/${secondThreadId}/turns`,
      headers: secondSession.headers,
      payload: {
        text: 'Follower after restart',
        idempotencyKey: '00000000-0000-4000-8000-000000000079',
      },
    });

    await vi.waitFor(() => {
      expect(
        appServer.requests.filter(
          (request) => request.method === 'account/rateLimitResetCredit/consume',
        ),
      ).toHaveLength(1);
      expect(
        second.repository
          .listQueuedTurns(firstThreadId)
          .some((record) => record.source === 'rate-limit-continuation' && !record.blocked) ||
          appServer.requests.some(
            (request) =>
              request.method === 'turn/start' &&
              JSON.stringify(request.params).includes('Продолжи незавершённую работу'),
          ),
      ).toBe(true);
    });
    const consumeIndex = appServer.requests.findIndex(
      (request) => request.method === 'account/rateLimitResetCredit/consume',
    );
    const followerIndex = appServer.requests.findIndex(
      (request) =>
        request.method === 'turn/start' &&
        (request.params as { clientUserMessageId?: string }).clientUserMessageId ===
          '00000000-0000-4000-8000-000000000079',
    );
    expect(consumeIndex).toBeGreaterThanOrEqual(0);
    if (followerIndex >= 0) expect(followerIndex).toBeGreaterThan(consumeIndex);
  });

  it('reblocks a recovered continuation when another account becomes active before dispatch', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const fingerprint = createHash('sha256').update('private-account-id').digest('hex');
    repository.setAutoRateLimitResetEnabled(fingerprint, true, 0);
    repository.recordTurnExecutionIntent(
      'cross-account-turn',
      threadId,
      {
        text: 'Account A task',
        attachmentIds: [],
        idempotencyKey: '00000000-0000-4000-8000-000000000076',
      },
      fingerprint,
    );
    expect(
      repository.enqueueRateLimitContinuation({
        threadId,
        originTurnId: 'cross-account-turn',
        text: 'Continue only on account A.',
      })?.created,
    ).toBe(true);
    repository.completeRateLimitRecovery(fingerprint, { availableCount: 0, outcome: 'reset' });
    appServer.rateLimitsResponse = {
      accountId: 'different-private-account-id',
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      rateLimits: { limitId: 'codex', rateLimitReachedType: null, primary: { usedPercent: 0 } },
      rateLimitsByLimitId: null,
    };

    await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Trigger dispatch',
        idempotencyKey: '00000000-0000-4000-8000-000000000077',
      },
    });

    await vi.waitFor(() => {
      const continuation = repository
        .listQueuedTurns(threadId)
        .find((record) => record.source === 'rate-limit-continuation');
      expect(continuation).toMatchObject({ blocked: true, accountFingerprint: fingerprint });
    });
    expect(
      appServer.requests.some(
        (request) =>
          request.method === 'turn/start' &&
          JSON.stringify(request.params).includes('Continue only on account A.'),
      ),
    ).toBe(false);
    const activeTurnId = repository.getThread(threadId)?.activeTurnId;
    expect(activeTurnId).toEqual(expect.any(String));
    if (!activeTurnId) throw new Error('Expected the account-B trigger turn to be active');
    appServer.setThreadStatus(threadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: activeTurnId, status: 'completed', items: [] } },
    });

    const blockedLimits = {
      accountId: 'private-account-id',
      ordinaryUsageAllowed: false,
      rateLimitResetCredits: {
        availableCount: 1,
        credits: [
          {
            id: 'private-credit-id',
            resetType: 'codexRateLimits',
            status: 'available',
            grantedAt: 1_700_000_000,
            expiresAt: null,
          },
        ],
      },
      rateLimits: {
        limitId: 'codex',
        rateLimitReachedType: 'rate_limit_reached',
        primary: { usedPercent: 100 },
      },
      rateLimitsByLimitId: null,
    };
    appServer.rateLimitsResponse = blockedLimits;
    appServer.afterResetRateLimitsResponse = {
      ...blockedLimits,
      ordinaryUsageAllowed: true,
      rateLimitResetCredits: { availableCount: 0, credits: [] },
      rateLimits: { limitId: 'codex', rateLimitReachedType: null, primary: { usedPercent: 0 } },
    };
    await vi.waitFor(async () => {
      const loginStarted = await app.inject({
        method: 'POST',
        url: '/api/system/codex-account/login',
        headers: session.headers,
        payload: { type: 'chatgptDeviceCode' },
      });
      expect(loginStarted.statusCode).toBe(202);
    });
    appServer.emit({
      method: 'account/login/completed',
      params: { loginId: 'login-1', success: true },
    });

    await vi.waitFor(() => {
      expect(
        appServer.requests.filter(
          (request) =>
            request.method === 'turn/start' &&
            JSON.stringify(request.params).includes('Continue only on account A.'),
        ),
      ).toHaveLength(1);
    });
  });

  it('reports only safe aggregated usage for a selected repository thread', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);

    const response = await app.inject({
      method: 'GET',
      url: `/api/system/capabilities?threadId=${encodeURIComponent(threadId)}`,
      headers: { cookie: session.cookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      usage: {
        summary: { lifetimeTokens: 10_000 },
      },
      threadUsage: {
        threadId,
        estimated: true,
        inputTokens: 1_500,
        cachedInputTokens: null,
        netNewInputTokens: 1_100,
        outputTokens: 300,
        totalTokens: 1_800,
      },
    });
    expect(response.body).not.toContain('estimatedUsageCreditsMicros');
    expect(response.body).not.toContain('estimatedUsageUsdMicros');
    expect(response.body).not.toContain('billingRoute');
    expect(response.body).not.toContain('must-not-leak');
    expect(
      appServer.requests
        .filter((item) => item.method === 'account/usage/read')
        .map((item) => item.params),
    ).toEqual([null, { threadId }]);
  });

  it('persists bounded successful turn performance without response delta content', async () => {
    const { app, appServer, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const monotonic = vi.spyOn(performance, 'now');
    try {
      monotonic.mockReturnValue(1_000);
      appServer.emit({
        method: 'turn/started',
        params: { threadId, turn: { id: 'turn-performance-1', status: 'inProgress' } },
      });
      monotonic.mockReturnValue(1_400);
      appServer.emit({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId: 'turn-performance-1',
          tokenUsage: {
            last: {
              inputTokens: 10,
              cachedInputTokens: 0,
              outputTokens: 120,
              reasoningOutputTokens: 0,
              totalTokens: 130,
            },
            total: {
              inputTokens: 10,
              cachedInputTokens: 0,
              outputTokens: 120,
              reasoningOutputTokens: 0,
              totalTokens: 130,
            },
          },
        },
      });
      monotonic.mockReturnValue(1_600);
      appServer.emit({
        method: 'item/agentMessage/delta',
        params: {
          threadId,
          turnId: 'turn-performance-1',
          itemId: 'message-1',
          delta: 'private-response-fragment-must-not-persist',
        },
      });
      monotonic.mockReturnValue(2_600);
      appServer.emit({
        method: 'item/agentMessage/delta',
        params: {
          threadId,
          turnId: 'turn-performance-1',
          itemId: 'message-1',
          delta: 'another-private-fragment',
        },
      });
      monotonic.mockReturnValue(4_000);
      appServer.emit({
        method: 'turn/completed',
        params: {
          threadId,
          turn: {
            id: 'turn-performance-1',
            status: 'completed',
            completedAt: 1_800_000_000,
            items: [],
          },
        },
      });

      monotonic.mockReturnValue(5_000);
      appServer.emit({
        method: 'turn/started',
        params: { threadId, turn: { id: 'turn-performance-2', status: 'inProgress' } },
      });
      monotonic.mockReturnValue(5_200);
      appServer.emit({
        method: 'item/agentMessage/delta',
        params: {
          threadId,
          turnId: 'turn-performance-2',
          itemId: 'message-2',
          delta: 'not persisted',
        },
      });
      monotonic.mockReturnValue(5_700);
      appServer.emit({
        method: 'item/agentMessage/delta',
        params: {
          threadId,
          turnId: 'turn-performance-2',
          itemId: 'message-2',
          delta: 'still not persisted',
        },
      });
      monotonic.mockReturnValue(6_500);
      appServer.emit({
        method: 'turn/completed',
        params: {
          threadId,
          turn: {
            id: 'turn-performance-2',
            status: 'completed',
            completedAt: 1_800_000_010,
            durationMs: 1_200,
            items: [],
          },
        },
      });
      appServer.emit({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId: 'turn-performance-2',
          tokenUsage: { last: { outputTokens: 200 }, total: { outputTokens: 320 } },
        },
      });

      monotonic.mockReturnValue(7_000);
      appServer.emit({
        method: 'turn/started',
        params: { threadId, turn: { id: 'turn-failed', status: 'inProgress' } },
      });
      monotonic.mockReturnValue(7_300);
      appServer.emit({
        method: 'item/agentMessage/delta',
        params: {
          threadId,
          turnId: 'turn-failed',
          itemId: 'message-failed',
          delta: 'failed response must not become a sample',
        },
      });
      monotonic.mockReturnValue(7_500);
      appServer.emit({
        method: 'turn/completed',
        params: {
          threadId,
          turn: { id: 'turn-failed', status: 'failed', items: [], error: { message: 'failed' } },
        },
      });
    } finally {
      monotonic.mockRestore();
    }

    const response = await app.inject({
      method: 'GET',
      url: `/api/system/capabilities?threadId=${encodeURIComponent(threadId)}`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      threadPerformance: {
        threadId,
        last: {
          turnId: 'turn-performance-2',
          completedAt: '2027-01-15T08:00:10.000Z',
          outputTokens: 200,
          timeToFirstOutputMs: 200,
          generationDurationMs: 500,
          totalDurationMs: 1_200,
          generationTokensPerSecond: 400,
          effectiveTokensPerSecond: 166.66666666666666,
        },
        recent: {
          sampleSize: 2,
          medianGenerationTokensPerSecond: 260,
          medianTimeToFirstOutputMs: 400,
        },
      },
    });
    expect(response.body).not.toContain('private-response-fragment-must-not-persist');
    expect(response.body).not.toContain('turn-failed');
    const tableDefinition = repository.database
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='turn_performance'")
      .get() as { sql: string };
    expect(tableDefinition.sql).not.toContain('delta');
  });

  it('persists terminal performance when turn started was missed and accepts late token usage', async () => {
    const { app, appServer, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);

    appServer.emit({
      method: 'turn/completed',
      params: {
        threadId,
        turn: {
          id: 'turn-performance-missed-start',
          status: 'completed',
          startedAt: 1_800_000_020,
          completedAt: 1_800_000_022,
          durationMs: 2_000,
          items: [],
        },
      },
    });
    appServer.emit({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId,
        turnId: 'turn-performance-missed-start',
        tokenUsage: { last: { outputTokens: 80 }, total: { outputTokens: 80 } },
      },
    });

    expect(repository.listTurnPerformance(threadId)).toEqual([
      {
        turnId: 'turn-performance-missed-start',
        completedAt: '2027-01-15T08:00:22.000Z',
        outputTokens: 80,
        timeToFirstOutputMs: null,
        generationDurationMs: null,
        totalDurationMs: 2_000,
        generationTokensPerSecond: null,
        effectiveTokensPerSecond: 40,
      },
    ]);

    const response = await app.inject({
      method: 'GET',
      url: `/api/system/capabilities?threadId=${encodeURIComponent(threadId)}`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      threadPerformance: {
        threadId,
        last: {
          turnId: 'turn-performance-missed-start',
          outputTokens: 80,
          timeToFirstOutputMs: null,
          generationDurationMs: null,
          totalDurationMs: 2_000,
          generationTokensPerSecond: null,
          effectiveTokensPerSecond: 40,
        },
        recent: {
          sampleSize: 0,
          medianGenerationTokensPerSecond: null,
          medianTimeToFirstOutputMs: null,
        },
      },
    });
  });

  it('does not persist a missed-start terminal sample with zero duration', async () => {
    const { app, appServer, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);

    appServer.emit({
      method: 'turn/completed',
      params: {
        threadId,
        turn: {
          id: 'turn-performance-zero-duration',
          status: 'completed',
          startedAt: 1_800_000_022,
          completedAt: 1_800_000_022,
          durationMs: 0,
          items: [],
        },
      },
    });

    expect(repository.listTurnPerformance(threadId)).toEqual([]);
  });

  it('seeds performance from an accepted turn start when its notification is absent', async () => {
    const { app, appServer, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const monotonic = vi.spyOn(performance, 'now');
    try {
      monotonic.mockReturnValue(1_000);
      const started = await app.inject({
        method: 'POST',
        url: `/api/threads/${threadId}/turns`,
        headers: session.headers,
        payload: {
          text: 'measure an accepted turn',
          idempotencyKey: '22100000-0000-4000-8000-000000000099',
        },
      });
      expect(started.statusCode).toBe(202);
      expect(started.json()).toMatchObject({ data: { status: 'started', turnId: 'turn-1' } });

      monotonic.mockReturnValue(1_500);
      appServer.emit({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId: 'turn-1', itemId: 'message-1', delta: 'not persisted' },
      });
      monotonic.mockReturnValue(2_000);
      appServer.emit({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId: 'turn-1', itemId: 'message-1', delta: 'still private' },
      });
      monotonic.mockReturnValue(2_500);
      appServer.emit({
        method: 'turn/completed',
        params: {
          threadId,
          turn: { id: 'turn-1', status: 'completed', completedAt: 1_800_000_030, items: [] },
        },
      });
    } finally {
      monotonic.mockRestore();
    }

    expect(repository.listTurnPerformance(threadId)).toEqual([
      {
        turnId: 'turn-1',
        completedAt: '2027-01-15T08:00:30.000Z',
        outputTokens: null,
        timeToFirstOutputMs: 500,
        generationDurationMs: 500,
        totalDurationMs: 1_500,
        generationTokensPerSecond: null,
        effectiveTokensPerSecond: null,
      },
    ]);
  });

  it('bounds persisted turn performance to the latest twenty completed samples', async () => {
    const { app, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);

    for (let index = 0; index < 22; index += 1) {
      repository.saveTurnPerformance(threadId, `turn-${String(index).padStart(2, '0')}`, {
        completedAt: new Date(1_800_000_000_000 + index * 1_000).toISOString(),
        outputTokens: index,
        timeToFirstOutputMs: 100,
        generationDurationMs: 500,
        totalDurationMs: 1_000,
      });
    }

    const samples = repository.listTurnPerformance(threadId, 20);
    expect(samples).toHaveLength(20);
    expect(samples[0]?.turnId).toBe('turn-21');
    expect(samples.at(-1)?.turnId).toBe('turn-02');
  });

  it('degrades malformed or failed thread usage independently from account usage', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.threadUsageResponse = {
      summary: { lifetimeTokens: 999_999 },
      threadUsage: {
        threadId: 'wrong-thread',
        groups: [{ inputTokens: 9_999 }],
        estimatedUsageCreditsMicros: 123_000,
      },
    };

    const malformed = await app.inject({
      method: 'GET',
      url: `/api/system/capabilities?threadId=${encodeURIComponent(threadId)}`,
      headers: { cookie: session.cookie },
    });
    expect(malformed.statusCode).toBe(200);
    const malformedBody = capabilitySchema.parse(malformed.json());
    expect(malformedBody.usage?.summary.lifetimeTokens).toBe(10_000);
    expect(malformedBody.threadUsage).toBeNull();
    expect(malformedBody.warnings).toContain('Codex thread usage is unavailable.');

    appServer.failThreadUsageReads = true;
    const failed = await app.inject({
      method: 'GET',
      url: `/api/system/capabilities?threadId=${encodeURIComponent(threadId)}`,
      headers: { cookie: session.cookie },
    });
    expect(failed.statusCode).toBe(200);
    const failedBody = capabilitySchema.parse(failed.json());
    expect(failedBody.usage?.summary.lifetimeTokens).toBe(10_000);
    expect(failedBody.threadUsage).toBeNull();
    expect(failedBody.warnings).toContain('Codex thread usage is unavailable.');
  });

  it('rejects an unknown capability thread before making upstream requests', async () => {
    const { app, appServer } = await fixture();
    const session = await login(app);
    const requestCount = appServer.requests.length;

    const response = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities?threadId=unknown-thread',
      headers: { cookie: session.cookie },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: { code: 'THREAD_NOT_FOUND', message: 'THREAD_NOT_FOUND' },
    });
    expect(appServer.requests).toHaveLength(requestCount);
  });

  it('requires opt-in, defers automatic updates during work and uses the fixed broker', async () => {
    const broker = new FakeCodexUpdateBroker();
    const { app, appServer, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      broker,
    );
    const { headers } = await login(app);
    const url = '/api/system/automatic-updates';
    const set = (enabled: boolean) =>
      app.inject({ method: 'PUT', url, headers, payload: { enabled } });
    expect((await app.inject({ url, headers })).json()).toMatchObject({ data: { enabled: false } });
    expect(
      (await app.inject({ method: 'PUT', url, payload: { enabled: true } })).statusCode,
    ).toBeGreaterThanOrEqual(400);
    const project = await createProject(app, projectPath, headers);
    const threadId = await createThread(app, project.id, headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'busy', status: 'inProgress' } },
    });
    expect((await set(true)).statusCode).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    expect(broker.applyCalls).toBe(0);
    await set(false);
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'busy', status: 'completed' } },
    });
    await set(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(broker.applyCalls).toBe(1);
    await set(true);
    expect(broker.applyCalls).toBe(1);
  });
  it('applies a Codex update while all execution work is idle', async () => {
    const updateBroker = new FakeCodexUpdateBroker();
    const { app, appServer, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      updateBroker,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-busy', status: 'inProgress' } },
    });

    const busy = await app.inject({
      method: 'POST',
      url: '/api/system/codex-update/apply',
      headers: session.headers,
      payload: {},
    });
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toMatchObject({ error: { code: 'CODEX_UPDATE_BUSY' } });
    expect(updateBroker.applyCalls).toBe(0);

    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-busy', status: 'completed' } },
    });
    const applied = await app.inject({
      method: 'POST',
      url: '/api/system/codex-update/apply',
      headers: session.headers,
      payload: {},
    });
    expect(applied.statusCode).toBe(202);
    expect(applied.json()).toMatchObject({
      data: {
        state: 'applying',
        currentVersion: 'codex-cli 0.153.4',
        availableVersion: 'codex-cli 0.154.0',
      },
    });
    expect(updateBroker.applyCalls).toBe(1);

    const blockedThread = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(blockedThread.statusCode).toBe(503);
    expect(blockedThread.json()).toMatchObject({ error: { code: 'SERVICE_DRAINING' } });
    const blockedLogin = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(blockedLogin.statusCode).toBe(409);
    expect(blockedLogin.json()).toMatchObject({ error: { code: 'CODEX_UPDATE_PENDING' } });
  });

  it('retries startup update-broker reconciliation before reopening task admission', async () => {
    const updateBroker = new FakeCodexUpdateBroker();
    updateBroker.failStatus = true;
    const { app, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      updateBroker,
      undefined,
      10,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(blocked.statusCode).toBe(503);
    expect(blocked.json()).toMatchObject({ error: { code: 'SERVICE_DRAINING' } });

    const readsBeforeRecovery = updateBroker.statusReads;
    updateBroker.failStatus = false;
    await vi.waitFor(() => expect(updateBroker.statusReads).toBeGreaterThan(readsBeforeRecovery));

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(accepted.statusCode).toBe(201);
  });

  it('retires startup reconciliation after an authenticated status request succeeds', async () => {
    const updateBroker = new FakeCodexUpdateBroker();
    updateBroker.failStatus = true;
    const { app, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      updateBroker,
      undefined,
      50,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);

    updateBroker.failStatus = false;
    const reconciled = await app.inject({
      method: 'GET',
      url: '/api/system/codex-update',
      headers: session.headers,
    });
    expect(reconciled.statusCode).toBe(200);

    const readsAfterRecovery = updateBroker.statusReads;
    updateBroker.failStatus = true;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(updateBroker.statusReads).toBe(readsAfterRecovery);

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(accepted.statusCode).toBe(201);
  });

  it('lets the root broker download an available Codex update without accepting a target', async () => {
    const updateBroker = new FakeCodexUpdateBroker();
    updateBroker.current = {
      state: 'unavailable',
      currentVersion: 'codex-cli 0.153.4',
      availableVersion: null,
      candidateReleaseId: null,
      lastResult: null,
    };
    const { app } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      updateBroker,
    );
    const session = await login(app);
    const statusReadsBeforeApply = updateBroker.statusReads;

    const targeted = await app.inject({
      method: 'POST',
      url: '/api/system/codex-update/apply',
      headers: session.headers,
      payload: {
        version: 'codex-cli 0.159.3',
        url: 'https://example.test/codex.tgz',
        path: '/tmp/codex.tgz',
      },
    });
    expect(targeted.statusCode).toBe(400);
    expect(updateBroker.statusReads).toBe(statusReadsBeforeApply);
    expect(updateBroker.applyCalls).toBe(0);

    const applied = await app.inject({
      method: 'POST',
      url: '/api/system/codex-update/apply',
      headers: session.headers,
      payload: {},
    });
    expect(applied.statusCode).toBe(202);
    expect(applied.json()).toMatchObject({
      data: {
        state: 'applying',
        currentVersion: 'codex-cli 0.153.4',
        availableVersion: null,
        candidateReleaseId: null,
      },
    });
    expect(updateBroker.statusReads).toBe(statusReadsBeforeApply + 1);
    expect(updateBroker.applyCalls).toBe(1);
  });

  it('checks the fixed upstream Codex version without accepting a caller target', async () => {
    const calls: Array<{ currentVersion: string; force: boolean | undefined }> = [];
    const versionChecker: CodexVersionChecker = {
      async check(currentVersion, force) {
        calls.push({ currentVersion, force });
        return {
          state: 'available',
          currentVersion,
          latestVersion: 'codex-cli 0.159.3',
          checkedAt: '2026-10-01T16:00:00.000Z',
        };
      },
    };
    const { app } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      versionChecker,
    );
    const session = await login(app);

    const cached = await app.inject({
      method: 'GET',
      url: '/api/system/codex-update/discovery',
      headers: { cookie: session.cookie },
    });
    expect(cached.statusCode).toBe(200);
    expect(cached.json()).toEqual({
      data: {
        state: 'available',
        currentVersion: 'codex-cli 0.153.4',
        latestVersion: 'codex-cli 0.159.3',
        checkedAt: '2026-10-01T16:00:00.000Z',
      },
    });

    const refreshed = await app.inject({
      method: 'POST',
      url: '/api/system/codex-update/check',
      headers: session.headers,
      payload: {},
    });
    expect(refreshed.statusCode).toBe(200);
    expect(calls).toEqual([
      { currentVersion: 'codex-cli 0.153.4', force: undefined },
      { currentVersion: 'codex-cli 0.153.4', force: true },
    ]);

    const targeted = await app.inject({
      method: 'POST',
      url: '/api/system/codex-update/check',
      headers: session.headers,
      payload: { version: '0.159.3', url: 'https://example.test/package' },
    });
    expect(targeted.statusCode).toBe(400);
    expect(calls).toHaveLength(2);
  });

  it('keeps update admission fail-closed after an ambiguous broker apply failure', async () => {
    const updateBroker = new FakeCodexUpdateBroker();
    updateBroker.failApply = true;
    const { app, repository, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      updateBroker,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const failed = await app.inject({
      method: 'POST',
      url: '/api/system/codex-update/apply',
      headers: session.headers,
      payload: {},
    });
    expect(failed.statusCode).toBe(500);

    const key = '00000000-0000-4000-8000-000000000110';
    const blocked = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'must remain blocked', idempotencyKey: key },
    });
    expect(blocked.statusCode).toBe(503);
    expect(repository.getIdempotent(`turn:${threadId}`, key)).toBeUndefined();

    updateBroker.failApply = false;
    updateBroker.current = { ...updateBroker.current, state: 'ready' };
    const reconciled = await app.inject({
      method: 'GET',
      url: '/api/system/codex-update',
      headers: { cookie: session.cookie },
    });
    expect(reconciled.statusCode).toBe(200);
    expect(reconciled.json()).toMatchObject({ data: { state: 'ready' } });
    const accepted = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'continue after reconciliation', idempotencyKey: key },
    });
    expect(accepted.statusCode).toBe(202);
  });

  it('does not let a concurrent ready status clear a pending update apply fence', async () => {
    const ready: CodexUpdateSnapshot = {
      state: 'ready',
      currentVersion: 'codex-cli 0.153.4',
      availableVersion: 'codex-cli 0.154.0',
      candidateReleaseId: '20261001-update-a1b2c3d4',
      lastResult: null,
    };
    let releaseApply!: () => void;
    let signalApplyStarted!: () => void;
    let releaseLateStatus!: () => void;
    let signalLateStatusStarted!: () => void;
    let statusCalls = 0;
    const applyStarted = new Promise<void>((resolve) => {
      signalApplyStarted = resolve;
    });
    const applyReleased = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
    const lateStatusStarted = new Promise<void>((resolve) => {
      signalLateStatusStarted = resolve;
    });
    const lateStatusReleased = new Promise<void>((resolve) => {
      releaseLateStatus = resolve;
    });
    const updateBroker: CodexUpdateBroker = {
      status: async () => {
        statusCalls += 1;
        if (statusCalls === 3) {
          signalLateStatusStarted();
          await lateStatusReleased;
        }
        return ready;
      },
      apply: async () => {
        signalApplyStarted();
        await applyReleased;
        return { ...ready, state: 'applying' };
      },
    };
    const { app, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      updateBroker,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const applying = app.inject({
      method: 'POST',
      url: '/api/system/codex-update/apply',
      headers: session.headers,
      payload: {},
    });
    await applyStarted;

    const statusRequest = app.inject({
      method: 'GET',
      url: '/api/system/codex-update',
      headers: { cookie: session.cookie },
    });
    await lateStatusStarted;
    releaseApply();
    expect((await applying).statusCode).toBe(202);
    releaseLateStatus();
    const status = await statusRequest;
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ data: { state: 'ready' } });
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(blocked.statusCode).toBe(503);
  });

  it('starts fail-closed until update state is reconciled and preserves the fence after rollback failure', async () => {
    const updateBroker = new FakeCodexUpdateBroker();
    updateBroker.failStatus = true;
    const { app, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      updateBroker,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(blocked.statusCode).toBe(503);

    updateBroker.failStatus = false;
    updateBroker.current = {
      ...updateBroker.current,
      state: 'rollback_failed',
      lastResult: {
        status: 'rollback_failed',
        message: 'Rollback requires operator recovery.',
        completedAt: '2026-10-01T10:00:00.000Z',
      },
    };
    const failedRollback = await app.inject({
      method: 'GET',
      url: '/api/system/codex-update',
      headers: { cookie: session.cookie },
    });
    expect(failedRollback.statusCode).toBe(200);
    expect(failedRollback.json()).toMatchObject({ data: { state: 'rollback_failed' } });
    const stillBlocked = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(stillBlocked.statusCode).toBe(503);

    updateBroker.current = { ...updateBroker.current, state: 'ready', lastResult: null };
    await app.inject({
      method: 'GET',
      url: '/api/system/codex-update',
      headers: { cookie: session.cookie },
    });
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(accepted.statusCode).toBe(201);
  });

  it('serves Web setup without a Codex login and closes task admission until connected', async () => {
    const { app, appServer, projectPath, repository } = await fixture();
    const session = await login(app);
    appServer.account = null;
    const capabilities = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: { cookie: session.cookie },
    });
    expect(capabilities.statusCode).toBe(200);
    expect(capabilities.json()).toMatchObject({ authenticated: false, account: null });
    expect(appServer.requests.some((request) => request.method === 'skills/list')).toBe(false);

    const project = await createProject(app, projectPath, session.headers);
    const blockedThread = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(blockedThread.statusCode).toBe(409);
    expect(blockedThread.json()).toMatchObject({ error: { code: 'CODEX_NOT_CONNECTED' } });
    expect(appServer.requests.filter((entry) => entry.method === 'thread/start')).toHaveLength(0);

    appServer.account = { type: 'apiKey' };
    const threadId = await createThread(app, project.id, session.headers);
    appServer.account = null;
    const blockedTurn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Do not admit without a Codex account',
        idempotencyKey: '00000000-0000-4000-8000-000000000245',
      },
    });
    expect(blockedTurn.statusCode).toBe(409);
    expect(blockedTurn.json()).toMatchObject({ error: { code: 'CODEX_NOT_CONNECTED' } });
    expect(repository.listQueuedTurns(threadId)).toHaveLength(0);
    expect(appServer.requests.filter((entry) => entry.method === 'turn/start')).toHaveLength(0);
  });

  it('issues a scoped external client key once and revokes it without disclosing it in listings', async () => {
    const { app } = await fixture();
    const session = await login(app);
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const created = await app.inject({
      method: 'POST',
      url: '/api/client-tokens',
      headers: session.headers,
      payload: { name: 'Laptop', expiresAt, scopes: ['submit', 'read'] },
    });
    expect(created.statusCode).toBe(201);
    const issued = created.json<{ data: { id: string; token: string } }>().data;
    expect(issued.token).toMatch(/^cwx_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
    expect(created.headers['cache-control']).toBe('no-store');

    const listed = await app.inject({
      method: 'GET',
      url: '/api/client-tokens',
      headers: { cookie: session.cookie },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(issued.token);
    expect(listed.json()).toMatchObject({ data: [{ id: issued.id, name: 'Laptop' }] });

    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/client-tokens/${issued.id}`,
      headers: session.headers,
    });
    expect(revoked.statusCode).toBe(204);
    const after = await app.inject({
      method: 'GET',
      url: '/api/client-tokens',
      headers: { cookie: session.cookie },
    });
    expect(
      after.json<{ data: { revokedAt: string | null }[] }>().data[0]?.revokedAt,
    ).not.toBeNull();
  });

  it('submits a remote task into one ordinary thread and deduplicates the request ID', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const tokenResponse = await app.inject({
      method: 'POST',
      url: '/api/client-tokens',
      headers: session.headers,
      payload: {
        name: 'Laptop',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        scopes: ['submit', 'read'],
      },
    });
    const token = tokenResponse.json<{ data: { token: string } }>().data.token;
    const requestId = '624a2856-5a36-44c6-9de1-a0595df1411d';
    const empty = await app.inject({
      method: 'POST',
      url: '/api/remote-tasks',
      headers: { authorization: `Bearer ${token}` },
      payload: { requestId, projectId: '624a2856-5a36-44c6-9de1-a0595df1411e', text: 'Check' },
    });
    expect(empty.statusCode).toBe(409);
    expect(empty.json()).toMatchObject({ error: { code: 'NO_PROJECTS_AVAILABLE' } });

    const project = await createProject(app, projectPath, session.headers);
    const available = await app.inject({
      method: 'GET',
      url: '/api/remote-projects',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(available.json()).toMatchObject({ data: [{ id: project.id }] });
    expect(available.body).not.toContain(projectPath);
    const payload = { requestId, projectId: project.id, text: 'Check project', model: 'gpt-test' };
    const first = await app.inject({
      method: 'POST',
      url: '/api/remote-tasks',
      headers: { authorization: `Bearer ${token}` },
      payload,
    });
    expect(first.statusCode).toBe(202);
    const task = first.json<{ data: { id: string; threadId: string; chatUrl: string } }>().data;
    expect(task.chatUrl).toContain(encodeURIComponent(task.threadId));
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/remote-tasks',
      headers: { authorization: `Bearer ${token}` },
      payload,
    });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json()).toMatchObject({ data: { id: task.id, threadId: task.threadId } });
    expect(appServer.requests.filter((entry) => entry.method === 'thread/start')).toHaveLength(1);
    await vi.waitFor(() =>
      expect(appServer.requests.filter((entry) => entry.method === 'turn/start')).toHaveLength(1),
    );
    const otherDevice = await login(app);
    const navigation = await app.inject({
      method: 'GET',
      url: '/api/navigation',
      headers: { cookie: otherDevice.cookie },
    });
    expect(
      navigation.json<{ data: { threads: Array<{ id: string }> } }>().data.threads,
    ).toContainEqual(expect.objectContaining({ id: task.threadId }));
    expect(appServer.requests.filter((entry) => entry.method === 'turn/start')).toHaveLength(1);
    const read = await app.inject({
      method: 'GET',
      url: `/api/remote-tasks/${task.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ data: { id: task.id, threadId: task.threadId } });
  });

  it('stages a remote attachment once before enqueueing the task', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const tokenResponse = await app.inject({
      method: 'POST',
      url: '/api/client-tokens',
      headers: session.headers,
      payload: {
        name: 'Laptop',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        scopes: ['submit', 'read'],
      },
    });
    const token = tokenResponse.json<{ data: { token: string } }>().data.token;
    const bytes = Buffer.from('remote attachment');
    const taskResponse = await app.inject({
      method: 'POST',
      url: '/api/remote-tasks',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        requestId: 'adbf1edf-2ed7-4351-9422-feb50ed0a200',
        projectId: project.id,
        text: 'Read this file',
        attachments: [
          {
            name: 'note.txt',
            size: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
          },
        ],
      },
    });
    expect(taskResponse.statusCode).toBe(202);
    const task = taskResponse.json<{ data: { id: string; threadId: string; status: string } }>()
      .data;
    expect(task.status).toBe('accepted');
    expect(appServer.requests.filter((entry) => entry.method === 'turn/start')).toHaveLength(0);
    const file = multipartFile('note.txt', 'text/plain', bytes);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const upload = await app.inject({
        method: 'POST',
        url: `/api/remote-tasks/${task.id}/attachments/0`,
        headers: { authorization: `Bearer ${token}`, 'content-type': file.contentType },
        payload: file.body,
      });
      expect(upload.statusCode).toBe(201);
    }
    const started = await app.inject({
      method: 'POST',
      url: `/api/remote-tasks/${task.id}/start`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(started.statusCode).toBe(202);
    expect(started.json()).toMatchObject({ data: { id: task.id, threadId: task.threadId } });
  });

  it('recovers an uncertain remote thread by its unique native source without creating another', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const tokenResponse = await app.inject({
      method: 'POST',
      url: '/api/client-tokens',
      headers: session.headers,
      payload: {
        name: 'Laptop',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        scopes: ['submit', 'read'],
      },
    });
    const tokenData = tokenResponse.json<{ data: { id: string; token: string } }>().data;
    const requestId = 'ebf6845b-fcdb-4eae-8be2-95b4fc630e69';
    const input = { requestId, projectId: project.id, text: 'Recover me', attachments: [] };
    const id = 'f591359c-1eaa-42c7-80ce-d2b7ee4aff62';
    repository.reserveRemoteTask({
      id,
      requestId,
      clientTokenId: tokenData.id,
      requestHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      requestJson: JSON.stringify(input),
      projectId: project.id,
    });
    repository.updateRemoteTask(id, 'needsReview');
    const nativeThreadId = appServer.addExternalThread(projectPath, `remote-task:${id}`);
    const result = await app.inject({
      method: 'GET',
      url: `/api/remote-tasks/${id}`,
      headers: { authorization: `Bearer ${tokenData.token}` },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ data: { id, threadId: nativeThreadId } });
    expect(appServer.requests.filter((entry) => entry.method === 'thread/start')).toHaveLength(0);
  });

  it('enforces external key scopes and revocation on remote task reads and cancellation', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const issue = async (scopes: string[]) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/client-tokens',
        headers: session.headers,
        payload: {
          name: scopes.join('-'),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          scopes,
        },
      });
      expect(response.statusCode).toBe(201);
      return response.json<{ data: { id: string; token: string } }>().data;
    };
    const submitKey = await issue(['submit']);
    const readKey = await issue(['read']);
    const cancelKey = await issue(['cancel']);
    const submitted = await app.inject({
      method: 'POST',
      url: '/api/remote-tasks',
      headers: { authorization: `Bearer ${submitKey.token}` },
      payload: {
        requestId: '3ae53462-54bf-4492-a29b-853c2e61c4ab',
        projectId: project.id,
        text: 'Do work',
        attachments: [
          { name: 'note.txt', size: 4, sha256: createHash('sha256').update('note').digest('hex') },
        ],
      },
    });
    expect(submitted.statusCode).toBe(202);
    const taskId = submitted.json<{ data: { id: string } }>().data.id;
    const file = multipartFile('note.txt', 'text/plain', Buffer.from('note'));
    const upload = await app.inject({
      method: 'POST',
      url: `/api/remote-tasks/${taskId}/attachments/0`,
      headers: { authorization: `Bearer ${submitKey.token}`, 'content-type': file.contentType },
      payload: file.body,
    });
    expect(upload.statusCode).toBe(201);
    const attachmentId = upload.json<{ data: { id: string } }>().data.id;
    const deniedRead = await app.inject({
      method: 'GET',
      url: `/api/remote-tasks/${taskId}`,
      headers: { authorization: `Bearer ${submitKey.token}` },
    });
    expect(deniedRead.statusCode).toBe(403);
    const allowedRead = await app.inject({
      method: 'GET',
      url: `/api/remote-tasks/${taskId}`,
      headers: { authorization: `Bearer ${readKey.token}` },
    });
    expect(allowedRead.statusCode).toBe(200);
    expect(allowedRead.body).not.toContain(submitKey.token);
    const deniedCancel = await app.inject({
      method: 'POST',
      url: `/api/remote-tasks/${taskId}/cancel`,
      headers: { authorization: `Bearer ${readKey.token}` },
    });
    expect(deniedCancel.statusCode).toBe(403);
    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/remote-tasks/${taskId}/cancel`,
      headers: { authorization: `Bearer ${cancelKey.token}` },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ data: { status: 'cancelled' } });
    expect(repository.getAttachment(attachmentId)).toBeUndefined();
    await app.inject({
      method: 'DELETE',
      url: `/api/client-tokens/${readKey.id}`,
      headers: session.headers,
    });
    const revoked = await app.inject({
      method: 'GET',
      url: `/api/remote-tasks/${taskId}`,
      headers: { authorization: `Bearer ${readKey.token}` },
    });
    expect(revoked.statusCode).toBe(401);
  });

  it('fences a remote native start after restart and adopts its exact existing thread', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-remote-restart-'));
    const native = new FakeAppServer();
    const persistent = { temp, appServer: native };
    const first = await fixture(
      2,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      persistent,
    );
    const session = await login(first.app);
    const project = await createProject(first.app, first.projectPath, session.headers);
    const tokenResponse = await first.app.inject({
      method: 'POST',
      url: '/api/client-tokens',
      headers: session.headers,
      payload: {
        name: 'Laptop',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        scopes: ['submit', 'read'],
      },
    });
    const tokenData = tokenResponse.json<{ data: { id: string; token: string } }>().data;
    const requestId = 'c0ad44db-2cb0-47fd-a349-a9c9def88054';
    const taskId = '152e32f7-b5b1-47e8-8cd0-b83450e01841';
    const input = { requestId, projectId: project.id, text: 'After restart', attachments: [] };
    first.repository.reserveRemoteTask({
      id: taskId,
      requestId,
      clientTokenId: tokenData.id,
      requestHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      requestJson: JSON.stringify(input),
      projectId: project.id,
    });
    first.repository.updateRemoteTask(taskId, 'creating');
    const nativeThreadId = native.addExternalThread(first.projectPath, `remote-task:${taskId}`);
    await first.app.close();
    const second = await fixture(
      2,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      persistent,
    );
    expect(second.repository.getRemoteTask(taskId)?.status).toBe('needsReview');
    const recovered = await second.app.inject({
      method: 'GET',
      url: `/api/remote-tasks/${taskId}`,
      headers: { authorization: `Bearer ${tokenData.token}` },
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toMatchObject({ data: { id: taskId, threadId: nativeThreadId } });
    expect(native.requests.filter((entry) => entry.method === 'thread/start')).toHaveLength(0);
    await second.app.close();
    expect(path.dirname(temp)).toBe(os.tmpdir());
    expect(path.basename(temp)).toMatch(/^codex-remote-restart-/);
    await rm(temp, { recursive: true });
  });

  it('keeps a remote final answer behind terminal work and persists its task status', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const keyResponse = await app.inject({
      method: 'POST',
      url: '/api/client-tokens',
      headers: session.headers,
      payload: {
        name: 'Laptop',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        scopes: ['submit', 'read'],
      },
    });
    const token = keyResponse.json<{ data: { token: string } }>().data.token;
    const submitted = await app.inject({
      method: 'POST',
      url: '/api/remote-tasks',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        requestId: '6f08c444-c0c1-48e3-b141-c63d3bc1be6f',
        projectId: project.id,
        text: 'Complete this',
      },
    });
    const task = submitted.json<{ data: { id: string; threadId: string } }>().data;
    await vi.waitFor(() => expect(repository.getRemoteTask(task.id)?.turnId).toBeTruthy());
    const turnId = repository.getRemoteTask(task.id)!.turnId!;
    appServer.emit({
      method: 'item/completed',
      params: {
        threadId: task.threadId,
        turnId,
        item: { type: 'agentMessage', phase: 'final_answer', text: 'Result from server' },
      },
    });
    const before = await app.inject({
      method: 'GET',
      url: `/api/remote-tasks/${task.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(before.json()).toMatchObject({ data: { finalAnswer: null } });
    appServer.emit({
      method: 'turn/completed',
      params: { threadId: task.threadId, turn: { id: turnId, status: 'completed', items: [] } },
    });
    const after = await app.inject({
      method: 'GET',
      url: `/api/remote-tasks/${task.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(after.json()).toMatchObject({
      data: { status: 'completed', finalAnswer: 'Result from server', turnId },
    });
    expect(repository.getRemoteTask(task.id)).toMatchObject({
      terminalPhase: 'completed',
      finalAnswer: 'Result from server',
    });
  });

  it('connects an API key only from an authenticated CSRF-protected request without echoing it', async () => {
    const { app, appServer } = await fixture();
    const key = 'sk-test-secret-key-0123456789';
    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/api-key',
      payload: { apiKey: key },
    });
    expect(anonymous.statusCode).toBe(401);
    const session = await login(app);
    const wrongOrigin = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/api-key',
      headers: { ...session.headers, origin: 'https://wrong.example' },
      payload: { apiKey: key },
    });
    expect(wrongOrigin.statusCode).toBe(403);
    const missingCsrf = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/api-key',
      headers: { origin: 'https://codex.test', cookie: session.cookie },
      payload: { apiKey: key },
    });
    expect(missingCsrf.statusCode).toBe(403);
    const malformed = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/api-key',
      headers: session.headers,
      payload: { apiKey: 'bad secret' },
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.body).not.toContain('bad secret');
    const connected = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/api-key',
      headers: session.headers,
      payload: { apiKey: key },
    });
    expect(connected.statusCode).toBe(200);
    expect(connected.json()).toMatchObject({ data: { type: 'apiKey', connected: true } });
    expect(connected.body).not.toContain(key);
    expect(appServer.requests).toContainEqual({
      method: 'account/login/start',
      params: { type: 'apiKey', apiKey: key },
    });
    const status = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: { cookie: session.cookie },
    });
    expect(status.json()).toMatchObject({ authenticated: true, account: { type: 'apiKey' } });
    expect(status.body).not.toContain(key);
  });

  it('keeps API-key switching fail-closed when its result is uncertain', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    appServer.failNextRequestWith = new AppServerRequestError(
      'ambiguous',
      'APP_SERVER_REQUEST_TIMEOUT',
    );
    const result = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/api-key',
      headers: session.headers,
      payload: { apiKey: 'sk-test-secret-key-0123456789' },
    });
    expect(result.statusCode).toBe(503);
    expect(result.json()).toMatchObject({ error: { code: 'CODEX_API_KEY_LOGIN_OUTCOME_UNKNOWN' } });
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ error: { code: 'CODEX_ACCOUNT_LOGIN_PENDING' } });
    appServer.disconnect();
    appServer.restart();
    const stillBlocked = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(stillBlocked.statusCode).toBe(409);
    expect(stillBlocked.json()).toMatchObject({
      error: { code: 'CODEX_ACCOUNT_LOGIN_PENDING' },
    });
  });

  it('rejects API-key switching during work and releases admission after a definite refusal', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-api-key-busy', status: 'inProgress', items: [] } },
    });
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/api-key',
      headers: session.headers,
      payload: { apiKey: 'sk-test-secret-key-0123456789' },
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ error: { code: 'CODEX_ACCOUNT_LOGIN_BUSY' } });
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-api-key-busy', status: 'completed', items: [] } },
    });
    appServer.failNextRequestWith = new AppServerRequestError(
      'rejected',
      'APP_SERVER_REQUEST_FAILED',
    );
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/api-key',
      headers: session.headers,
      payload: { apiKey: 'sk-test-secret-key-0123456789' },
    });
    expect(rejected.statusCode).toBe(502);
    expect(rejected.json()).toMatchObject({ error: { code: 'CODEX_API_KEY_LOGIN_REJECTED' } });
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(accepted.statusCode).toBe(201);
  });

  it('runs a bounded device-code login and accepts only its matching completion', async () => {
    const { app, appServer } = await fixture();
    const session = await login(app);
    const started = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(started.statusCode).toBe(202);
    const startedBody = started.json<{
      data: {
        state: string;
        loginId: string | null;
        userCode: string | null;
        verificationUrl: string | null;
        expiresAt: string | null;
        message: string | null;
      };
    }>();
    expect(startedBody).toMatchObject({
      data: {
        state: 'pending',
        loginId: 'login-1',
        userCode: 'ABCD-EFGH',
        verificationUrl: 'https://auth.openai.com/codex/device',
        message: null,
      },
    });
    expect(startedBody.data.expiresAt).not.toBeNull();
    expect(Number.isNaN(Date.parse(startedBody.data.expiresAt!))).toBe(false);
    appServer.emit({
      method: 'account/login/completed',
      params: { loginId: 'different-login', success: true },
    });
    const stillPending = await app.inject({
      method: 'GET',
      url: '/api/system/codex-account/login',
      headers: { cookie: session.cookie },
    });
    expect(stillPending.json()).toMatchObject({ data: { state: 'pending', loginId: 'login-1' } });

    appServer.emit({
      method: 'account/login/completed',
      params: { loginId: 'login-1', success: false, error: 'secret upstream detail' },
    });
    const failed = await app.inject({
      method: 'GET',
      url: '/api/system/codex-account/login',
      headers: { cookie: session.cookie },
    });
    expect(failed.json()).toEqual({
      data: {
        state: 'failed',
        loginId: 'login-1',
        userCode: null,
        verificationUrl: null,
        expiresAt: null,
        message: 'Account login failed.',
      },
    });
    expect(failed.body).not.toContain('secret upstream detail');
    const capabilities = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: { cookie: session.cookie },
    });
    expect(capabilities.json()).toMatchObject({
      account: { type: 'chatgpt', email: 'owner@example.test', planType: 'plus' },
    });
  });

  it('rejects unsafe device-code responses without exposing their URL', async () => {
    const { app, appServer } = await fixture();
    const session = await login(app);
    const unsupported = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgpt', accessToken: 'must-not-leak' },
    });
    expect(unsupported.statusCode).toBe(400);
    expect(
      appServer.requests.filter((request) => request.method === 'account/login/start'),
    ).toHaveLength(0);
    expect(unsupported.body).not.toContain('must-not-leak');
    appServer.accountLoginResponse = {
      type: 'chatgptDeviceCode',
      loginId: 'login-unsafe',
      userCode: 'SAFE-CODE',
      verificationUrl: 'https://evil.example/device?token=must-not-leak',
    };
    const response = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: { code: 'CODEX_ACCOUNT_LOGIN_INVALID_RESPONSE' },
    });
    expect(response.body).not.toContain('evil.example');
    expect(response.body).not.toContain('must-not-leak');
    expect(
      appServer.requests.filter((request) => request.method === 'account/login/cancel'),
    ).toContainEqual({ method: 'account/login/cancel', params: { loginId: 'login-unsafe' } });
  });

  it('keeps unsafe device-code responses fail-closed until cancellation is confirmed', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.accountLoginCancelStatus = 'notFound';
    appServer.accountLoginResponse = {
      type: 'chatgptDeviceCode',
      loginId: 'login-unsafe',
      userCode: 'SAFE-CODE',
      verificationUrl: 'https://evil.example/device',
    };
    const response = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(response.statusCode).toBe(502);
    const status = await app.inject({
      method: 'GET',
      url: '/api/system/codex-account/login',
      headers: { cookie: session.cookie },
    });
    expect(status.json()).toMatchObject({
      data: { state: 'pending', loginId: 'login-unsafe', userCode: null, verificationUrl: null },
    });
    const idempotencyKey = '00000000-0000-4000-8000-000000000108';
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'blocked after unsafe response', idempotencyKey },
    });
    expect(turn.statusCode).toBe(409);
    expect(repository.getIdempotent(`turn:${threadId}`, idempotencyKey)).toBeUndefined();
  });

  it('interlocks login with turn admission before an idempotency reservation is created', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const gate = appServer.blockAccountLoginStarts();
    const startingLogin = app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    await gate.entered;
    const idempotencyKey = '00000000-0000-4000-8000-000000000099';
    const rejectedTurn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'must wait', idempotencyKey },
    });
    expect(rejectedTurn.statusCode).toBe(409);
    expect(rejectedTurn.json()).toMatchObject({
      error: { code: 'CODEX_ACCOUNT_LOGIN_PENDING' },
    });
    expect(repository.getIdempotent(`turn:${threadId}`, idempotencyKey)).toBeUndefined();
    gate.release();
    expect((await startingLogin).statusCode).toBe(202);
    const canceled = await app.inject({
      method: 'DELETE',
      url: '/api/system/codex-account/login',
      headers: session.headers,
    });
    expect(canceled.statusCode).toBe(200);
    expect(canceled.json()).toMatchObject({ data: { state: 'idle' } });
    const acceptedTurn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'continue', idempotencyKey },
    });
    expect(acceptedTurn.statusCode).toBe(202);
  });

  it('interlocks account login with in-flight and newly requested chat creation', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadGate = appServer.blockThreadStarts();
    const startingThread = app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    await threadGate.entered;
    const busyLogin = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(busyLogin.statusCode).toBe(409);
    expect(busyLogin.json()).toMatchObject({ error: { code: 'CODEX_ACCOUNT_LOGIN_BUSY' } });
    threadGate.release();
    expect((await startingThread).statusCode).toBe(201);

    const loginGate = appServer.blockAccountLoginStarts();
    const startingLogin = app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    await loginGate.entered;
    const threadStartsBefore = appServer.requests.filter(
      (request) => request.method === 'thread/start',
    ).length;
    const blockedThread = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: session.headers,
      payload: { projectId: project.id },
    });
    expect(blockedThread.statusCode).toBe(409);
    expect(blockedThread.json()).toMatchObject({
      error: { code: 'CODEX_ACCOUNT_LOGIN_PENDING' },
    });
    expect(appServer.requests.filter((request) => request.method === 'thread/start')).toHaveLength(
      threadStartsBefore,
    );
    loginGate.release();
    expect((await startingLogin).statusCode).toBe(202);
  });

  it('lets login win an admission race while stale turn capacity is being reconciled', async () => {
    const { app, appServer, repository, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const staleThreadId = await createThread(app, project.id, session.headers);
    const startingThreadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'thread/status/changed',
      params: { threadId: staleThreadId, status: { type: 'active' } },
    });
    appServer.setThreadStatus(staleThreadId, 'idle');
    let loginStatus: number | null = null;
    appServer.beforeThreadReadReturn = async () => {
      appServer.emit({
        method: 'thread/status/changed',
        params: { threadId: staleThreadId, status: { type: 'idle' } },
      });
      const response = await app.inject({
        method: 'POST',
        url: '/api/system/codex-account/login',
        headers: session.headers,
        payload: { type: 'chatgptDeviceCode' },
      });
      loginStatus = response.statusCode;
    };
    const idempotencyKey = '00000000-0000-4000-8000-000000000101';
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${startingThreadId}/turns`,
      headers: session.headers,
      payload: { text: 'race', idempotencyKey },
    });
    expect(loginStatus).toBe(202);
    expect(turn.statusCode).toBe(409);
    expect(turn.json()).toMatchObject({ error: { code: 'CODEX_ACCOUNT_LOGIN_PENDING' } });
    expect(repository.getIdempotent(`turn:${startingThreadId}`, idempotencyKey)).toBeUndefined();
  });

  it('keeps the login interlock fail-closed when upstream cancellation fails', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.failAccountLoginCancels = true;
    const started = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(started.statusCode).toBe(202);
    const cancel = await app.inject({
      method: 'DELETE',
      url: '/api/system/codex-account/login',
      headers: session.headers,
    });
    expect(cancel.statusCode).toBe(500);
    const idempotencyKey = '00000000-0000-4000-8000-000000000102';
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'still blocked', idempotencyKey },
    });
    expect(turn.json()).toMatchObject({ error: { code: 'CODEX_ACCOUNT_LOGIN_PENDING' } });
    expect(repository.getIdempotent(`turn:${threadId}`, idempotencyKey)).toBeUndefined();
  });

  it('keeps the login interlock fail-closed when Codex cannot find the login to cancel', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.accountLoginCancelStatus = 'notFound';
    const started = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(started.statusCode).toBe(202);
    const cancel = await app.inject({
      method: 'DELETE',
      url: '/api/system/codex-account/login',
      headers: session.headers,
    });
    expect(cancel.statusCode).toBe(409);
    expect(cancel.json()).toMatchObject({
      error: { code: 'CODEX_ACCOUNT_LOGIN_CANCEL_UNCONFIRMED' },
    });
    const idempotencyKey = '00000000-0000-4000-8000-000000000106';
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'still blocked after not found', idempotencyKey },
    });
    expect(turn.statusCode).toBe(409);
    expect(turn.json()).toMatchObject({ error: { code: 'CODEX_ACCOUNT_LOGIN_PENDING' } });
    expect(repository.getIdempotent(`turn:${threadId}`, idempotencyKey)).toBeUndefined();
  });

  it('keeps admission fail-closed after an ambiguous account login start failure', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.failNextRequestWith = new Error('APP_SERVER_REQUEST_TIMEOUT');
    const start = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(start.statusCode).toBe(500);
    const status = await app.inject({
      method: 'GET',
      url: '/api/system/codex-account/login',
      headers: { cookie: session.cookie },
    });
    expect(status.json()).toMatchObject({ data: { state: 'pending', loginId: null } });
    const idempotencyKey = '00000000-0000-4000-8000-000000000107';
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'blocked after ambiguous start', idempotencyKey },
    });
    expect(turn.statusCode).toBe(409);
    expect(turn.json()).toMatchObject({ error: { code: 'CODEX_ACCOUNT_LOGIN_PENDING' } });
    expect(repository.getIdempotent(`turn:${threadId}`, idempotencyKey)).toBeUndefined();

    appServer.emit({
      method: 'account/login/completed',
      params: { loginId: 'unrelated-login', success: true },
    });
    const afterUnrelatedCompletion = await app.inject({
      method: 'GET',
      url: '/api/system/codex-account/login',
      headers: { cookie: session.cookie },
    });
    expect(afterUnrelatedCompletion.json()).toMatchObject({
      data: { state: 'pending', loginId: null },
    });
    const secondTurn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'still blocked after unrelated completion',
        idempotencyKey: '00000000-0000-4000-8000-000000000109',
      },
    });
    expect(secondTurn.statusCode).toBe(409);
  });

  it('releases timed-out login admission only after Codex confirms cancellation', async () => {
    const { app, appServer, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      5,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const started = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(started.statusCode).toBe(202);
    await expect
      .poll(
        () =>
          appServer.requests.filter((request) => request.method === 'account/login/cancel').length,
      )
      .toBe(1);
    expect(
      appServer.requests.filter((request) => request.method === 'account/login/cancel'),
    ).toContainEqual({ method: 'account/login/cancel', params: { loginId: 'login-1' } });
    const status = await app.inject({
      method: 'GET',
      url: '/api/system/codex-account/login',
      headers: { cookie: session.cookie },
    });
    expect(status.json()).toMatchObject({
      data: { state: 'failed', message: 'Account login expired.' },
    });
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'continue after timeout',
        idempotencyKey: '00000000-0000-4000-8000-000000000103',
      },
    });
    expect(turn.statusCode).toBe(202);
  });

  it('keeps timed-out login admission blocked when Codex cancellation fails', async () => {
    const { app, appServer, repository, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      5,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.failAccountLoginCancels = true;
    const started = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(started.statusCode).toBe(202);
    await expect
      .poll(
        () =>
          appServer.requests.filter((request) => request.method === 'account/login/cancel').length,
      )
      .toBe(1);
    const status = await app.inject({
      method: 'GET',
      url: '/api/system/codex-account/login',
      headers: { cookie: session.cookie },
    });
    expect(status.json()).toMatchObject({ data: { state: 'pending', loginId: 'login-1' } });
    const idempotencyKey = '00000000-0000-4000-8000-000000000104';
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'still blocked after timeout', idempotencyKey },
    });
    expect(turn.statusCode).toBe(409);
    expect(turn.json()).toMatchObject({ error: { code: 'CODEX_ACCOUNT_LOGIN_PENDING' } });
    expect(repository.getIdempotent(`turn:${threadId}`, idempotencyKey)).toBeUndefined();
  });

  it('keeps admission fail-closed while the login start RPC has not returned an id', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const gate = appServer.blockAccountLoginStarts();
    const starting = app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    await gate.entered;
    const canceled = await app.inject({
      method: 'DELETE',
      url: '/api/system/codex-account/login',
      headers: session.headers,
    });
    expect(canceled.statusCode).toBe(409);
    expect(canceled.json()).toMatchObject({
      error: { code: 'CODEX_ACCOUNT_LOGIN_STARTING' },
    });
    const idempotencyKey = '00000000-0000-4000-8000-000000000105';
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'blocked while login starts', idempotencyKey },
    });
    expect(turn.statusCode).toBe(409);
    expect(repository.getIdempotent(`turn:${threadId}`, idempotencyKey)).toBeUndefined();
    gate.release();
    expect((await starting).statusCode).toBe(202);
    const finalCancel = await app.inject({
      method: 'DELETE',
      url: '/api/system/codex-account/login',
      headers: session.headers,
    });
    expect(finalCancel.statusCode).toBe(200);
    expect(finalCancel.json()).toMatchObject({ data: { state: 'idle' } });
  });

  it('rejects account login while a root turn, pending start, or subagent is active', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const turnGate = appServer.blockTurnStarts();
    const pendingTurn = app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'running',
        idempotencyKey: '00000000-0000-4000-8000-000000000100',
      },
    });
    await turnGate.entered;
    const pendingBusy = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(pendingBusy.json()).toMatchObject({ error: { code: 'CODEX_ACCOUNT_LOGIN_BUSY' } });
    turnGate.release();
    expect((await pendingTurn).statusCode).toBe(202);
    const activeBusy = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(activeBusy.json()).toMatchObject({ error: { code: 'CODEX_ACCOUNT_LOGIN_BUSY' } });
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-1', status: 'completed' } },
    });
    repository.upsertSubagent({
      id: 'login-blocking-child',
      rootThreadId: threadId,
      parentThreadId: threadId,
      agentPath: '/root/login-blocking-child',
      nickname: null,
      role: null,
      model: 'gpt-test',
      reasoningEffort: 'medium',
      status: 'running',
      message: null,
      startedAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      completedAt: null,
    });
    const subagentBusy = await app.inject({
      method: 'POST',
      url: '/api/system/codex-account/login',
      headers: session.headers,
      payload: { type: 'chatgptDeviceCode' },
    });
    expect(subagentBusy.json()).toMatchObject({ error: { code: 'CODEX_ACCOUNT_LOGIN_BUSY' } });
    expect(
      appServer.requests.filter((request) => request.method === 'account/login/start'),
    ).toHaveLength(0);
  });

  it('limits a verified relocation to reads of the registered historical thread', async () => {
    const { app, appServer, repository, projectPath, root } = await fixture();
    const { headers } = await login(app);
    const project = await createProject(app, projectPath, headers);
    const id = await createThread(app, project.id, headers);
    const previous = path.join(root, 'previous-location');
    await symlink(projectPath, previous, process.platform === 'win32' ? 'junction' : 'dir');
    repository.database
      .prepare('INSERT INTO relocated_thread_history VALUES(?,?,?,?)')
      .run(id, project.id, previous, projectPath);
    appServer.restart();
    appServer.setThreadCwd(id, previous);
    const read = () => app.inject({ url: '/api/threads/' + id, headers });
    expect((await read()).statusCode).toBe(200);
    appServer.restart();
    await (await import('node:fs/promises')).unlink(previous);
    await mkdir(previous);
    expect((await read()).statusCode).toBe(502);
  });
  it('rejects a stored project path after a symlink swap before app-server access', async () => {
    const { app, appServer, projectPath, root } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const original = `${projectPath}-original`;
    const outside = path.join(path.dirname(root), 'outside');
    await rename(projectPath, original);
    await mkdir(outside);
    await symlink(outside, projectPath, process.platform === 'win32' ? 'junction' : 'dir');
    const response = await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: { code: 'PROJECT_PATH_NO_LONGER_ALLOWED' },
    });
    expect(appServer.requests.some((item) => item.method === 'thread/list')).toBe(false);
    const caps = await app.inject({ url: '/api/system/capabilities', headers: session.headers });
    expect(caps.statusCode).toBe(200);
    const status = caps.json<{ appServerReady: boolean; warnings: string[] }>();
    expect(status.appServerReady).toBe(true);
    expect(status.warnings.join(' ')).toContain('папки проектов');
    expect(appServer.requests.some((item) => item.method === 'skills/list')).toBe(false);
  });

  it('rejects thread/list entries whose cwd does not exactly match the project', async () => {
    const { app, appServer, projectPath, root } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    appServer.addExternalThread(root);
    const response = await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ error: { code: 'APP_SERVER_CWD_MISMATCH' } });
  });

  it('serves persisted chat navigation during a transient app-server list outage', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.failNextRequestWith = new AppServerRequestError('notSent', 'APP_SERVER_UNAVAILABLE');

    const response = await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      data: [expect.objectContaining({ id: threadId, projectId: project.id, archived: false })],
      nextCursor: null,
    });
  });

  it('opens saved navigation and a recent chat snapshot without waiting for native discovery', async () => {
    const { app, appServer, projectPath, repository } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const listGate = appServer.blockThreadLists();
    const nativeList = app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    await listGate.entered;

    const navigation = await app.inject({
      method: 'GET',
      url: '/api/navigation',
      headers: { cookie: session.cookie },
    });
    const snapshot = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/snapshot`,
      headers: { cookie: session.cookie },
    });
    expect(navigation.statusCode).toBe(200);
    expect(navigation.json()).toMatchObject({
      data: {
        projects: [expect.objectContaining({ id: project.id })],
        threads: [expect.objectContaining({ id: threadId })],
      },
    });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json()).toMatchObject({
      data: { id: threadId },
      historyState: 'degraded',
      historyWarning: 'REFRESH_PENDING',
    });
    expect(snapshot.json()).not.toHaveProperty('subagents');
    listGate.release();
    await nativeList;

    for (const [id, status] of [
      ['finished-child', 'completed'],
      ['running-child', 'running'],
    ] as const) {
      repository.upsertSubagent({
        id,
        rootThreadId: threadId,
        parentThreadId: threadId,
        agentPath: `/root/${id}`,
        nickname: null,
        role: null,
        model: 'gpt-test',
        reasoningEffort: 'medium',
        status,
        message: null,
        startedAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        completedAt: status === 'completed' ? new Date().toISOString() : null,
      });
    }
    const detail = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(detail.json<{ subagents: Array<{ id: string }> }>().subagents).toEqual([
      expect.objectContaining({ id: 'running-child' }),
    ]);
  });

  it('returns safe journal history instead of raw app-server turns', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = (
      await app.inject({
        method: 'POST',
        url: '/api/threads',
        headers: session.headers,
        payload: { projectId: project.id },
      })
    ).json<{ data: { id: string } }>().data;
    appServer.setThreadTurns(thread.id, [
      { id: 'raw-turn', items: [{ type: 'reasoning', text: 'private chain of thought' }] },
    ]);
    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ data: { id: thread.id }, events: [] });
    expect(response.body).not.toContain('raw-turn');
    expect(response.body).not.toContain('private chain of thought');
    expect(response.json()).not.toHaveProperty('turns');
  });

  it('hydrates existing thread history once through a strict public item allowlist', async () => {
    const { app, appServer, repository, attachmentStore, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = { id: appServer.addExternalThread(projectPath) };
    await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    appServer.setThreadTurns(thread.id, [
      {
        id: 'historical-turn',
        status: 'completed',
        items: [
          {
            id: 'user',
            type: 'userMessage',
            content: [
              { type: 'text', text: 'hello token=supersecret' },
              { type: 'localImage', path: '/private/image.png' },
            ],
          },
          {
            id: 'agent',
            type: 'agentMessage',
            phase: 'final_answer',
            text: `safe answer from ${attachmentStore.root}/private-file.txt`,
          },
          { id: 'plan', type: 'plan', text: 'public plan' },
          {
            id: 'reasoning',
            type: 'reasoning',
            summary: ['public reasoning summary'],
            content: ['hidden chain of thought'],
          },
          {
            id: 'command',
            type: 'commandExecution',
            command: 'echo apiKey=command-secret',
            status: 'completed',
            aggregatedOutput: 'password=output-secret',
            cwd: projectPath,
            commandActions: [],
          },
          {
            id: 'files',
            type: 'fileChange',
            status: 'completed',
            changes: [
              {
                path: 'src/safe.ts',
                kind: { type: 'update' },
                diff: 'raw diff privateKey=diff-secret',
              },
            ],
          },
          {
            id: 'unknown',
            type: 'mcpToolCall',
            arguments: { secret: 'unknown-secret' },
          },
        ],
      },
    ]);

    const first = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}`,
      headers: { cookie: session.cookie },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      events: [],
      historyState: 'degraded',
      historyWarning: 'HISTORY_LOADING_DEFERRED',
    });
    await vi.waitFor(() => expect(repository.isThreadHistoryHydrated(thread.id)).toBe(true));

    const second = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}`,
      headers: { cookie: session.cookie },
    });
    const secondBody = second.json<{
      events: { id: number; kind: string }[];
      turnNavigation: { turnId: string; label: string }[];
    }>();
    const hydratedEvents = secondBody.events;
    expect(hydratedEvents.map((event) => event.kind)).toEqual([
      'user-message',
      'agent-message',
      'plan',
      'plan',
      'command',
      'file-change',
      'turn',
    ]);
    expect(second.body).toContain('public reasoning summary');
    expect(second.body).toContain('final_answer');
    expect(second.body).toContain('src/safe.ts');
    expect(second.body).not.toContain('hidden chain of thought');
    expect(second.body).not.toContain('raw diff');
    expect(second.body).not.toContain('unknown-secret');
    expect(second.body).not.toContain('command-secret');
    expect(second.body).not.toContain('output-secret');
    expect(second.body).not.toContain('/private/image.png');
    expect(second.body).not.toContain('supersecret');
    expect(second.body).not.toContain(attachmentStore.root);
    expect(second.body).toContain('[attachment-storage]/private-file.txt');
    expect(secondBody.turnNavigation).toEqual([
      expect.objectContaining({
        turnId: 'historical-turn',
        label: 'hello token[REDACTED]',
      }),
    ]);

    expect(
      appServer.requests
        .filter((request) => request.method === 'thread/read')
        .map((request) => request.params),
    ).toEqual([
      { threadId: thread.id, includeTurns: false },
      { threadId: thread.id, includeTurns: false },
    ]);
    expect(appServer.requests).toContainEqual({
      method: 'thread/turns/list',
      params: {
        threadId: thread.id,
        sortDirection: 'desc',
        itemsView: 'full',
        limit: 25,
      },
    });
  });

  it('uses an explicit hydration marker and merges history after a pre-hydration event', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = { id: appServer.addExternalThread(projectPath) };
    await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    repository.appendEvent({
      threadId: thread.id,
      turnId: null,
      kind: 'warning',
      phase: 'state',
      payload: { message: 'arrived before hydration' },
    });
    appServer.setThreadTurns(thread.id, [
      {
        id: 'historical-turn',
        status: 'completed',
        items: [
          {
            id: 'historical-user',
            type: 'userMessage',
            content: [{ type: 'text', text: 'historical text' }],
          },
        ],
      },
    ]);
    expect(repository.isThreadHistoryHydrated(thread.id)).toBe(false);
    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      events: [{ kind: 'warning', payload: { message: 'arrived before hydration' } }],
      historyState: 'degraded',
    });
    await vi.waitFor(() => expect(repository.isThreadHistoryHydrated(thread.id)).toBe(true));
    const hydrated = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}`,
      headers: { cookie: session.cookie },
    });
    expect(
      hydrated.json<{ events: { kind: string }[] }>().events.map((event) => event.kind),
    ).toEqual(['warning', 'user-message', 'turn']);
    expect(repository.isThreadHistoryHydrated(thread.id)).toBe(true);
  });

  it('recovers missed completed answers from native history after restart without duplicating them', async () => {
    const { app, appServer, repository, attachmentStore, projectPath } = await fixture(
      2,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { eventRetentionPerThread: 3 },
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const redactedAnswer = `finished from ${attachmentStore.root}/private-result.txt`;
    repository.appendEvent({
      threadId,
      turnId: 'identical-turn',
      kind: 'user-message',
      phase: 'completed',
      payload: { text: 'make the result' },
    });
    repository.appendEvent({
      threadId,
      turnId: 'missed-turn',
      kind: 'agent-message',
      phase: 'completed',
      payload: {
        text: 'finished from [attachment-storage]/private-result.txt',
        messagePhase: 'final_answer',
      },
    });
    appServer.setThreadTurns(threadId, [
      {
        id: 'missed-turn',
        status: 'completed',
        items: [
          {
            id: 'missed-user',
            type: 'userMessage',
            content: [{ type: 'text', text: 'make the result' }],
          },
          {
            id: 'phase-less-answer',
            type: 'agentMessage',
            text: 'phase-less final answer',
          },
          {
            id: 'missed-files',
            type: 'fileChange',
            status: 'completed',
            changes: [{ path: 'result/report.md', kind: { type: 'add' } }],
          },
        ],
      },
      {
        id: 'identical-turn',
        status: 'completed',
        items: [
          {
            id: 'first-identical-answer',
            type: 'agentMessage',
            phase: 'final_answer',
            text: redactedAnswer,
          },
          {
            id: 'second-identical-answer',
            type: 'agentMessage',
            phase: 'final_answer',
            text: redactedAnswer,
          },
        ],
      },
      {
        id: 'failed-turn',
        status: 'failed',
        items: [{ id: 'failed-answer', type: 'agentMessage', text: 'failed draft' }],
      },
      {
        id: 'interrupted-turn',
        status: 'interrupted',
        items: [{ id: 'interrupted-answer', type: 'agentMessage', text: 'interrupted draft' }],
      },
    ]);
    appServer.restart();

    const recovered = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });

    expect(recovered.statusCode).toBe(200);
    const recoveredEvents = recovered.json<{ events: SafeEvent[] }>().events;
    const answers = recoveredEvents.filter((event) => event.kind === 'agent-message');
    expect(answers).toHaveLength(3);
    expect(answers.every((event) => event.payload.messagePhase === 'final_answer')).toBe(true);
    expect(answers.map((event) => event.payload.text)).toContain('phase-less final answer');
    expect(answers.map((event) => event.payload.text)).not.toContain('failed draft');
    expect(answers.map((event) => event.payload.text)).not.toContain('interrupted draft');
    expect(JSON.stringify(answers)).not.toContain(attachmentStore.root);
    expect(JSON.stringify(answers)).toContain('[attachment-storage]/private-result.txt');
    expect(
      recoveredEvents.find(
        (event) => event.kind === 'file-change' && event.turnId === 'missed-turn',
      ),
    ).toMatchObject({
      phase: 'completed',
      payload: { changes: [{ path: 'result/report.md', kind: 'add' }] },
    });
    expect(recoveredEvents.filter((event) => event.kind === 'turn')).toHaveLength(4);

    for (let index = 0; index < 5; index += 1) {
      repository.appendEvent({
        threadId,
        turnId: null,
        kind: 'warning',
        phase: 'state',
        payload: { index },
      });
    }

    appServer.restart();
    const repeated = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(repeated.statusCode).toBe(200);
    const repeatedEvents = repeated.json<{ events: SafeEvent[] }>().events;
    expect(repeatedEvents.filter((event) => event.kind === 'agent-message')).toHaveLength(3);
    expect(repeatedEvents.filter((event) => event.kind === 'file-change')).toHaveLength(1);
    expect(
      repeatedEvents.find((event) => event.kind === 'turn' && event.turnId === 'missed-turn'),
    ).toMatchObject({ phase: 'completed', payload: { status: 'completed' } });
    expect(
      repeatedEvents.find((event) => event.kind === 'turn' && event.turnId === 'failed-turn'),
    ).toMatchObject({ phase: 'failed', payload: { status: 'failed' } });
    expect(
      repeatedEvents.find((event) => event.kind === 'turn' && event.turnId === 'interrupted-turn'),
    ).toMatchObject({ phase: 'completed', payload: { status: 'interrupted' } });

    appServer.emit({
      method: 'item/completed',
      params: {
        threadId,
        turnId: 'live-production-turn',
        item: {
          id: 'live-production-files',
          type: 'fileChange',
          status: 'completed',
          changes: [{ path: 'result/live.html', kind: { type: 'add' } }],
        },
      },
    });
    appServer.emit({
      method: 'turn/completed',
      params: {
        threadId,
        turn: { id: 'live-production-turn', status: 'completed', items: [] },
      },
    });
    for (let index = 0; index < 5; index += 1) {
      repository.appendEvent({
        threadId,
        turnId: null,
        kind: 'warning',
        phase: 'state',
        payload: { liveNoise: index },
      });
    }
    const retainedLiveEvents = repository.listEvents(threadId, 0);
    expect(
      retainedLiveEvents.find(
        (event) => event.kind === 'tool' && event.turnId === 'live-production-turn',
      ),
    ).toMatchObject({
      phase: 'completed',
      payload: {
        item: {
          id: 'live-production-files',
          type: 'fileChange',
          status: 'completed',
          changes: [{ path: 'result/live.html', kind: { type: 'add' } }],
        },
      },
    });
    expect(
      retainedLiveEvents.find(
        (event) => event.kind === 'turn' && event.turnId === 'live-production-turn',
      ),
    ).toMatchObject({
      phase: 'completed',
      payload: { turn: { id: 'live-production-turn', status: 'completed', items: [] } },
    });

    appServer.setThreadTurns(threadId, [
      {
        id: 'replacement-turn',
        status: 'completed',
        items: [{ id: 'replacement-answer', type: 'agentMessage', text: 'replacement' }],
      },
    ]);
    appServer.restart();
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/threads/${threadId}`,
          headers: { cookie: session.cookie },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        repository.database
          .prepare('SELECT COUNT(*) AS count FROM thread_history_event_state WHERE thread_id=?')
          .get(threadId) as { count: number }
      ).count,
    ).toBe(2);
  });

  it('does not let a stale initial hydration erase navigation appended while its read is pending', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = appServer.addExternalThread(projectPath);
    await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    appServer.setThreadTurns(threadId, [
      {
        id: 'stale-turn',
        status: 'completed',
        items: [{ type: 'userMessage', content: [{ type: 'text', text: 'stale task' }] }],
      },
    ]);
    const blockedRead = appServer.blockThreadReads();
    const hydration = app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    await blockedRead.entered;

    const steered = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/steer`,
      headers: session.headers,
      payload: { text: 'live instruction', expectedTurnId: 'live-turn' },
    });
    expect(steered.statusCode).toBe(202);
    expect(repository.listTurnNavigation(threadId)).toEqual([
      expect.objectContaining({ turnId: 'live-turn', label: 'live instruction' }),
    ]);

    blockedRead.release();
    const first = await hydration;
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ historyState: 'degraded' });
    await vi.waitFor(() => expect(repository.isThreadHistoryHydrated(threadId)).toBe(true));
    expect(repository.listTurnNavigation(threadId)).toEqual([
      expect.objectContaining({ label: 'live instruction' }),
    ]);

    appServer.setThreadTurns(threadId, [
      {
        id: 'live-turn',
        status: 'completed',
        items: [{ type: 'userMessage', content: [{ type: 'text', text: 'live instruction' }] }],
      },
    ]);
    const repaired = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(repaired.statusCode).toBe(200);
    expect(
      repaired.json<{ turnNavigation: { turnId: string; label: string }[] }>().turnNavigation,
    ).toEqual([expect.objectContaining({ turnId: 'live-turn', label: 'live instruction' })]);
    expect(repository.listTurnNavigation(threadId)).toHaveLength(1);
  });

  it('repairs the bounded turn navigation index once per app-server generation', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    repository.appendTurnNavigation({
      threadId,
      turnId: 'stale-turn',
      label: 'stale label',
    });
    appServer.setThreadTurns(threadId, [
      {
        id: 'turn-one',
        status: 'completed',
        items: [
          {
            type: 'userMessage',
            content: [{ type: 'text', text: 'first token=private' }],
          },
        ],
      },
      {
        id: 'turn-two',
        status: 'completed',
        items: [{ type: 'userMessage', content: [{ type: 'text', text: 'second task' }] }],
      },
    ]);
    appServer.restart();

    const first = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(first.statusCode).toBe(200);
    expect(
      first.json<{ turnNavigation: { turnId: string; label: string }[] }>().turnNavigation,
    ).toEqual([
      expect.objectContaining({ turnId: 'turn-one', label: 'first token[REDACTED]' }),
      expect.objectContaining({ turnId: 'turn-two', label: 'second task' }),
    ]);
    expect(repository.listTurnNavigation(threadId)).toHaveLength(2);

    const second = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json<{ turnNavigation: unknown[] }>().turnNavigation).toHaveLength(2);
    expect(
      appServer.requests.filter((request) => request.method === 'thread/turns/list'),
    ).toHaveLength(1);
    expect(
      appServer.requests.filter(
        (request) =>
          request.method === 'thread/read' &&
          (request.params as { includeTurns?: boolean }).includeTurns === true,
      ),
    ).toHaveLength(0);
  });

  it('persists separate live turn and steer navigation entries for the same turn id', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const started = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'first task',
        idempotencyKey: '12121212-1212-4212-8212-121212121212',
      },
    });
    expect(started.statusCode).toBe(202);
    const turnId = started.json<{ data: { turnId: string } }>().data.turnId;
    const steered = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/steer`,
      headers: session.headers,
      payload: { text: 'second instruction', expectedTurnId: turnId },
    });
    expect(steered.statusCode).toBe(202);
    expect(repository.listTurnNavigation(threadId)).toEqual([
      expect.objectContaining({ turnId, label: 'first task' }),
      expect.objectContaining({ turnId, label: 'second instruction' }),
    ]);
  });

  it('replays the full retained cap with bounded high-water pages and cursor-safe pending state', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = (
      await app.inject({
        method: 'POST',
        url: '/api/threads',
        headers: session.headers,
        payload: { projectId: project.id },
      })
    ).json<{ data: { id: string } }>().data;
    repository.markThreadHistoryHydrated(thread.id);
    for (let index = 0; index < 999; index += 1) {
      repository.appendEvent({
        threadId: thread.id,
        turnId: null,
        kind: 'warning',
        phase: 'state',
        payload: { index },
      });
    }
    const highWater = repository.eventHighWater(thread.id);
    const pending = repository.appendEvent({
      threadId: thread.id,
      turnId: 'pending-turn',
      kind: 'user-input',
      phase: 'state',
      payload: { request: { id: 'pending-request', status: 'pending' } },
    });
    const snapshot: number[] = [];
    let cursor = 0;
    while (cursor < highWater) {
      const page = repository.listEventPage(thread.id, cursor, highWater, 137);
      if (page.length === 0) break;
      snapshot.push(...page.map((event) => event.id));
      cursor = page.at(-1)!.id;
    }
    expect(snapshot).toHaveLength(999);
    expect(snapshot).not.toContain(pending.id);
    expect(repository.listEventPage(thread.id, highWater, pending.id)).toEqual([pending]);

    const allRetainedEvents = repository.listEvents(thread.id, 0);
    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}`,
      headers: { cookie: session.cookie },
    });
    const detail = response.json<{
      events: { id: number; kind: string; payload: unknown }[];
      eventCursor: number;
      historyTruncated: boolean;
      oldestEventId: number | null;
    }>();
    const events = detail.events;
    expect(events).toHaveLength(120);
    expect(events.map((event) => event.id)).toEqual(
      allRetainedEvents.slice(-120).map((event) => event.id),
    );
    expect(events.at(-1)).toMatchObject({
      id: pending.id,
      kind: 'user-input',
      payload: { request: { id: 'pending-request', status: 'pending' } },
    });
    expect(detail).toMatchObject({
      eventCursor: pending.id,
      historyTruncated: true,
      oldestEventId: events[0]!.id,
    });
    expect(repository.listEventPage(thread.id, detail.eventCursor, pending.id)).toEqual([]);

    const boundedRepository = new SqliteRepository(':memory:', 3);
    try {
      const boundedProject = boundedRepository.createProject({
        name: 'Bounded',
        path: projectPath,
        defaultModel: null,
        defaultReasoningEffort: null,
        defaultPermissionPreset: 'workspace-write',
      });
      const now = new Date().toISOString();
      boundedRepository.upsertThread({
        id: 'bounded-thread',
        projectId: boundedProject.id,
        name: null,
        preview: '',
        model: null,
        status: 'idle',
        activeTurnId: null,
        archived: false,
        instructionSources: [],
        createdAt: now,
        updatedAt: now,
      });
      const anchor = boundedRepository.appendEvent({
        threadId: 'bounded-thread',
        turnId: 'retained-anchor',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: 'retained task' },
      });
      const finalAnswerAnchor = boundedRepository.appendEvent({
        threadId: 'bounded-thread',
        turnId: 'retained-anchor',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'retained answer', messagePhase: 'final_answer' },
      });
      const fileChangeAnchor = boundedRepository.appendEvent({
        threadId: 'bounded-thread',
        turnId: 'retained-anchor',
        kind: 'file-change',
        phase: 'completed',
        payload: {
          status: 'completed',
          changes: [{ path: 'result/report.md', kind: 'add' }],
        },
      });
      for (let index = 0; index < 4; index += 1) {
        boundedRepository.appendEvent({
          threadId: 'bounded-thread',
          turnId: null,
          kind: 'warning',
          phase: 'state',
          payload: { afterAnchor: index },
        });
        boundedRepository.appendTurnNavigation({
          threadId: 'bounded-thread',
          turnId: `navigation-${index}`,
          label: `Navigation ${index}`,
        });
      }
      const retainedEvents = boundedRepository.listEvents('bounded-thread', 0);
      expect(retainedEvents).toHaveLength(6);
      expect(retainedEvents).toContainEqual(anchor);
      expect(retainedEvents).toContainEqual(finalAnswerAnchor);
      expect(retainedEvents).toContainEqual(fileChangeAnchor);
      const retainedNavigation = boundedRepository.listTurnNavigation('bounded-thread');
      expect(retainedNavigation).toHaveLength(3);
      expect(retainedNavigation[0]).toMatchObject({
        turnId: 'navigation-1',
        label: 'Navigation 1',
      });
    } finally {
      boundedRepository.database.close();
    }

    const invalidCursor = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}/events?after=not-a-number`,
      headers: { cookie: session.cookie },
    });
    expect(invalidCursor.statusCode).toBe(400);

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const readThroughPending = async (after: number, lastEventId?: number): Promise<string> => {
      const stream = await fetch(`${address}/api/threads/${thread.id}/events?after=${after}`, {
        headers: {
          cookie: session.cookie,
          ...(lastEventId === undefined ? {} : { 'last-event-id': String(lastEventId) }),
        },
      });
      expect(stream.status).toBe(200);
      const reader = stream.body?.getReader();
      expect(reader).toBeDefined();
      const decoder = new TextDecoder();
      let replay = '';
      while (!replay.includes(`id: ${pending.id}\n`)) {
        const chunk = await reader!.read();
        expect(chunk.done).toBe(false);
        replay += decoder.decode(chunk.value, { stream: true });
      }
      await reader!.cancel();
      return replay;
    };

    const queryReplay = await readThroughPending(allRetainedEvents[899]!.id);
    expect(queryReplay.match(/^id: /gm)).toHaveLength(100);
    expect(queryReplay).toContain(`id: ${pending.id}\nevent: user-input\n`);

    const headerReplay = await readThroughPending(
      allRetainedEvents[99]!.id,
      allRetainedEvents[949]!.id,
    );
    expect(headerReplay.match(/^id: /gm)).toHaveLength(50);
  }, 10_000);

  it('pages retained thread history backwards without gaps or duplicate boundary events', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const retained = Array.from({ length: 45 }, (_, index) =>
      repository.appendEvent({
        threadId,
        turnId: `history-turn-${index}`,
        kind: 'user-message',
        phase: 'completed',
        payload: { text: `history message ${index}` },
      }),
    );

    const first = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/history?before=${retained.at(-1)!.id + 1}&limit=20`,
      headers: { cookie: session.cookie },
    });
    expect(first.statusCode).toBe(200);
    const firstPage = first.json<{
      events: SafeEvent[];
      oldestEventId: number | null;
      hasMore: boolean;
    }>();
    expect(firstPage.events.map((event) => event.id)).toEqual(
      retained.slice(-20).map((event) => event.id),
    );
    expect(firstPage.oldestEventId).toBe(retained[25]!.id);
    expect(firstPage.hasMore).toBe(true);

    const second = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/history?before=${firstPage.oldestEventId}&limit=20`,
      headers: { cookie: session.cookie },
    });
    const secondPage = second.json<{
      events: SafeEvent[];
      oldestEventId: number | null;
      hasMore: boolean;
    }>();
    expect(secondPage.events.map((event) => event.id)).toEqual(
      retained.slice(5, 25).map((event) => event.id),
    );
    expect(secondPage.hasMore).toBe(true);
    expect(
      firstPage.events.some((event) =>
        secondPage.events.some((olderEvent) => olderEvent.id === event.id),
      ),
    ).toBe(false);

    const final = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/history?before=${secondPage.oldestEventId}&limit=20`,
      headers: { cookie: session.cookie },
    });
    expect(final.json()).toEqual({
      events: retained.slice(0, 5),
      oldestEventId: retained[0]!.id,
      hasMore: false,
    });
  });

  it('returns a bounded conversational spine alongside a noisy recent tail', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const prompt = repository.appendEvent({
      threadId,
      turnId: 'older-turn',
      kind: 'user-message',
      phase: 'completed',
      payload: { text: 'Earlier user request' },
    });
    const reply = repository.appendEvent({
      threadId,
      turnId: 'older-turn',
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Earlier visible reply', messagePhase: 'commentary' },
    });
    const terminal = repository.appendEvent({
      threadId,
      turnId: 'older-turn',
      kind: 'turn',
      phase: 'completed',
      payload: { status: 'interrupted' },
    });
    for (let index = 0; index < 140; index += 1) {
      repository.appendEvent({
        threadId,
        turnId: 'noisy-turn',
        kind: 'tool',
        phase: 'completed',
        payload: { index },
      });
    }
    const detail = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json<{ events: SafeEvent[]; conversationEvents: SafeEvent[] }>();
    expect(body.events.some((event) => event.id === prompt.id)).toBe(false);
    expect(body.conversationEvents.map((event) => event.id)).toEqual([
      prompt.id,
      reply.id,
      terminal.id,
    ]);
  });

  it('bounds completed replies independently of final answers and interrupted terminals', async () => {
    const { repository, projectPath, app } = await fixture(
      2,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { eventRetentionPerThread: 3 },
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const reply = repository.appendEvent({
      threadId,
      turnId: 'retained-turn',
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Visible answer during work', messagePhase: 'commentary' },
    });
    const terminal = repository.appendEvent({
      threadId,
      turnId: 'retained-turn',
      kind: 'turn',
      phase: 'completed',
      payload: { status: 'interrupted' },
    });
    const finalAnswer = repository.appendEvent({
      threadId,
      turnId: 'earlier-completed-turn',
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Earlier final answer', messagePhase: 'final_answer' },
    });
    for (let index = 0; index < 10; index += 1) {
      repository.appendEvent({
        threadId,
        turnId: 'other-turn',
        kind: index < 5 ? 'agent-message' : 'warning',
        phase: index < 5 ? 'completed' : 'state',
        payload:
          index < 5 ? { text: `Newer commentary ${index}`, messagePhase: 'commentary' } : { index },
      });
    }
    const retainedIds = repository.listEvents(threadId, 0).map((event) => event.id);
    expect(retainedIds).toContain(finalAnswer.id);
    expect(retainedIds).toContain(terminal.id);
    expect(retainedIds).not.toContain(reply.id);
    expect(
      repository
        .listEvents(threadId, 0)
        .some(
          (event) => event.kind === 'agent-message' && event.payload.text === 'Newer commentary 4',
        ),
    ).toBe(true);
  });

  it('restores a previously pruned visible reply from native history only once', async () => {
    const { repository, projectPath, app } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const normalized = [
      {
        threadId,
        turnId: 'old-active-turn',
        kind: 'agent-message' as const,
        phase: 'completed' as const,
        payload: {
          text: 'Visible reply before a long noisy operation',
          messagePhase: 'commentary',
        },
      },
    ];
    const first = repository.reconcileThreadHistoryEvents(threadId, normalized);
    expect(first).toHaveLength(1);
    repository.database.prepare('DELETE FROM events WHERE id=?').run(first[0]!.id);

    const recovered = repository.reconcileThreadHistoryEvents(threadId, normalized);
    expect(recovered).toHaveLength(1);
    expect(repository.reconcileThreadHistoryEvents(threadId, normalized)).toHaveLength(0);
  });

  it('validates history page queries after confirming the thread exists', async () => {
    const { app, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);

    const missingThread = await app.inject({
      method: 'GET',
      url: '/api/threads/missing-thread/history?before=invalid&limit=1',
      headers: { cookie: session.cookie },
    });
    expect(missingThread.statusCode).toBe(404);
    expect(missingThread.json()).toMatchObject({ error: { code: 'THREAD_NOT_FOUND' } });

    for (const query of [
      '',
      '?before=0',
      '?before=invalid',
      '?before=1&limit=19',
      '?before=1&limit=201',
    ]) {
      const invalid = await app.inject({
        method: 'GET',
        url: `/api/threads/${threadId}/history${query}`,
        headers: { cookie: session.cookie },
      });
      expect(invalid.statusCode).toBe(400);
    }
  });

  it('reloads retained transcript boundaries for a noisy turn outside the recent event tail', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const turnId = 'older-noisy-turn';
    repository.appendTurnNavigation({ threadId, turnId, label: 'Older noisy task' });
    const user = repository.appendEvent({
      threadId,
      turnId,
      kind: 'user-message',
      phase: 'completed',
      payload: { text: 'Build the retained result' },
    });
    repository.appendEvent({
      threadId,
      turnId,
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Interim progress', messagePhase: 'commentary' },
    });
    const finalAnswer = repository.appendEvent({
      threadId,
      turnId,
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'The retained result is ready', messagePhase: 'final_answer' },
    });
    const fileChange = repository.appendEvent({
      threadId,
      turnId,
      kind: 'file-change',
      phase: 'completed',
      payload: { status: 'completed', changes: [{ path: 'result.md', kind: 'add' }] },
    });
    repository.appendEvent({
      threadId,
      turnId,
      kind: 'file-change',
      phase: 'delta',
      payload: { diff: 'must not be returned' },
    });
    const terminal = repository.appendEvent({
      threadId,
      turnId,
      kind: 'turn',
      phase: 'completed',
      payload: { status: 'completed' },
    });
    for (let index = 0; index < 140; index += 1) {
      repository.appendEvent({
        threadId,
        turnId: `newer-turn-${index}`,
        kind: 'warning',
        phase: 'state',
        payload: { index },
      });
    }

    const recent = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(recent.statusCode).toBe(200);
    expect(
      recent.json<{ events: SafeEvent[] }>().events.some((event) => event.turnId === turnId),
    ).toBe(false);

    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/turns/${turnId}/history`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ events: SafeEvent[] }>().events).toEqual([
      user,
      finalAnswer,
      fileChange,
      terminal,
    ]);
    expect(response.body).not.toContain('Interim progress');
    expect(response.body).not.toContain('must not be returned');
  });

  it('reserves transcript boundaries before filling a turn history page with file changes', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const turnId = 'file-change-heavy-turn';
    repository.appendTurnNavigation({ threadId, turnId, label: 'File-change-heavy task' });
    const user = repository.appendEvent({
      threadId,
      turnId,
      kind: 'user-message',
      phase: 'completed',
      payload: { text: 'Keep this prompt even after many file changes' },
    });
    const fileChanges = Array.from({ length: 220 }, (_, index) =>
      repository.appendEvent({
        threadId,
        turnId,
        kind: 'file-change',
        phase: 'completed',
        payload: { status: 'completed', changes: [{ path: `file-${index}.txt`, kind: 'add' }] },
      }),
    );
    const finalAnswer = repository.appendEvent({
      threadId,
      turnId,
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'All files are ready', messagePhase: 'final_answer' },
    });
    const terminal = repository.appendEvent({
      threadId,
      turnId,
      kind: 'turn',
      phase: 'completed',
      payload: { status: 'completed' },
    });

    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/turns/${turnId}/history`,
      headers: { cookie: session.cookie },
    });

    expect(response.statusCode).toBe(200);
    const events = response.json<{ events: SafeEvent[] }>().events;
    expect(events).toHaveLength(200);
    expect(events).toContainEqual(user);
    expect(events).toContainEqual(finalAnswer);
    expect(events).toContainEqual(terminal);
    expect(events.filter((event) => event.kind === 'file-change').map((event) => event.id)).toEqual(
      fileChanges.slice(-197).map((event) => event.id),
    );
    expect(new Set(events.map((event) => event.id))).toHaveProperty('size', 200);
    expect(events.map((event) => event.id)).toEqual(
      [...events.map((event) => event.id)].sort((left, right) => left - right),
    );
  });

  it('keeps the original prompt, latest final answer and terminal after more than 200 steering messages', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const turnId = 'steering-heavy-turn';
    repository.appendTurnNavigation({ threadId, turnId, label: 'Steering-heavy task' });
    const originalPrompt = repository.appendEvent({
      threadId,
      turnId,
      kind: 'user-message',
      phase: 'completed',
      payload: { text: 'Original prompt must remain available' },
    });
    const fillers: SafeEvent[] = [];
    for (let index = 0; index < 220; index += 1) {
      fillers.push(
        repository.appendEvent({
          threadId,
          turnId,
          kind: 'user-message',
          phase: 'completed',
          payload: { text: `Steering message ${index}` },
        }),
      );
      fillers.push(
        repository.appendEvent({
          threadId,
          turnId,
          kind: 'file-change',
          phase: 'completed',
          payload: {
            status: 'completed',
            changes: [{ path: `steering-${index}.txt`, kind: 'add' }],
          },
        }),
      );
    }
    repository.appendEvent({
      threadId,
      turnId,
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Superseded final answer', messagePhase: 'final_answer' },
    });
    const latestFinal = repository.appendEvent({
      threadId,
      turnId,
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Latest final answer', messagePhase: 'final_answer' },
    });
    const terminal = repository.appendEvent({
      threadId,
      turnId,
      kind: 'turn',
      phase: 'completed',
      payload: { status: 'completed' },
    });

    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/turns/${turnId}/history`,
      headers: { cookie: session.cookie },
    });

    expect(response.statusCode).toBe(200);
    const events = response.json<{ events: SafeEvent[] }>().events;
    expect(events).toHaveLength(200);
    expect(events).toContainEqual(originalPrompt);
    expect(events).toContainEqual(latestFinal);
    expect(events).toContainEqual(terminal);
    expect(events.filter((event) => event.kind === 'agent-message')).toEqual([latestFinal]);
    expect(events.filter((event) => fillers.some((filler) => filler.id === event.id))).toEqual(
      fillers.slice(-197),
    );
    expect(events.map((event) => event.id)).toEqual(
      [...events.map((event) => event.id)].sort((left, right) => left - right),
    );
  });

  it('anchors identical steering rail entries to their exact retained user messages', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const turnId = 'identical-steering-turn';
    const identicalText = 'Check the same thing again';
    const firstUser = repository.appendEvent({
      threadId,
      turnId,
      kind: 'user-message',
      phase: 'completed',
      payload: { text: identicalText },
    });
    const firstNavigation = repository.appendTurnNavigation({
      threadId,
      turnId,
      label: identicalText,
    });
    const secondUser = repository.appendEvent({
      threadId,
      turnId,
      kind: 'user-message',
      phase: 'completed',
      payload: { text: identicalText },
    });
    const secondNavigation = repository.appendTurnNavigation({
      threadId,
      turnId,
      label: identicalText,
    });
    repository.appendEvent({
      threadId,
      turnId,
      kind: 'turn',
      phase: 'completed',
      payload: { status: 'completed' },
    });
    for (let index = 0; index < 140; index += 1) {
      repository.appendEvent({
        threadId,
        turnId: `newer-identical-${index}`,
        kind: 'warning',
        phase: 'state',
        payload: { index },
      });
    }

    const recent = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(recent.statusCode).toBe(200);
    expect(
      recent.json<{ events: SafeEvent[] }>().events.some((event) => event.turnId === turnId),
    ).toBe(false);

    for (const [navigationId, anchorEventId] of [
      [firstNavigation.id, firstUser.id],
      [secondNavigation.id, secondUser.id],
    ]) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/threads/${threadId}/turns/${turnId}/history?navigationId=${navigationId}`,
        headers: { cookie: session.cookie },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json<{ anchorEventId: number }>().anchorEventId).toBe(anchorEventId);
    }
  });

  it('does not let an outcome-unknown user state shift a completed navigation anchor', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const turnId = 'outcome-unknown-anchor-turn';
    const text = 'Retry this identical steering message';
    repository.appendEvent({
      threadId,
      turnId,
      kind: 'user-message',
      phase: 'state',
      payload: { text, outcomeUnknown: true },
    });
    const completedUser = repository.appendEvent({
      threadId,
      turnId,
      kind: 'user-message',
      phase: 'completed',
      payload: { text },
    });
    const navigation = repository.appendTurnNavigation({ threadId, turnId, label: text });
    repository.appendEvent({
      threadId,
      turnId,
      kind: 'turn',
      phase: 'completed',
      payload: { status: 'completed' },
    });

    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/turns/${turnId}/history?navigationId=${navigation.id}`,
      headers: { cookie: session.cookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ anchorEventId: number }>().anchorEventId).toBe(completedUser.id);
  });

  it('pins an older steering rail entry inside a capped turn history response', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const turnId = 'targeted-steering-heavy-turn';
    const original = repository.appendEvent({
      threadId,
      turnId,
      kind: 'user-message',
      phase: 'completed',
      payload: { text: 'Original targeted task' },
    });
    repository.appendTurnNavigation({
      threadId,
      turnId,
      label: 'Original targeted task',
    });
    const steerEvents: SafeEvent[] = [];
    const steerNavigation: TurnNavigationEntry[] = [];
    for (let index = 0; index < 220; index += 1) {
      const text = `Targeted steering message ${index}`;
      steerEvents.push(
        repository.appendEvent({
          threadId,
          turnId,
          kind: 'user-message',
          phase: 'completed',
          payload: { text },
        }),
      );
      steerNavigation.push(repository.appendTurnNavigation({ threadId, turnId, label: text }));
    }
    const finalAnswer = repository.appendEvent({
      threadId,
      turnId,
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Targeted work complete', messagePhase: 'final_answer' },
    });
    const terminal = repository.appendEvent({
      threadId,
      turnId,
      kind: 'turn',
      phase: 'completed',
      payload: { status: 'completed' },
    });
    const targetIndex = 5;

    const unanchored = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/turns/${turnId}/history`,
      headers: { cookie: session.cookie },
    });
    expect(unanchored.statusCode).toBe(200);
    expect(
      unanchored
        .json<{ events: SafeEvent[] }>()
        .events.some((event) => event.id === steerEvents[targetIndex]!.id),
    ).toBe(false);

    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/turns/${turnId}/history?navigationId=${steerNavigation[targetIndex]!.id}`,
      headers: { cookie: session.cookie },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ events: SafeEvent[]; anchorEventId: number }>();
    expect(body.anchorEventId).toBe(steerEvents[targetIndex]!.id);
    expect(body.events).toHaveLength(200);
    expect(body.events).toContainEqual(original);
    expect(body.events).toContainEqual(steerEvents[targetIndex]);
    expect(body.events).toContainEqual(finalAnswer);
    expect(body.events).toContainEqual(terminal);
    expect(body.events).not.toContainEqual(steerEvents[targetIndex + 1]);
  });

  it('recovers only the last phase-less agent message for a legacy completed turn', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const turnId = 'legacy-completed-turn';
    repository.appendEvent({
      threadId,
      turnId,
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Earlier legacy progress' },
    });
    const lastAgent = repository.appendEvent({
      threadId,
      turnId,
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Legacy final response' },
    });
    const terminal = repository.appendEvent({
      threadId,
      turnId,
      kind: 'turn',
      phase: 'completed',
      payload: { status: 'completed' },
    });

    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/turns/${turnId}/history`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ events: SafeEvent[] }>().events).toEqual([
      { ...lastAgent, payload: { ...lastAgent.payload, messagePhase: 'final_answer' } },
      terminal,
    ]);
    expect(response.body).not.toContain('Earlier legacy progress');
  });

  it('fails closed for unknown or cross-thread turn history', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const firstThreadId = await createThread(app, project.id, session.headers);
    const secondThreadId = await createThread(app, project.id, session.headers);
    const foreignNavigation = repository.appendTurnNavigation({
      threadId: secondThreadId,
      turnId: 'foreign-turn',
      label: 'Foreign turn',
    });
    repository.appendTurnNavigation({
      threadId: firstThreadId,
      turnId: 'navigation-only-turn',
      label: 'Navigation only turn',
    });

    for (const turnId of ['unknown-turn', 'foreign-turn']) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/threads/${firstThreadId}/turns/${turnId}/history`,
        headers: { cookie: session.cookie },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: { code: 'TURN_NOT_FOUND' } });
    }

    const navigationOnly = await app.inject({
      method: 'GET',
      url: `/api/threads/${firstThreadId}/turns/navigation-only-turn/history`,
      headers: { cookie: session.cookie },
    });
    expect(navigationOnly.statusCode).toBe(200);
    expect(navigationOnly.json()).toEqual({ events: [], anchorEventId: null });

    const crossThreadNavigation = await app.inject({
      method: 'GET',
      url: `/api/threads/${firstThreadId}/turns/navigation-only-turn/history?navigationId=${foreignNavigation.id}`,
      headers: { cookie: session.cookie },
    });
    expect(crossThreadNavigation.statusCode).toBe(404);
    expect(crossThreadNavigation.json()).toMatchObject({
      error: { code: 'TURN_NAVIGATION_NOT_FOUND' },
    });
  });

  it('returns every actionable pending interaction independently from the bounded event tail', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const createPending = (method: string, rpcRequestId: number) =>
      repository.createApproval({
        threadId,
        turnId: `interaction-turn-${rpcRequestId}`,
        rpcRequestId,
        method,
        summary: `Safe request ${rpcRequestId}`,
        details: { apiKey: 'raw-secret-must-not-leak' },
      });
    const approval = createPending('item/commandExecution/requestApproval', 301);
    const userInput = createPending('item/tool/requestUserInput', 302);
    const permission = createPending('item/permissions/requestApproval', 303);
    const reconstructed = createPending('item/fileChange/requestApproval', 304);
    const startEvents = [
      repository.appendEvent({
        threadId,
        turnId: approval.turnId,
        kind: 'approval',
        phase: 'state',
        payload: { approval: { id: approval.id, status: 'pending', summary: 'Safe approval' } },
      }),
      repository.appendEvent({
        threadId,
        turnId: userInput.turnId,
        kind: 'user-input',
        phase: 'state',
        payload: { request: { id: userInput.id, status: 'pending', questions: [] } },
      }),
      repository.appendEvent({
        threadId,
        turnId: permission.turnId,
        kind: 'permission-approval',
        phase: 'state',
        payload: { request: { id: permission.id, status: 'pending', reason: 'Safe reason' } },
      }),
    ];
    for (let index = 0; index < 130; index += 1) {
      repository.appendEvent({
        threadId,
        turnId: null,
        kind: 'warning',
        phase: 'state',
        payload: { index },
      });
    }

    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      events: SafeEvent[];
      pendingInteractionEvents: SafeEvent[];
      pendingInteractionsTruncated: boolean;
    }>();
    expect(body.events).toHaveLength(120);
    expect(body.events.map((event) => event.id)).not.toEqual(
      expect.arrayContaining(startEvents.map((event) => event.id)),
    );
    expect(body.pendingInteractionEvents).toHaveLength(4);
    expect(body.pendingInteractionEvents.slice(0, 3)).toEqual(startEvents);
    expect(body.pendingInteractionEvents[3]).toMatchObject({
      id: 0,
      kind: 'approval',
      phase: 'state',
      payload: { approval: { id: reconstructed.id, status: 'pending' } },
    });
    expect(body.pendingInteractionsTruncated).toBe(false);
    expect(response.body).not.toContain('raw-secret-must-not-leak');
  });

  it('returns unhealthy status when the pinned app-server is unavailable', async () => {
    const { app, appServer } = await fixture();
    appServer.ready = false;
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ status: 'degraded', appServerReady: false });
  });

  it('persists turn status and native thread name projections from notifications', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);

    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-projection', status: 'inProgress', items: [] } },
    });
    expect(repository.getThread(threadId)?.status).toBe('active');

    appServer.emit({
      method: 'thread/name/updated',
      params: { threadId, threadName: 'Native first topic' },
    });
    expect(repository.getThread(threadId)?.name).toBe('Native first topic');

    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-projection', status: 'completed', items: [] } },
    });
    expect(repository.getThread(threadId)?.status).toBe('idle');

    appServer.emit({
      method: 'thread/status/changed',
      params: { threadId, status: { type: 'systemError' } },
    });
    expect(repository.getThread(threadId)?.status).toBe('systemError');

    const history = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(history.statusCode).toBe(200);
    expect(history.json<{ data: { name: string; status: string } }>().data).toMatchObject({
      name: 'Native first topic',
      status: 'systemError',
    });
  });

  it('generates and persists a semantic name after the first completed task', async () => {
    const generate = vi.fn(async () => 'Расхождение статистики передач');
    const titleGenerator: ThreadTitleGenerator = { generate };
    const { app, appServer, repository, projectPath } = await fixture(
      2,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      titleGenerator,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const started = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Проверь как статистику по фильтру за 5 число показывает 22 передачи',
        idempotencyKey: '11600000-0000-4000-8000-000000000001',
      },
    });
    const turnId = started.json<{ data: { turnId: string } }>().data.turnId;

    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
    });

    await vi.waitFor(() => {
      expect(repository.getThread(threadId)?.name).toBe('Расхождение статистики передач');
    });
    expect(generate).toHaveBeenCalledWith({
      prompt: 'Проверь как статистику по фильтру за 5 число показывает 22 передачи',
      model: 'gpt-test',
    });
    expect(appServer.requests).toContainEqual({
      method: 'thread/name/set',
      params: { threadId, name: 'Расхождение статистики передач' },
    });
    expect(repository.listEvents(threadId, 0)).toContainEqual(
      expect.objectContaining({
        kind: 'thread',
        payload: { threadId, threadName: 'Расхождение статистики передач' },
      }),
    );

    appServer.emit({
      method: 'thread/name/updated',
      params: { threadId, threadName: 'Проверь как статистику по фильтру' },
    });
    expect(repository.getThread(threadId)?.name).toBe('Расхождение статистики передач');
  });

  it('does not overwrite a manual rename while semantic title generation is running', async () => {
    let finishTitle: (title: string | null) => void = () => undefined;
    const generate = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          finishTitle = resolve;
        }),
    );
    const { app, appServer, repository, projectPath } = await fixture(
      2,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { generate },
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const started = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Проверь статистику передач за пятое число',
        idempotencyKey: '11600000-0000-4000-8000-000000000002',
      },
    });
    const turnId = started.json<{ data: { turnId: string } }>().data.turnId;
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
    });
    await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());

    const renamed = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${threadId}`,
      headers: session.headers,
      payload: { name: 'Проверка статистики' },
    });
    expect(renamed.statusCode).toBe(200);
    finishTitle('Расхождение статистики передач');

    await vi.waitFor(() => {
      expect(repository.getThread(threadId)?.name).toBe('Проверка статистики');
    });
    expect(
      appServer.requests.filter(
        (request) =>
          request.method === 'thread/name/set' &&
          (request.params as { name?: string }).name === 'Расхождение статистики передач',
      ),
    ).toHaveLength(0);
  });

  it('keeps a confirmed live turn active across stale list and thread-status snapshots', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-live', status: 'inProgress', items: [] } },
    });

    appServer.setThreadStatus(threadId, 'notLoaded');
    const listed = await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json<{ data: Thread[] }>().data).toEqual([
      expect.objectContaining({ id: threadId, status: 'active', activeTurnId: 'turn-live' }),
    ]);

    appServer.emit({
      method: 'thread/status/changed',
      params: { threadId, status: { type: 'idle' } },
    });
    expect(repository.getThread(threadId)).toMatchObject({
      status: 'active',
      activeTurnId: 'turn-live',
    });
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
      upgradeDrain: { activeTurns: 1 },
    });

    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-live', status: 'completed', items: [] } },
    });
    expect(repository.getThread(threadId)).toMatchObject({ status: 'idle', activeTurnId: null });
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
      upgradeDrain: { activeTurns: 0 },
    });
  });

  it('interrupts stale subagents but preserves root capacity until disconnect recovery', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const persistedOnlyThreadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-disconnected', status: 'inProgress', items: [] } },
    });
    repository.upsertSubagent({
      id: 'child-disconnected',
      rootThreadId: threadId,
      parentThreadId: threadId,
      agentPath: '/root/child-disconnected',
      nickname: 'Disconnected child',
      role: null,
      model: 'gpt-test',
      reasoningEffort: 'medium',
      status: 'running',
      message: 'working',
      startedAt: '2026-10-02T10:00:00.000Z',
      lastActivityAt: '2026-10-02T10:00:01.000Z',
      completedAt: null,
    });
    repository.updateThreadRuntime(persistedOnlyThreadId, {
      status: 'active',
      activeTurnId: null,
    });

    appServer.disconnect();

    expect(repository.getThread(threadId)).toMatchObject({
      status: 'notLoaded',
      activeTurnId: null,
    });
    expect(repository.getSubagent('child-disconnected')).toMatchObject({ status: 'interrupted' });
    expect(repository.getThread(persistedOnlyThreadId)).toMatchObject({
      status: 'notLoaded',
      activeTurnId: null,
    });
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(503);
    expect(health.json()).toMatchObject({
      upgradeDrain: { activeTurns: 1, activeSubagents: 0, activeExecutionUnits: 1 },
    });
    const disconnectEvents = repository.listEvents(threadId, 0);
    expect(disconnectEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'thread',
          phase: 'state',
          payload: {
            threadRuntime: { status: 'notLoaded', activeTurnId: null },
            appServerDisconnected: true,
          },
        }),
      ]),
    );
    expect(
      disconnectEvents.find((event) => event.kind === 'error' && event.phase === 'failed'),
    ).toMatchObject({ payload: { code: 'APP_SERVER_DISCONNECTED' } });
    expect(disconnectEvents.find((event) => event.kind === 'subagent')?.payload.subagent).toEqual(
      expect.objectContaining({ id: 'child-disconnected', status: 'interrupted' }),
    );
    expect(repository.listEvents(persistedOnlyThreadId, 0)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'thread',
          phase: 'state',
          payload: {
            threadRuntime: { status: 'notLoaded', activeTurnId: null },
            appServerDisconnected: true,
          },
        }),
      ]),
    );
  });

  it('recovers an active turn id from authoritative history after reconnect', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.setThreadUpdatedAt(threadId, Math.floor(Date.now() / 1_000) + 60);
    appServer.setThreadStatus(threadId, 'active');
    appServer.setThreadTurns(threadId, [{ id: 'turn-recovered', status: 'inProgress', items: [] }]);
    appServer.restart();

    const history = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });

    expect(history.statusCode).toBe(200);
    expect(history.json<{ data: Thread }>().data).toMatchObject({
      status: 'active',
      activeTurnId: 'turn-recovered',
    });
    expect(repository.getThread(threadId)).toMatchObject({
      status: 'active',
      activeTurnId: 'turn-recovered',
    });
    expect(
      appServer.requests
        .filter((request) => request.method === 'thread/read')
        .slice(-1)
        .map((request) => request.params),
    ).toEqual([{ threadId, includeTurns: false }]);
    expect(
      appServer.requests.some(
        (request) =>
          request.method === 'thread/turns/list' &&
          (request.params as { itemsView?: string }).itemsView === 'notLoaded',
      ),
    ).toBe(true);
  });

  it('clears a stale native active status when every retained turn is terminal', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    repository.upsertSubagent({
      id: 'terminal-child',
      rootThreadId: threadId,
      parentThreadId: threadId,
      agentPath: '/root/terminal-child',
      nickname: 'Terminal child',
      role: null,
      model: 'gpt-test',
      reasoningEffort: 'medium',
      status: 'completed',
      message: 'done',
      startedAt: '2026-09-29T00:00:00.000Z',
      lastActivityAt: '2026-09-29T00:01:00.000Z',
      completedAt: '2026-09-29T00:01:00.000Z',
    });
    appServer.setThreadUpdatedAt(threadId, Date.parse('2026-09-29T00:00:30.000Z') / 1_000);
    appServer.setThreadStatus(threadId, 'active');
    appServer.setThreadTurns(threadId, [
      { id: 'turn-finished', status: 'completed', items: [] },
      { id: 'turn-interrupted', status: 'interrupted', items: [] },
    ]);
    repository.updateThreadRuntime(threadId, { status: 'active', activeTurnId: null });
    appServer.restart();

    const history = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });

    expect(history.statusCode).toBe(200);
    expect(history.json<{ data: Thread }>().data).toMatchObject({
      status: 'idle',
      activeTurnId: null,
    });
    const reconciledHistory = history.json<{
      eventCursor: number;
      events: Array<{ id: number; payload: Record<string, unknown> }>;
    }>();
    expect(reconciledHistory.eventCursor).toBe(reconciledHistory.events.at(-1)?.id);
    expect(reconciledHistory.events).toContainEqual(
      expect.objectContaining({
        kind: 'thread',
        payload: {
          threadRuntime: { status: 'idle', activeTurnId: null },
          appServerReconciled: true,
        },
      }),
    );
    expect(repository.getThread(threadId)).toMatchObject({ status: 'idle', activeTurnId: null });
  });

  it('supersedes a retained active runtime event with the reconciled post-restart snapshot', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    repository.appendEvent({
      threadId,
      turnId: null,
      kind: 'thread',
      phase: 'state',
      payload: { threadRuntime: { status: 'active', activeTurnId: null } },
    });
    repository.updateThreadRuntime(threadId, { status: 'notLoaded', activeTurnId: null });
    appServer.setThreadStatus(threadId, 'idle');
    appServer.restart();

    const history = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });

    expect(history.statusCode).toBe(200);
    const body = history.json<{
      data: Thread;
      eventCursor: number;
      events: Array<{ id: number; payload: Record<string, unknown> }>;
    }>();
    expect(body.data).toMatchObject({ status: 'idle', activeTurnId: null });
    expect(body.eventCursor).toBe(body.events.at(-1)?.id);
    expect(body.events.at(-1)?.payload).toEqual({
      threadRuntime: { status: 'idle', activeTurnId: null },
      appServerReconciled: true,
    });
  });

  it('keeps an unknown active root fail-closed without a complete child projection', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.setThreadUpdatedAt(threadId, Math.floor(Date.now() / 1_000) + 60);
    appServer.setThreadStatus(threadId, 'active');
    appServer.setThreadTurns(threadId, [{ id: 'turn-previous', status: 'completed', items: [] }]);
    appServer.restart();

    const history = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });

    expect(history.statusCode).toBe(200);
    expect(history.json<{ data: Thread }>().data).toMatchObject({
      status: 'active',
      activeTurnId: null,
    });
    expect(repository.getThread(threadId)).toMatchObject({ status: 'active', activeTurnId: null });
  });

  it('starts a root turn after detail reconciliation confirms active status belongs to a live child', async () => {
    const broker = new FakeResourceBroker();
    const { app, appServer, repository, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      broker,
    );
    const session = await login(app);
    await new Promise((resolve) => setImmediate(resolve));
    const limits = repository.getResourceLimits();
    repository.setResourceLimitDesired(
      { ...limits.desired, maxParallelAgents: 2 },
      limits.version,
      'applied',
    );
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const observedAt = '2026-10-06T10:00:00.000Z';
    appServer.addSubagentThread('live-detail-child', projectPath, 'active');
    repository.upsertSubagent({
      id: 'live-detail-child',
      rootThreadId: threadId,
      parentThreadId: threadId,
      agentPath: '/root/live-detail-child',
      nickname: 'Live child',
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: observedAt,
      lastActivityAt: observedAt,
      completedAt: null,
    });
    appServer.setThreadUpdatedAt(threadId, Math.floor(Date.now() / 1_000) + 60);
    appServer.setThreadStatus(threadId, 'active');
    appServer.setThreadTurns(threadId, [
      { id: 'turn-before-child', status: 'completed', items: [] },
    ]);
    repository.updateThreadRuntime(threadId, { status: 'active', activeTurnId: null });
    appServer.restart();

    const history = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });

    expect(history.statusCode).toBe(200);
    expect(history.json<{ data: Thread }>().data).toMatchObject({
      status: 'active',
      activeTurnId: null,
    });
    expect(
      appServer.requests.filter(
        (request) =>
          request.method === 'thread/read' &&
          (request.params as { threadId?: string }).threadId === threadId,
      ),
    ).toHaveLength(2);
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
      upgradeDrain: { activeTurns: 0, activeSubagents: 1, activeExecutionUnits: 1 },
    });

    const start = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'run beside the live child after opening the chat',
        idempotencyKey: '22100000-0000-4000-8000-000000000001',
      },
    });

    expect(start.statusCode).toBe(202);
    expect(start.json()).toMatchObject({ data: { status: 'started' } });
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
  });

  it('recovers a fresh native active turn even when older terminal children remain', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    repository.upsertSubagent({
      id: 'previous-child',
      rootThreadId: threadId,
      parentThreadId: threadId,
      agentPath: '/root/previous-child',
      nickname: 'Previous child',
      role: null,
      model: 'gpt-test',
      reasoningEffort: 'medium',
      status: 'completed',
      message: 'done',
      startedAt: '2026-09-29T00:00:00.000Z',
      lastActivityAt: '2026-09-29T00:01:00.000Z',
      completedAt: '2026-09-29T00:01:00.000Z',
    });
    appServer.setThreadUpdatedAt(threadId, Math.floor(Date.now() / 1_000) + 60);
    appServer.setThreadStatus(threadId, 'active');
    appServer.setThreadTurns(threadId, [
      { id: 'turn-previous', status: 'completed', items: [] },
      { id: 'turn-fresh', status: 'inProgress', items: [] },
    ]);
    appServer.restart();

    const history = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });

    expect(history.statusCode).toBe(200);
    expect(history.json<{ data: Thread }>().data).toMatchObject({
      status: 'active',
      activeTurnId: 'turn-fresh',
    });
  });

  it('does not retain a recovered turn when a newer terminal event wins the read race', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.setThreadStatus(threadId, 'active');
    appServer.setThreadTurns(threadId, [{ id: 'turn-racing', status: 'inProgress', items: [] }]);
    appServer.restart();
    const gate = appServer.blockThreadReads();

    const history = app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    await gate.entered;
    appServer.emit({
      method: 'thread/status/changed',
      params: { threadId, status: { type: 'idle' } },
    });
    gate.release();

    expect((await history).statusCode).toBe(200);
    expect(repository.getThread(threadId)).toMatchObject({ status: 'idle', activeTurnId: null });
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
      upgradeDrain: { activeTurns: 0, activeExecutionUnits: 0 },
    });
  });

  it('does not demote a native active root when its last observed child finishes', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'thread/status/changed',
      params: { threadId, status: { type: 'active' } },
    });
    appServer.emit({
      method: 'item/started',
      params: {
        threadId,
        turnId: 'turn-native',
        startedAtMs: Date.parse('2026-09-29T00:00:00.000Z'),
        item: {
          type: 'subAgentActivity',
          id: 'activity-native-child',
          agentThreadId: 'native-child',
          agentPath: '/root/native-child',
          kind: 'started',
        },
      },
    });
    appServer.emit({
      method: 'item/completed',
      params: {
        threadId,
        turnId: 'turn-native',
        completedAtMs: Date.parse('2026-09-29T00:00:01.000Z'),
        item: {
          type: 'subAgentActivity',
          id: 'activity-native-child',
          agentThreadId: 'native-child',
          agentPath: '/root/native-child',
          kind: 'completed',
        },
      },
    });

    expect(repository.getThread(threadId)).toMatchObject({ status: 'active', activeTurnId: null });
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
      upgradeDrain: { activeTurns: 1, activeExecutionUnits: 1 },
    });
    expect(
      repository
        .listEvents(threadId, 0)
        .filter((event) => event.kind === 'thread')
        .at(-1),
    ).toMatchObject({
      payload: { threadRuntime: { status: 'active', activeTurnId: null } },
    });
  });

  it('does not let a stale turn completion finish a newer active turn', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-old', status: 'inProgress', items: [] } },
    });
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-current', status: 'inProgress', items: [] } },
    });

    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-old', status: 'completed', items: [] } },
    });
    expect(repository.getThread(threadId)).toMatchObject({
      status: 'active',
      activeTurnId: 'turn-current',
    });
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
      upgradeDrain: { activeTurns: 1 },
    });
    expect(repository.listEvents(threadId, 0).at(-1)).toMatchObject({
      turnId: 'turn-old',
      kind: 'turn',
      phase: 'completed',
      payload: { runtime: false },
    });

    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-current', status: 'completed', items: [] } },
    });
    expect(repository.getThread(threadId)).toMatchObject({ status: 'idle', activeTurnId: null });
  });

  it('does not clear a newer turn while reconciling a failed command for the previous turn', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-old', status: 'inProgress', items: [] } },
    });
    appServer.setThreadStatus(threadId, 'idle');
    appServer.failSteerWith = new Error('APP_SERVER_REQUEST_FAILED');
    const gate = appServer.blockThreadReads();

    const steer = app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/steer`,
      headers: session.headers,
      payload: { text: 'continue', expectedTurnId: 'turn-old' },
    });
    await gate.entered;
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-current', status: 'inProgress', items: [] } },
    });
    gate.release();

    const response = await steer;
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: { code: 'TURN_COMMAND_OUTCOME_UNKNOWN' },
    });
    expect(repository.getThread(threadId)).toMatchObject({
      status: 'active',
      activeTurnId: 'turn-current',
    });
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
      upgradeDrain: { activeTurns: 1 },
    });
  });

  it('persists and broadcasts one sanitized steer message to two sessions', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const firstSession = await login(app);
    const secondSession = await login(app);
    const project = await createProject(app, projectPath, firstSession.headers);
    const threadId = await createThread(app, project.id, firstSession.headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-live', status: 'inProgress', items: [] } },
    });

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const connect = async (cookie: string) => {
      const response = await fetch(`${address}/api/threads/${threadId}/events?after=0`, {
        headers: { cookie },
      });
      expect(response.status).toBe(200);
      expect(response.body).not.toBeNull();
      return response.body!.getReader();
    };
    const readUntil = async (
      reader: ReadableStreamDefaultReader<Uint8Array>,
      marker: string,
    ): Promise<string> => {
      const decoder = new TextDecoder();
      let output = '';
      while (!output.includes(marker)) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        output += decoder.decode(chunk.value, { stream: true });
      }
      return output;
    };
    const [firstReader, secondReader] = await Promise.all([
      connect(firstSession.cookie),
      connect(secondSession.cookie),
    ]);
    await Promise.all([
      readUntil(firstReader, 'event: turn'),
      readUntil(secondReader, 'event: turn'),
    ]);

    const steered = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/steer`,
      headers: secondSession.headers,
      payload: { text: 'follow-up token=private-value', expectedTurnId: 'turn-live' },
    });
    expect(steered.statusCode).toBe(202);
    const liveCopies = await Promise.all([
      readUntil(firstReader, 'event: user-message'),
      readUntil(secondReader, 'event: user-message'),
    ]);
    await Promise.all([firstReader.cancel(), secondReader.cancel()]);
    expect(liveCopies).toHaveLength(2);
    for (const copy of liveCopies) {
      expect(copy).toContain('follow-up token[REDACTED]');
      expect(copy).not.toContain('private-value');
    }

    const replay = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: firstSession.cookie },
    });
    const userMessages = replay
      .json<{ events: SafeEvent[] }>()
      .events.filter((event) => event.kind === 'user-message');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]).toMatchObject({
      threadId,
      turnId: 'turn-live',
      payload: { text: 'follow-up token[REDACTED]' },
    });
    expect(
      repository.listEvents(threadId, 0).filter((event) => event.kind === 'user-message'),
    ).toHaveLength(1);
  });

  it('persists interrupt acknowledgement and keeps the turn active until Codex completes it', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-stop', status: 'inProgress', items: [] } },
    });

    const stopped = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/interrupt`,
      headers: session.headers,
      payload: { turnId: 'turn-stop' },
    });
    expect(stopped.statusCode).toBe(200);
    expect(repository.getThread(threadId)).toMatchObject({
      status: 'active',
      activeTurnId: 'turn-stop',
    });
    expect(repository.listEvents(threadId, 0).at(-1)).toMatchObject({
      turnId: 'turn-stop',
      kind: 'turn',
      phase: 'state',
      payload: { status: 'interruptRequested' },
    });
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
      upgradeDrain: { activeTurns: 1 },
    });

    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-stop', status: 'interrupted', items: [] } },
    });
    expect(repository.getThread(threadId)).toMatchObject({ status: 'idle', activeTurnId: null });
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
      upgradeDrain: { activeTurns: 0 },
    });
  });

  it('reconciles a stale interrupt target and returns an actionable conflict', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-stale', status: 'inProgress', items: [] } },
    });
    appServer.failNextRequestWith = new Error('APP_SERVER_REQUEST_FAILED');

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/interrupt`,
      headers: session.headers,
      payload: { turnId: 'turn-stale' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: {
        code: 'TURN_NOT_ACTIVE',
        message: 'Активная задача уже завершена или недоступна. Обновите чат.',
      },
    });
    expect(repository.getThread(threadId)).toMatchObject({ status: 'idle', activeTurnId: null });
  });

  it('keeps an ambiguous failed steer visible while the authoritative thread stays active', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-ambiguous', status: 'inProgress', items: [] } },
    });
    appServer.setThreadStatus(threadId, 'active');
    appServer.failSteerWith = new Error('APP_SERVER_REQUEST_TIMEOUT');

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/steer`,
      headers: session.headers,
      payload: { expectedTurnId: 'turn-ambiguous', text: 'check the uncertain result' },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: { code: 'TURN_COMMAND_OUTCOME_UNKNOWN' },
    });
    expect(repository.getThread(threadId)).toMatchObject({
      status: 'active',
      activeTurnId: 'turn-ambiguous',
    });
    expect(repository.listEvents(threadId, 0).at(-1)).toMatchObject({
      turnId: 'turn-ambiguous',
      kind: 'user-message',
      phase: 'state',
      payload: { text: 'check the uncertain result', outcomeUnknown: true },
    });
  });

  it('reports an ambiguous failed interrupt without declaring the active turn finished', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'turn/started',
      params: { threadId, turn: { id: 'turn-ambiguous-stop', status: 'inProgress', items: [] } },
    });
    appServer.setThreadStatus(threadId, 'active');
    appServer.failNextRequestWith = new Error('APP_SERVER_REQUEST_TIMEOUT');

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/interrupt`,
      headers: session.headers,
      payload: { turnId: 'turn-ambiguous-stop' },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: { code: 'TURN_COMMAND_OUTCOME_UNKNOWN' },
    });
    expect(repository.getThread(threadId)).toMatchObject({
      status: 'active',
      activeTurnId: 'turn-ambiguous-stop',
    });
  });

  it('stores one account runtime preference tuple on the server', async () => {
    const { app } = await fixture();
    const session = await login(app);
    const initial = await app.inject({
      method: 'GET',
      url: '/api/preferences/runtime',
      headers: { cookie: session.cookie },
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toMatchObject({
      data: {
        model: null,
        reasoningEffort: null,
        permissionPreset: 'workspace-write',
        approvalPolicy: 'on-request',
      },
    });

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/preferences/runtime',
      headers: session.headers,
      payload: {
        model: 'gpt-test',
        reasoningEffort: 'high',
        permissionPreset: 'full-access',
        approvalPolicy: 'never',
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      data: {
        model: 'gpt-test',
        reasoningEffort: 'high',
        permissionPreset: 'full-access',
        approvalPolicy: 'never',
      },
    });
    const replay = await app.inject({
      method: 'GET',
      url: '/api/preferences/runtime',
      headers: { cookie: session.cookie },
    });
    expect(replay.json()).toEqual(saved.json());
  });

  it('passes the selected model to the next new root turn', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'use selected model',
        model: 'gpt-5.6-sol',
        reasoningEffort: 'medium',
        idempotencyKey: '44000000-0000-4000-8000-000000000001',
      },
    });

    expect(response.statusCode).toBe(202);
    expect(
      appServer.requests.find((request) => request.method === 'turn/start')?.params,
    ).toMatchObject({ model: 'gpt-5.6-sol', effort: 'medium' });
  });

  it('preserves selected sandbox policies for restricted direct turns', async () => {
    const { app, appServer, projectPath } = await fixture(5);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const presets = ['read-only', 'workspace-write', 'full-access'] as const;
    for (const [index, permissionPreset] of presets.entries()) {
      const threadId = await createThread(app, project.id, session.headers);
      const response = await app.inject({
        method: 'POST',
        url: `/api/threads/${threadId}/turns`,
        headers: session.headers,
        payload: {
          text: `restricted ${permissionPreset}`,
          permissionPreset,
          idempotencyKey: `44000000-0000-4000-8000-00000000000${index + 2}`,
        },
      });
      expect(response.statusCode).toBe(202);
    }

    const starts = appServer.requests.filter((request) => request.method === 'turn/start');
    expect(starts).toHaveLength(3);
    expect(starts[0]?.params).toMatchObject({
      sandboxPolicy: { type: 'readOnly', networkAccess: true },
    });
    expect(starts[1]?.params).toMatchObject({
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [projectPath],
        networkAccess: true,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
      },
    });
    expect(starts[2]?.params).toMatchObject({
      sandboxPolicy: { type: 'dangerFullAccess' },
    });
  });

  it('preserves explicit host-admin presets across direct and queued cold resumes', async () => {
    const { app, appServer, projectPath } = await fixture(
      1,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { runnerMode: 'host-admin' },
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const activeThreadId = await createThread(app, project.id, session.headers);
    const queuedThreadId = await createThread(app, project.id, session.headers);
    const threadStarts = appServer.requests.filter((request) => request.method === 'thread/start');
    expect(threadStarts).toHaveLength(2);
    for (const request of threadStarts)
      expect(request.params).toMatchObject({ sandbox: 'workspace-write' });

    const active = await app.inject({
      method: 'POST',
      url: `/api/threads/${activeThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'host admin direct',
        permissionPreset: 'full-access',
        idempotencyKey: '44000000-0000-4000-8000-000000000005',
      },
    });
    expect(active.json()).toMatchObject({ data: { status: 'started' } });
    const queued = await app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'host admin queued',
        permissionPreset: 'full-access',
        approvalPolicy: 'never',
        model: 'gpt-6.1-sol',
        reasoningEffort: 'medium',
        idempotencyKey: '44000000-0000-4000-8000-000000000006',
      },
    });
    expect(queued.json()).toMatchObject({ data: { status: 'queued' } });
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);

    appServer.restart();
    appServer.setThreadStatus(activeThreadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId: activeThreadId, turn: { id: 'turn-1', status: 'completed' } },
    });
    await vi.waitFor(() => {
      expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(
        2,
      );
    });
    for (const request of appServer.requests.filter(
      (candidate) => candidate.method === 'turn/start',
    )) {
      expect(request.params).toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' } });
    }
    const queuedResume = appServer.requests.find((request) => request.method === 'thread/resume');
    expect(queuedResume?.params).toMatchObject({
      threadId: queuedThreadId,
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      model: 'gpt-6.1-sol',
      config: { model_reasoning_effort: 'medium' },
    });

    appServer.setThreadStatus(queuedThreadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId: queuedThreadId, turn: { id: 'turn-2', status: 'completed' } },
    });
    appServer.restart();
    const resumedDirect = await app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'host admin direct after restart',
        permissionPreset: 'read-only',
        approvalPolicy: 'untrusted',
        model: 'gpt-6-sol',
        reasoningEffort: 'high',
        idempotencyKey: '44000000-0000-4000-8000-000000000007',
      },
    });
    expect(resumedDirect.json()).toMatchObject({ data: { status: 'started' } });
    const resumes = appServer.requests.filter((request) => request.method === 'thread/resume');
    expect(resumes).toHaveLength(2);
    expect(resumes[1]?.params).toMatchObject({
      threadId: queuedThreadId,
      sandbox: 'read-only',
      approvalPolicy: 'untrusted',
      approvalsReviewer: 'user',
      model: 'gpt-6-sol',
      config: { model_reasoning_effort: 'high' },
    });
    expect(
      appServer.requests.filter((candidate) => candidate.method === 'turn/start').at(-1)?.params,
    ).toMatchObject({ sandboxPolicy: { type: 'readOnly', networkAccess: true } });
  });

  it('drains only new turns and reports pending plus active work in health', async () => {
    const { app, appServer, projectPath, upgradeDrainPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const key = '99999999-9999-4999-8999-999999999999';

    await writeFile(upgradeDrainPath, 'upgrade\n');
    const drainingHealth = await app.inject({ method: 'GET', url: '/api/health' });
    expect(drainingHealth.statusCode).toBe(200);
    expect(drainingHealth.json()).toMatchObject({
      upgradeDrain: {
        supported: true,
        requested: true,
        acceptingNewTurns: false,
        activeTurns: 0,
        pendingTurnStarts: 0,
        idle: true,
      },
    });
    const rejected = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'wait for upgrade', idempotencyKey: key },
    });
    expect(rejected.statusCode).toBe(503);
    expect(rejected.json()).toMatchObject({ error: { code: 'SERVICE_DRAINING' } });
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);

    const steered = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/steer`,
      headers: session.headers,
      payload: { text: 'still reachable', expectedTurnId: 'existing-turn' },
    });
    expect(steered.statusCode).toBe(202);

    await unlink(upgradeDrainPath);
    const gate = appServer.blockTurnStarts();
    const pendingTurn = app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'continue after upgrade', idempotencyKey: key },
    });
    await gate.entered;
    const pendingHealth = await app.inject({ method: 'GET', url: '/api/health' });
    expect(pendingHealth.json()).toMatchObject({
      upgradeDrain: {
        requested: false,
        acceptingNewTurns: true,
        activeTurns: 0,
        pendingTurnStarts: 1,
        idle: false,
      },
    });
    gate.release();
    expect((await pendingTurn).statusCode).toBe(202);
    const activeHealth = await app.inject({ method: 'GET', url: '/api/health' });
    expect(activeHealth.json()).toMatchObject({
      upgradeDrain: {
        requested: false,
        acceptingNewTurns: true,
        activeTurns: 1,
        pendingTurnStarts: 0,
        idle: false,
      },
    });
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-1', status: 'completed', items: [] } },
    });
    const idleHealth = await app.inject({ method: 'GET', url: '/api/health' });
    expect(idleHealth.json()).toMatchObject({
      upgradeDrain: {
        requested: false,
        acceptingNewTurns: true,
        activeTurns: 0,
        pendingTurnStarts: 0,
        idle: false,
      },
    });
  });

  it('enforces global turn capacity, releases on completion, and replays idempotent starts', async () => {
    const { app, appServer, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = (
      await app.inject({
        method: 'POST',
        url: '/api/threads',
        headers: session.headers,
        payload: { projectId: project.id },
      })
    ).json<{ data: { id: string } }>().data;
    const firstKey = '11111111-1111-4111-8111-111111111111';
    const first = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/turns`,
      headers: session.headers,
      payload: { text: 'first', idempotencyKey: firstKey },
    });
    expect(first.statusCode).toBe(202);
    const repeated = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/turns`,
      headers: session.headers,
      payload: { text: 'first', idempotencyKey: firstKey },
    });
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json()).toEqual(first.json());
    const saturated = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/turns`,
      headers: session.headers,
      payload: { text: 'second', idempotencyKey: '22222222-2222-4222-8222-222222222222' },
    });
    expect(saturated.statusCode).toBe(202);
    expect(saturated.json()).toMatchObject({
      data: { status: 'queued', queuedTurn: { position: 1, textPreview: 'second' } },
    });
    const queuedReplay = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/turns`,
      headers: session.headers,
      payload: { text: 'second', idempotencyKey: '22222222-2222-4222-8222-222222222222' },
    });
    expect(queuedReplay.statusCode).toBe(200);
    expect(queuedReplay.json()).toMatchObject({ data: { status: 'queued' } });
    appServer.emit({
      method: 'turn/completed',
      params: { threadId: thread.id, turn: { id: 'turn-1' } },
    });
    await vi.waitFor(() => {
      expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(
        2,
      );
    });
    const afterCompletion = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/turns`,
      headers: session.headers,
      payload: { text: 'third', idempotencyKey: '33333333-3333-4333-8333-333333333333' },
    });
    expect(afterCompletion.statusCode).toBe(202);
    expect(afterCompletion.json()).toMatchObject({
      data: { status: 'queued', queuedTurn: { position: 1 } },
    });
  });

  it('dispatches queued root turns FIFO and exposes the durable projection on reload', async () => {
    const { app, appServer, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const firstThreadId = await createThread(app, project.id, session.headers);
    const secondThreadId = await createThread(app, project.id, session.headers);
    const thirdThreadId = await createThread(app, project.id, session.headers);
    const start = (threadId: string, text: string, key: string) =>
      app.inject({
        method: 'POST',
        url: `/api/threads/${threadId}/turns`,
        headers: session.headers,
        payload: { text, idempotencyKey: key },
      });
    expect(
      (await start(firstThreadId, 'active', '10000000-0000-4000-8000-000000000001')).json(),
    ).toMatchObject({ data: { status: 'started' } });
    expect(
      (await start(secondThreadId, 'queued second', '10000000-0000-4000-8000-000000000002')).json(),
    ).toMatchObject({ data: { status: 'queued', queuedTurn: { position: 1 } } });
    expect(
      (await start(thirdThreadId, 'queued third', '10000000-0000-4000-8000-000000000002')).json(),
    ).toMatchObject({ data: { status: 'queued', queuedTurn: { position: 2 } } });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/threads/${thirdThreadId}`,
      headers: { cookie: session.cookie },
    });
    expect(detail.json()).toMatchObject({
      queuedTurns: [{ status: 'queued', position: 2, textPreview: 'queued third' }],
    });

    appServer.setThreadStatus(firstThreadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId: firstThreadId, turn: { id: 'turn-1' } },
    });
    await vi.waitFor(
      () => {
        const starts = appServer.requests.filter((request) => request.method === 'turn/start');
        expect(starts).toHaveLength(2);
        expect(starts[1]?.params).toMatchObject({ threadId: secondThreadId });
      },
      { timeout: 2_000 },
    );
    appServer.setThreadStatus(secondThreadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId: secondThreadId, turn: { id: 'turn-2' } },
    });
    await vi.waitFor(
      () => {
        const starts = appServer.requests.filter((request) => request.method === 'turn/start');
        expect(starts).toHaveLength(3);
        expect(starts[2]?.params).toMatchObject({ threadId: thirdThreadId });
      },
      { timeout: 2_000 },
    );
  });

  it('migrates legacy attachment cleanup tombstones to due-time scheduling without data loss', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-web-cleanup-migration-'));
    const databasePath = path.join(temp, 'legacy.sqlite3');
    const legacy = new DatabaseSync(databasePath);
    legacy.exec(`
      CREATE TABLE attachment_file_deletions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        storage_name TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX attachment_file_deletions_order_idx
        ON attachment_file_deletions(created_at,id);
      INSERT INTO attachment_file_deletions(
        id,project_id,thread_id,storage_name,attempts,created_at,updated_at
      ) VALUES(
        '00000000-0000-4000-8000-000000000099','legacy-project','legacy-thread',
        '00000000-0000-4000-8000-000000000099.txt',3,
        '2026-10-06T00:00:00.000Z','2026-10-06T00:01:00.000Z'
      );
    `);
    legacy.close();

    const migrated = new SqliteRepository(databasePath, 1_000);
    const columns = migrated.database
      .prepare('PRAGMA table_info(attachment_file_deletions)')
      .all() as unknown as { name: string }[];
    expect(columns.map((column) => column.name)).toContain('next_attempt_at');
    const index = migrated.database
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='attachment_file_deletions_order_idx'",
      )
      .get() as { sql: string };
    expect(index.sql.replaceAll(/\s+/gu, '').toLowerCase()).toContain(
      'onattachment_file_deletions(next_attempt_at,created_at,id)',
    );
    expect(migrated.listAttachmentFileDeletions()).toEqual([
      {
        id: '00000000-0000-4000-8000-000000000099',
        projectId: 'legacy-project',
        threadId: 'legacy-thread',
        storageName: '00000000-0000-4000-8000-000000000099.txt',
        attempts: 3,
        nextAttemptAt: 0,
        createdAt: '2026-10-06T00:00:00.000Z',
        updatedAt: '2026-10-06T00:01:00.000Z',
      },
    ]);
    migrated.close();
  });

  it('migrates existing projects as active and preserves their metadata', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-web-project-archive-migration-'));
    const databasePath = path.join(temp, 'legacy.sqlite3');
    const legacy = new DatabaseSync(databasePath);
    legacy.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        default_model TEXT,
        default_reasoning_effort TEXT,
        default_permission_preset TEXT NOT NULL CHECK(default_permission_preset IN ('read-only','workspace-write','full-access')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO projects(
        id,name,path,default_model,default_reasoning_effort,default_permission_preset,created_at,updated_at
      ) VALUES(
        '00000000-0000-4000-8000-000000000301','Legacy','/srv/projects/legacy',
        'gpt-test','high','workspace-write','2026-10-01T00:00:00.000Z','2026-10-02T00:00:00.000Z'
      );
    `);
    legacy.close();

    const migrated = new SqliteRepository(databasePath, 1_000);
    const columns = migrated.database.prepare('PRAGMA table_info(projects)').all() as unknown as {
      name: string;
      dflt_value: string | null;
    }[];
    expect(columns).toContainEqual(expect.objectContaining({ name: 'archived', dflt_value: '0' }));
    expect(migrated.listProjects()).toEqual([
      expect.objectContaining({
        id: '00000000-0000-4000-8000-000000000301',
        name: 'Legacy',
        archived: false,
        defaultModel: 'gpt-test',
        defaultReasoningEffort: 'high',
        defaultPermissionPreset: 'workspace-write',
      }),
    ]);
    expect(migrated.listProjects(true)).toEqual([]);
    const index = migrated.database
      .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='projects_archived_idx'")
      .get() as { sql: string };
    expect(index.sql.replaceAll(/\s+/gu, '').toLowerCase()).toContain(
      'onprojects(archived,namecollatenocase,id)',
    );
    migrated.close();
  });

  it('cancels only the addressed queued turn, releases attachments, audits and publishes the change', async () => {
    const { app, repository, attachmentStore, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const activeThreadId = await createThread(app, project.id, session.headers);
    const queuedThreadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'POST',
      url: `/api/threads/${activeThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'occupy capacity',
        idempotencyKey: '11000000-0000-4000-8000-000000000001',
      },
    });
    const upload = multipartFile('cancel.txt', 'text/plain', Buffer.from('cancel context'));
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/attachments`,
      headers: { ...session.headers, 'content-type': upload.contentType },
      payload: upload.body,
    });
    const attachment = uploaded.json<{ data: Attachment }>().data;
    const storedAttachment = repository.getAttachment(attachment.id)!;
    const queuedResponse = await app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'cancel me',
        attachmentIds: [attachment.id],
        idempotencyKey: '11000000-0000-4000-8000-000000000002',
      },
    });
    const queuedTurnId = queuedResponse.json<{ data: { queuedTurn: { id: number } } }>().data
      .queuedTurn.id;
    expect(repository.getAttachment(attachment.id)?.turnId).not.toBeNull();

    const wrongThread = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${activeThreadId}/queued-turns/${queuedTurnId}`,
      headers: session.headers,
    });
    expect(wrongThread.statusCode).toBe(404);
    expect(wrongThread.json()).toMatchObject({ error: { code: 'QUEUED_TURN_NOT_FOUND' } });
    expect(repository.getQueuedTurn(queuedTurnId)).toBeDefined();

    const queueEventsBefore = repository
      .listEvents(queuedThreadId, 0)
      .filter((event) => event.payload.queueChanged === true).length;
    const cancelled = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${queuedThreadId}/queued-turns/${queuedTurnId}`,
      headers: session.headers,
    });
    expect(cancelled.statusCode).toBe(204);
    expect(repository.getQueuedTurn(queuedTurnId)).toBeUndefined();
    expect(repository.claimQueuedTurn(queuedTurnId)).toBeUndefined();
    expect(repository.getAttachment(attachment.id)).toBeUndefined();
    expect(repository.hasAttachmentFileDeletion(attachment.id)).toBe(false);
    expect(repository.attachmentBytesForThread(queuedThreadId)).toBe(0);
    await expect(
      attachmentStore.read(project.id, queuedThreadId, storedAttachment.storageName),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      repository
        .listEvents(queuedThreadId, 0)
        .filter((event) => event.payload.queueChanged === true),
    ).toHaveLength(queueEventsBefore + 1);
    const audit = repository.database
      .prepare(
        "SELECT outcome,metadata_json FROM audit_events WHERE action='turn.queue.cancel' ORDER BY id DESC LIMIT 1",
      )
      .get() as { outcome: string; metadata_json: string };
    expect(audit.outcome).toBe('succeeded');
    expect(JSON.parse(audit.metadata_json)).toEqual({
      threadId: queuedThreadId,
      queuedTurnId,
      attachmentCount: 1,
    });
    const alreadyGone = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${queuedThreadId}/queued-turns/${queuedTurnId}`,
      headers: session.headers,
    });
    expect(alreadyGone.statusCode).toBe(404);
    expect(alreadyGone.json()).toMatchObject({ error: { code: 'QUEUED_TURN_NOT_FOUND' } });
  });

  it('persists failed queued attachment cleanup and reconciles it after restart', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-web-attachment-cleanup-'));
    const appServer = new FakeAppServer();
    const first = await fixture(
      1,
      undefined,
      (root) => new FailingRemoveAttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { temp, appServer },
    );
    const session = await login(first.app);
    const project = await createProject(first.app, first.projectPath, session.headers);
    const activeThreadId = await createThread(first.app, project.id, session.headers);
    const queuedThreadId = await createThread(first.app, project.id, session.headers);
    await first.app.inject({
      method: 'POST',
      url: `/api/threads/${activeThreadId}/turns`,
      headers: session.headers,
      payload: { text: 'active', idempotencyKey: '11500000-0000-4000-8000-000000000001' },
    });
    const upload = multipartFile('cleanup.txt', 'text/plain', Buffer.from('cleanup context'));
    const uploaded = await first.app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/attachments`,
      headers: { ...session.headers, 'content-type': upload.contentType },
      payload: upload.body,
    });
    const attachment = uploaded.json<{ data: Attachment }>().data;
    const storedAttachment = first.repository.getAttachment(attachment.id)!;
    const queued = await first.app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'cancel despite cleanup failure',
        attachmentIds: [attachment.id],
        idempotencyKey: '11500000-0000-4000-8000-000000000002',
      },
    });
    const queuedTurnId = queued.json<{ data: { queuedTurn: { id: number } } }>().data.queuedTurn.id;

    const cancelled = await first.app.inject({
      method: 'DELETE',
      url: `/api/threads/${queuedThreadId}/queued-turns/${queuedTurnId}`,
      headers: session.headers,
    });
    expect(cancelled.statusCode).toBe(204);
    expect(first.repository.getQueuedTurn(queuedTurnId)).toBeUndefined();
    expect(first.repository.getAttachment(attachment.id)).toBeUndefined();
    expect(first.repository.attachmentBytesForThread(queuedThreadId)).toBe(0);
    expect(first.repository.hasAttachmentFileDeletion(attachment.id)).toBe(true);
    expect(
      await first.attachmentStore.read(project.id, queuedThreadId, storedAttachment.storageName),
    ).toEqual(Buffer.from('cleanup context'));
    const cleanupAudit = first.repository.database
      .prepare(
        "SELECT outcome,metadata_json FROM audit_events WHERE action='attachment.file.delete' ORDER BY id DESC LIMIT 1",
      )
      .get() as { outcome: string; metadata_json: string };
    expect(cleanupAudit.outcome).toBe('failed');
    expect(JSON.parse(cleanupAudit.metadata_json)).toEqual({
      attachmentId: attachment.id,
      threadId: queuedThreadId,
      attempt: 1,
    });
    first.repository.database
      .prepare('UPDATE attachment_file_deletions SET next_attempt_at=? WHERE id=?')
      .run(Date.now() - 1, attachment.id);

    await first.app.close();
    openApps.splice(openApps.indexOf(first.app), 1);
    const second = await fixture(
      1,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { temp, appServer },
    );
    await vi.waitFor(() => {
      expect(second.repository.hasAttachmentFileDeletion(attachment.id)).toBe(false);
    });
    await expect(
      second.attachmentStore.read(project.id, queuedThreadId, storedAttachment.storageName),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('recovers a pre-cleanup cancellation tombstone after repository restart', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-web-cleanup-crash-window-'));
    const databasePath = path.join(temp, 'codex-web.sqlite3');
    const repository = new SqliteRepository(databasePath, 1_000);
    const projectPath = path.join(temp, 'projects', 'demo');
    await mkdir(projectPath, { recursive: true });
    const project = repository.createProject({
      name: 'Demo',
      path: projectPath,
      defaultModel: null,
      defaultReasoningEffort: null,
      defaultPermissionPreset: 'workspace-write',
    });
    const threadId = 'crash-window-cleanup-thread';
    const now = new Date().toISOString();
    repository.upsertThread({
      id: threadId,
      projectId: project.id,
      name: null,
      preview: '',
      model: null,
      status: 'idle',
      activeTurnId: null,
      archived: false,
      instructionSources: [],
      createdAt: now,
      updatedAt: now,
    });
    const attachmentStore = new AttachmentStore(path.join(temp, 'attachments'));
    const stored = await attachmentStore.write(
      project.id,
      threadId,
      'crash.txt',
      Buffer.from('survive until cleanup'),
    );
    repository.createAttachment({
      id: stored.id,
      threadId,
      name: 'crash.txt',
      mimeType: 'text/plain',
      kind: 'file',
      size: 21,
      storageName: stored.storageName,
    });
    const key = '11600000-0000-4000-8000-000000000001';
    const requestHashValue = 'crash-cleanup-hash';
    repository.reserveIdempotent(`turn:${threadId}`, key, requestHashValue);
    const queued = repository.enqueueTurn({
      threadId,
      idempotencyKey: key,
      requestHash: requestHashValue,
      request: { text: 'cancel before cleanup', attachmentIds: [stored.id], idempotencyKey: key },
      claimToken: `queued:${threadId}:${key}`,
    }).record;
    expect(repository.cancelQueuedTurn(threadId, queued.id).status).toBe('cancelled');
    expect(repository.hasAttachmentFileDeletion(stored.id)).toBe(true);
    repository.close();

    const appServer = new FakeAppServer();
    const restarted = await fixture(
      1,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { temp, appServer },
    );
    await vi.waitFor(() => {
      expect(restarted.repository.hasAttachmentFileDeletion(stored.id)).toBe(false);
    });
    await expect(
      restarted.attachmentStore.read(project.id, threadId, stored.storageName),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('backs off persistent cleanup failures so a newer healthy tombstone is not starved', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-web-cleanup-batch-'));
    const repository = new SqliteRepository(path.join(temp, 'codex-web.sqlite3'), 1_000);
    const now = new Date().toISOString();
    const dueAt = Date.now() - 1;
    const failingStorageNames = new Set<string>();
    const insert = repository.database.prepare(
      `INSERT INTO attachment_file_deletions(
         id,project_id,thread_id,storage_name,attempts,next_attempt_at,created_at,updated_at
       ) VALUES(?,?,?,?,?,?,?,?)`,
    );
    for (let index = 0; index < 17; index += 1) {
      const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      const storageName = `${id}.txt`;
      if (index < 16) failingStorageNames.add(storageName);
      insert.run(id, 'project', 'thread', storageName, index === 15 ? 16 : 0, dueAt, now, now);
    }
    repository.close();
    const appServer = new FakeAppServer();
    const healthyId = '00000000-0000-4000-8000-000000000016';
    const started = await fixture(
      1,
      undefined,
      (root) => new SelectiveFailRemoveAttachmentStore(root, failingStorageNames),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { temp, appServer },
    );
    await vi.waitFor(() => {
      expect(started.repository.hasAttachmentFileDeletion(healthyId)).toBe(false);
      const remaining = started.repository.database
        .prepare('SELECT COUNT(*) AS count FROM attachment_file_deletions')
        .get() as { count: number };
      expect(remaining.count).toBe(16);
    });
    const firstFailure = started.repository.database
      .prepare(
        "SELECT attempts,next_attempt_at FROM attachment_file_deletions WHERE id='00000000-0000-4000-8000-000000000000'",
      )
      .get() as { attempts: number; next_attempt_at: number };
    expect(firstFailure.attempts).toBe(1);
    expect(firstFailure.next_attempt_at).toBeGreaterThan(dueAt + 30_000);
    const cappedFailure = started.repository.database
      .prepare(
        "SELECT attempts,next_attempt_at FROM attachment_file_deletions WHERE id='00000000-0000-4000-8000-000000000015'",
      )
      .get() as { attempts: number; next_attempt_at: number };
    expect(cappedFailure.attempts).toBe(17);
    expect(cappedFailure.next_attempt_at).toBeGreaterThan(Date.now() + 3_500_000);
    expect(cappedFailure.next_attempt_at).toBeLessThanOrEqual(Date.now() + 3_600_000);
    const audited = started.repository.database
      .prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='attachment.file.delete'")
      .get() as { count: number };
    expect(audited.count).toBe(15);
  });

  it('protects queued-turn cancellation and validates its numeric identifier', async () => {
    const { app, repository, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const activeThreadId = await createThread(app, project.id, session.headers);
    const queuedThreadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'POST',
      url: `/api/threads/${activeThreadId}/turns`,
      headers: session.headers,
      payload: { text: 'active', idempotencyKey: '12000000-0000-4000-8000-000000000001' },
    });
    const queued = await app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/turns`,
      headers: session.headers,
      payload: { text: 'queued', idempotencyKey: '12000000-0000-4000-8000-000000000002' },
    });
    const queuedTurnId = queued.json<{ data: { queuedTurn: { id: number } } }>().data.queuedTurn.id;

    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/threads/${queuedThreadId}/queued-turns/${queuedTurnId}`,
        })
      ).statusCode,
    ).toBe(401);
    const missingCsrf = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${queuedThreadId}/queued-turns/${queuedTurnId}`,
      headers: { origin: 'https://codex.test', cookie: session.cookie },
    });
    expect(missingCsrf.statusCode).toBe(403);
    expect(missingCsrf.json()).toMatchObject({ error: { code: 'CSRF_REQUIRED' } });
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/threads/${queuedThreadId}/queued-turns/0`,
          headers: session.headers,
        })
      ).statusCode,
    ).toBe(400);
    expect(repository.getQueuedTurn(queuedTurnId)).toBeDefined();
  });

  it('makes queued dispatch claim and cancellation mutually exclusive without interrupting native work', async () => {
    const { app, appServer, repository, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const activeThreadId = await createThread(app, project.id, session.headers);
    const queuedThreadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'POST',
      url: `/api/threads/${activeThreadId}/turns`,
      headers: session.headers,
      payload: { text: 'active', idempotencyKey: '13000000-0000-4000-8000-000000000001' },
    });
    const queued = await app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/turns`,
      headers: session.headers,
      payload: { text: 'claim first', idempotencyKey: '13000000-0000-4000-8000-000000000002' },
    });
    const queuedTurnId = queued.json<{ data: { queuedTurn: { id: number } } }>().data.queuedTurn.id;
    expect(repository.claimQueuedTurn(queuedTurnId)?.status).toBe('dispatching');
    const nativeRequestsBefore = appServer.requests.length;

    const cancellation = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${queuedThreadId}/queued-turns/${queuedTurnId}`,
      headers: session.headers,
    });
    expect(cancellation.statusCode).toBe(409);
    expect(cancellation.json()).toMatchObject({
      error: { code: 'QUEUED_TURN_NOT_CANCELLABLE' },
    });
    expect(repository.getQueuedTurn(queuedTurnId)?.status).toBe('dispatching');
    expect(appServer.requests).toHaveLength(nativeRequestsBefore);
  });

  it('skips a queued follow-up for a busy thread and starts the oldest eligible thread', async () => {
    const { app, appServer, repository, projectPath } = await fixture(2);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const busyThreadId = await createThread(app, project.id, session.headers);
    const idleThreadId = await createThread(app, project.id, session.headers);
    const send = (threadId: string, text: string, idempotencyKey: string) =>
      app.inject({
        method: 'POST',
        url: `/api/threads/${threadId}/turns`,
        headers: session.headers,
        payload: { text, idempotencyKey },
      });
    await send(busyThreadId, 'active', '20000000-0000-4000-8000-000000000001');
    await send(busyThreadId, 'follow-up', '20000000-0000-4000-8000-000000000002');
    await send(idleThreadId, 'eligible', '20000000-0000-4000-8000-000000000003');

    await vi.waitFor(
      () => {
        const starts = appServer.requests.filter((request) => request.method === 'turn/start');
        expect(starts).toHaveLength(2);
        expect(starts[1]?.params).toMatchObject({ threadId: idleThreadId });
      },
      { timeout: 2_000 },
    );
    const busyQueue = await app.inject({
      method: 'GET',
      url: `/api/threads/${busyThreadId}/queued-turns`,
      headers: { cookie: session.cookie },
    });
    expect(busyQueue.json()).toMatchObject({ data: [{ textPreview: 'follow-up' }] });
    const queuedRecord = repository.listQueuedTurns(busyThreadId)[0];
    expect(queuedRecord).toBeDefined();
    expect(repository.claimQueuedTurn(queuedRecord!.id)).toBeDefined();
    const archive = await app.inject({
      method: 'POST',
      url: `/api/threads/${busyThreadId}/archive`,
      headers: session.headers,
    });
    expect(archive.statusCode).toBe(409);
    expect(archive.json()).toMatchObject({ error: { code: 'QUEUED_TURNS_PENDING' } });
    repository.requeueTurn(queuedRecord!.id);
  });

  it('reconciles a stale subagent before dispatching queued work for its root thread', async () => {
    const broker = new FakeResourceBroker();
    const { app, appServer, repository, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      broker,
    );
    const session = await login(app);
    await new Promise((resolve) => setImmediate(resolve));
    const limits = repository.getResourceLimits();
    repository.setResourceLimitDesired(
      { ...limits.desired, maxParallelAgents: 1 },
      limits.version,
      'applied',
    );
    const project = await createProject(app, projectPath, session.headers);
    const rootThreadId = await createThread(app, project.id, session.headers);
    const observedAt = '2026-10-05T10:00:00.000Z';
    appServer.addSubagentThread('stale-queued-child', projectPath, 'idle');
    repository.upsertSubagent({
      id: 'stale-queued-child',
      rootThreadId,
      parentThreadId: rootThreadId,
      agentPath: '/root/stale-queued-child',
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: observedAt,
      lastActivityAt: observedAt,
      completedAt: null,
    });

    const queued = await app.inject({
      method: 'POST',
      url: `/api/threads/${rootThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'start after stale child recovery',
        idempotencyKey: '21000000-0000-4000-8000-000000000001',
      },
    });

    expect(queued.statusCode).toBe(202);
    expect(queued.json()).toMatchObject({ data: { status: 'started' } });
    await vi.waitFor(
      () => {
        expect(
          appServer.requests.filter((request) => request.method === 'turn/start'),
        ).toHaveLength(1);
      },
      { timeout: 2_000 },
    );
    expect(
      appServer.requests.some(
        (request) =>
          request.method === 'thread/read' &&
          (request.params as { threadId?: string }).threadId === 'stale-queued-child',
      ),
    ).toBe(true);
    expect(repository.getSubagent('stale-queued-child')).toMatchObject({ status: 'interrupted' });
    expect(repository.listQueuedTurns(rootThreadId)).toHaveLength(0);
  });

  it('starts a new root turn beside a live child and queues only after the shared ceiling is full', async () => {
    const broker = new FakeResourceBroker();
    const { app, appServer, repository, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      broker,
    );
    const session = await login(app);
    await new Promise((resolve) => setImmediate(resolve));
    const limits = repository.getResourceLimits();
    repository.setResourceLimitDesired(
      { ...limits.desired, maxParallelAgents: 2 },
      limits.version,
      'applied',
    );
    const project = await createProject(app, projectPath, session.headers);
    const blockedThreadId = await createThread(app, project.id, session.headers);
    const eligibleThreadId = await createThread(app, project.id, session.headers);
    const observedAt = '2026-10-05T10:00:00.000Z';
    appServer.addSubagentThread('live-queued-child', projectPath, 'active');
    repository.upsertSubagent({
      id: 'live-queued-child',
      rootThreadId: blockedThreadId,
      parentThreadId: blockedThreadId,
      agentPath: '/root/live-queued-child',
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: observedAt,
      lastActivityAt: observedAt,
      completedAt: null,
    });

    const parallelRoot = await app.inject({
      method: 'POST',
      url: `/api/threads/${blockedThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'run beside the live child',
        idempotencyKey: '22000000-0000-4000-8000-000000000001',
      },
    });
    expect(parallelRoot.json()).toMatchObject({ data: { status: 'started' } });
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);

    const saturated = await app.inject({
      method: 'POST',
      url: `/api/threads/${eligibleThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'use the remaining slot',
        idempotencyKey: '22000000-0000-4000-8000-000000000002',
      },
    });
    expect(saturated.json()).toMatchObject({ data: { status: 'queued' } });
    await vi.waitFor(() => {
      expect(
        appServer.requests.some(
          (request) =>
            request.method === 'thread/read' &&
            (request.params as { threadId?: string }).threadId === 'live-queued-child',
        ),
      ).toBe(true);
    });
    expect(repository.getSubagent('live-queued-child')).toMatchObject({ status: 'running' });
    expect(repository.listQueuedTurns(eligibleThreadId)).toHaveLength(1);
  });

  it('throttles queued runtime reconciliation from the end of a slow authoritative read', async () => {
    const { app, appServer, repository, projectPath } = await fixture(2);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const rootThreadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'POST',
      url: `/api/threads/${rootThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'active root turn',
        idempotencyKey: '22500000-0000-4000-8000-000000000000',
      },
    });
    const gate = appServer.blockThreadReads();
    const queued = await app.inject({
      method: 'POST',
      url: `/api/threads/${rootThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'remain queued during a slow read',
        idempotencyKey: '22500000-0000-4000-8000-000000000001',
      },
    });
    expect(queued.json()).toMatchObject({ data: { status: 'queued' } });
    await gate.entered;

    const futureNow = Date.now() + 20_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(futureNow);
    try {
      gate.release();
      await vi.waitFor(() => {
        expect(
          appServer.requests.filter(
            (request) =>
              request.method === 'thread/read' &&
              (request.params as { threadId?: string }).threadId === rootThreadId,
          ),
        ).toHaveLength(1);
      });
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      expect(
        appServer.requests.filter(
          (request) =>
            request.method === 'thread/read' &&
            (request.params as { threadId?: string }).threadId === rootThreadId,
        ),
      ).toHaveLength(1);
      expect(repository.listQueuedTurns(rootThreadId)).toHaveLength(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps stale-looking queued work blocked when authoritative reconciliation fails', async () => {
    const broker = new FakeResourceBroker();
    const { app, appServer, repository, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      broker,
    );
    const session = await login(app);
    await new Promise((resolve) => setImmediate(resolve));
    const limits = repository.getResourceLimits();
    repository.setResourceLimitDesired(
      { ...limits.desired, maxParallelAgents: 1 },
      limits.version,
      'applied',
    );
    const project = await createProject(app, projectPath, session.headers);
    const rootThreadId = await createThread(app, project.id, session.headers);
    const observedAt = '2026-10-05T10:00:00.000Z';
    appServer.addSubagentThread('unreadable-queued-child', projectPath, 'idle');
    repository.upsertSubagent({
      id: 'unreadable-queued-child',
      rootThreadId,
      parentThreadId: rootThreadId,
      agentPath: '/root/unreadable-queued-child',
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: observedAt,
      lastActivityAt: observedAt,
      completedAt: null,
    });
    appServer.failNextRequestWith = new Error('thread/read unavailable');
    appServer.failNextRequestMethod = 'thread/read';

    const queued = await app.inject({
      method: 'POST',
      url: `/api/threads/${rootThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'stay queued on inconclusive recovery',
        idempotencyKey: '23000000-0000-4000-8000-000000000001',
      },
    });

    expect(queued.json()).toMatchObject({ data: { status: 'queued' } });
    await vi.waitFor(
      () => {
        expect(
          appServer.requests.filter((request) => request.method === 'thread/read'),
        ).toHaveLength(1);
      },
      { timeout: 2_000 },
    );
    expect(repository.getSubagent('unreadable-queued-child')).toMatchObject({ status: 'running' });
    expect(repository.listQueuedTurns(rootThreadId)).toHaveLength(1);
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
  });

  it('keeps queued attachment ownership until automatic dispatch binds the real turn', async () => {
    const { app, appServer, repository, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const firstThreadId = await createThread(app, project.id, session.headers);
    const queuedThreadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'active',
        idempotencyKey: '30000000-0000-4000-8000-000000000001',
      },
    });
    const upload = multipartFile('queued.txt', 'text/plain', Buffer.from('queued context'));
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/attachments`,
      headers: { ...session.headers, 'content-type': upload.contentType },
      payload: upload.body,
    });
    const attachment = uploaded.json<{ data: Attachment }>().data;
    const queued = await app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'use attachment',
        attachmentIds: [attachment.id],
        idempotencyKey: '30000000-0000-4000-8000-000000000002',
      },
    });
    expect(queued.json()).toMatchObject({ data: { status: 'queued' } });
    expect(repository.getAttachment(attachment.id)?.turnId).toBe(
      `queued:${queuedThreadId}:30000000-0000-4000-8000-000000000002`,
    );

    appServer.setThreadStatus(firstThreadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId: firstThreadId, turn: { id: 'turn-1' } },
    });
    await vi.waitFor(() => {
      expect(repository.getAttachment(attachment.id)?.turnId).toBe('turn-2');
    });
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(2);
  });

  it('recovers a persisted queued request on API startup without duplicate native starts', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-web-queue-restart-'));
    const appServer = new FakeAppServer();
    const first = await fixture(
      1,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { temp, appServer },
    );
    const session = await login(first.app);
    const project = await createProject(first.app, first.projectPath, session.headers);
    const firstThreadId = await createThread(first.app, project.id, session.headers);
    const queuedThreadId = await createThread(first.app, project.id, session.headers);
    await first.app.inject({
      method: 'POST',
      url: `/api/threads/${firstThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'active before restart',
        idempotencyKey: '40000000-0000-4000-8000-000000000001',
      },
    });
    await first.app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'survive restart',
        idempotencyKey: '40000000-0000-4000-8000-000000000002',
      },
    });
    await first.app.close();
    openApps.splice(openApps.indexOf(first.app), 1);
    appServer.setThreadStatus(firstThreadId, 'idle');

    const second = await fixture(
      1,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { temp, appServer },
    );
    await vi.waitFor(() => {
      const queuedStarts = appServer.requests.filter(
        (request) =>
          request.method === 'turn/start' &&
          (request.params as { clientUserMessageId?: string }).clientUserMessageId ===
            '40000000-0000-4000-8000-000000000002',
      );
      expect(queuedStarts).toHaveLength(1);
    });
    const replay = await second.app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'survive restart',
        idempotencyKey: '40000000-0000-4000-8000-000000000002',
      },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ data: { status: 'started' } });
  });

  it('reconciles a crash-window dispatch from native client message evidence without retrying', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-web-queue-ambiguous-'));
    const appServer = new FakeAppServer();
    const first = await fixture(
      1,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { temp, appServer },
    );
    const session = await login(first.app);
    const project = await createProject(first.app, first.projectPath, session.headers);
    const threadId = await createThread(first.app, project.id, session.headers);
    const key = '41000000-0000-4000-8000-000000000001';
    const requestHashValue = 'crash-window-hash';
    first.repository.reserveIdempotent(`turn:${threadId}`, key, requestHashValue);
    const queued = first.repository.enqueueTurn({
      threadId,
      idempotencyKey: key,
      requestHash: requestHashValue,
      request: { text: 'possibly delivered', attachmentIds: [], idempotencyKey: key },
      claimToken: `queued:${threadId}:${key}`,
    }).record;
    expect(first.repository.claimQueuedTurn(queued.id)).toBeDefined();
    appServer.setThreadTurns(threadId, [
      {
        id: 'native-turn-after-crash',
        status: 'completed',
        items: [{ type: 'userMessage', clientId: key, content: [] }],
      },
    ]);
    await first.app.close();
    openApps.splice(openApps.indexOf(first.app), 1);

    const second = await fixture(
      1,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { temp, appServer },
    );
    await vi.waitFor(() => {
      expect(second.repository.getQueuedTurn(queued.id)).toBeUndefined();
      expect(second.repository.getIdempotent(`turn:${threadId}`, key)).toMatchObject({
        state: 'completed',
        response: { data: { status: 'started', turnId: 'native-turn-after-crash' } },
      });
    });
    expect(
      appServer.requests.filter(
        (request) =>
          request.method === 'turn/start' &&
          (request.params as { clientUserMessageId?: string }).clientUserMessageId === key,
      ),
    ).toHaveLength(0);
  });

  it('keeps an unresolved crash outcome fail closed while other threads continue', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const otherThreadId = await createThread(app, project.id, session.headers);
    const key = '42000000-0000-4000-8000-000000000001';
    const requestHashValue = 'unknown-hash';
    repository.reserveIdempotent(`turn:${threadId}`, key, requestHashValue);
    const queued = repository.enqueueTurn({
      threadId,
      idempotencyKey: key,
      requestHash: requestHashValue,
      request: { text: 'review me', attachmentIds: [], idempotencyKey: key },
      claimToken: `queued:${threadId}:${key}`,
    }).record;
    repository.claimQueuedTurn(queued.id);
    repository.markQueuedTurnUnknown(queued.id, 'IDEMPOTENCY_OUTCOME_UNKNOWN');
    const visible = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/queued-turns`,
      headers: { cookie: session.cookie },
    });
    expect(visible.json()).toMatchObject({
      data: [
        {
          id: queued.id,
          status: 'needsReview',
          position: null,
          errorCode: 'IDEMPOTENCY_OUTCOME_UNKNOWN',
        },
      ],
    });

    const unavailableCancel = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/queued-turns/${queued.id}/cancel`,
      headers: session.headers,
    });
    expect(unavailableCancel.statusCode).toBe(404);
    expect(repository.getQueuedTurn(queued.id)?.status).toBe('unknown');

    const startsBeforeBlockedPost = appServer.requests.filter(
      (request) => request.method === 'turn/start',
    ).length;
    const blocked = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'must not pass an ambiguous predecessor',
        idempotencyKey: '42000000-0000-4000-8000-000000000002',
      },
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ error: { code: 'QUEUED_TURN_OUTCOME_UNKNOWN' } });
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(
      startsBeforeBlockedPost,
    );

    const followerKey = '42000000-0000-4000-8000-000000000003';
    expect(repository.reserveIdempotent(`turn:${threadId}`, followerKey, 'follower-hash')).toEqual({
      reserved: true,
    });
    const follower = repository.enqueueTurn({
      threadId,
      idempotencyKey: followerKey,
      requestHash: 'follower-hash',
      request: { text: 'already queued follower', attachmentIds: [], idempotencyKey: followerKey },
      claimToken: `queued:${threadId}:${followerKey}`,
    }).record;

    const otherKey = '42000000-0000-4000-8000-000000000004';
    const other = await app.inject({
      method: 'POST',
      url: `/api/threads/${otherThreadId}/turns`,
      headers: session.headers,
      payload: { text: 'independent thread', idempotencyKey: otherKey },
    });
    expect(other.statusCode).toBe(202);
    await vi.waitFor(() => {
      expect(
        appServer.requests.filter(
          (request) =>
            request.method === 'turn/start' &&
            (request.params as { clientUserMessageId?: string }).clientUserMessageId === otherKey,
        ),
      ).toHaveLength(1);
    });
    expect(repository.getQueuedTurn(follower.id)?.status).toBe('queued');
    expect(
      appServer.requests.filter(
        (request) =>
          request.method === 'turn/start' &&
          (request.params as { clientUserMessageId?: string }).clientUserMessageId === followerKey,
      ),
    ).toHaveLength(0);

    const archive = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/archive`,
      headers: session.headers,
    });
    expect(archive.statusCode).toBe(409);
    expect(archive.json()).toMatchObject({ error: { code: 'QUEUED_TURNS_PENDING' } });
    expect(repository.getQueuedTurn(queued.id)?.status).toBe('unknown');
  });

  it('manually reconciles exact native client-message evidence without another turn start', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const key = '43000000-0000-4000-8000-000000000001';
    const queued = seedUnknownQueuedTurn(repository, threadId, key, 'recover exact turn', true);
    appServer.setThreadTurns(threadId, [
      {
        id: 'native-recovered-turn',
        status: 'completed',
        items: [{ type: 'userMessage', clientId: key, content: [] }],
      },
      ...Array.from({ length: 30 }, (_, index) => ({
        id: `unrelated-${index}`,
        status: 'completed',
        items: [],
      })),
    ]);

    const rejectedWithoutCsrf = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/queued-turns/${queued.id}/reconcile`,
      headers: { origin: 'https://codex.test', cookie: session.cookie },
    });
    expect(rejectedWithoutCsrf.statusCode).toBe(403);

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/queued-turns/${queued.id}/reconcile`,
      headers: session.headers,
      payload: { action: 'dismissLocal' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      data: { status: 'resolved', turnId: 'native-recovered-turn' },
    });
    expect(repository.getQueuedTurn(queued.id)).toBeUndefined();
    expect(repository.getIdempotent(`turn:${threadId}`, key)).toMatchObject({
      state: 'completed',
      response: { data: { status: 'started', turnId: 'native-recovered-turn' } },
    });
    expect(repository.getThread(threadId)).toMatchObject({ status: 'idle', activeTurnId: null });
    expect(
      repository.database
        .prepare(
          "SELECT * FROM audit_events WHERE action='desktop.dispatch.full' AND json_extract(metadata_json,'$.turnId')='native-recovered-turn'",
        )
        .get(),
    ).toBeDefined();
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
    expect(
      appServer.requests.filter(
        (request) =>
          request.method === 'thread/turns/list' &&
          (request.params as { threadId?: string }).threadId === threadId,
      ).length,
    ).toBeGreaterThan(1);
    expect(
      appServer.requests.filter(
        (request) =>
          request.method === 'thread/read' &&
          (request.params as { threadId?: string; includeTurns?: boolean }).threadId === threadId &&
          (request.params as { includeTurns?: boolean }).includeTurns === true,
      ),
    ).toHaveLength(0);
    expect(
      repository.database
        .prepare("SELECT outcome FROM audit_events WHERE action='turn.queue.reconcile.manual'")
        .get(),
    ).toEqual({ outcome: 'succeeded' });
  });

  it('allows an absent ambiguous start to be hidden locally without claiming native cancellation', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-web-queue-local-dismiss-'));
    const appServer = new FakeAppServer();
    const first = await fixture(
      1,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { temp, appServer },
    );
    const firstSession = await login(first.app);
    const project = await createProject(first.app, first.projectPath, firstSession.headers);
    const threadId = await createThread(first.app, project.id, firstSession.headers);
    const key = '43000000-0000-4000-8000-000000000006';
    const queued = seedUnknownQueuedTurn(first.repository, threadId, key, 'safe to discard later');
    await first.app.close();
    openApps.splice(openApps.indexOf(first.app), 1);

    const second = await fixture(
      1,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { temp, appServer },
    );
    const session = await login(second.app);

    const checked = await second.app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/queued-turns/${queued.id}/reconcile`,
      headers: session.headers,
      payload: { action: 'check' },
    });
    expect(checked.statusCode).toBe(200);
    expect(checked.json()).toEqual({
      data: { status: 'stillNeedsReview', reason: 'notFound', canDismissLocal: true },
    });

    const cancelled = await second.app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/queued-turns/${queued.id}/reconcile`,
      headers: session.headers,
      payload: { action: 'dismissLocal' },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toEqual({ data: { status: 'dismissed' } });
    const dismissed = second.repository.getQueuedTurn(queued.id);
    expect(dismissed?.status).toBe('unknown');
    expect(typeof dismissed?.dismissedAt).toBe('string');
    expect(second.repository.getIdempotent(`turn:${threadId}`, key)).toMatchObject({
      state: 'unknown',
    });
    expect(
      appServer.requests.filter(
        (request) => request.method === 'turn/start' || request.method === 'turn/interrupt',
      ),
    ).toHaveLength(0);
    const readsAfterDismiss = appServer.requests.filter(
      (request) => request.method === 'thread/read',
    ).length;
    await new Promise((resolve) => setImmediate(resolve));
    expect(appServer.requests.filter((request) => request.method === 'thread/read')).toHaveLength(
      readsAfterDismiss,
    );

    const archive = await second.app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/archive`,
      headers: session.headers,
    });
    expect(archive.statusCode).toBe(200);
  });

  it('projects recovered in-progress evidence before dispatching a queued follower', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const recoveredKey = '43000000-0000-4000-8000-000000000004';
    const unknown = seedUnknownQueuedTurn(repository, threadId, recoveredKey, 'already running');
    const followerKey = '43000000-0000-4000-8000-000000000005';
    const followerHash = `hash:${followerKey}`;
    repository.reserveIdempotent(`turn:${threadId}`, followerKey, followerHash);
    const follower = repository.enqueueTurn({
      threadId,
      idempotencyKey: followerKey,
      requestHash: followerHash,
      request: { text: 'wait for recovered turn', attachmentIds: [], idempotencyKey: followerKey },
      claimToken: `queued:${threadId}:${followerKey}`,
    }).record;
    appServer.setThreadTurns(threadId, [
      {
        id: 'native-running-turn',
        status: 'inProgress',
        items: [{ type: 'userMessage', clientId: recoveredKey, content: [] }],
      },
    ]);

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/queued-turns/${unknown.id}/reconcile`,
      headers: session.headers,
    });
    expect(response.json()).toEqual({
      data: { status: 'resolved', turnId: 'native-running-turn' },
    });
    expect(repository.getThread(threadId)).toMatchObject({
      status: 'active',
      activeTurnId: 'native-running-turn',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(repository.getQueuedTurn(follower.id)?.status).toBe('queued');
    expect(
      appServer.requests.filter(
        (request) =>
          request.method === 'turn/start' &&
          (request.params as { clientUserMessageId?: string }).clientUserMessageId === followerKey,
      ),
    ).toHaveLength(0);

    const archive = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/archive`,
      headers: session.headers,
    });
    expect(archive.statusCode).toBe(409);
    expect(archive.json()).toMatchObject({ error: { code: 'PROJECT_HAS_ACTIVE_WORK' } });
  });

  it('keeps an absent native queued turn in needs-review without retry or cross-thread access', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const otherThreadId = await createThread(app, project.id, session.headers);
    const queued = seedUnknownQueuedTurn(
      repository,
      threadId,
      '43000000-0000-4000-8000-000000000002',
    );

    const wrongThread = await app.inject({
      method: 'POST',
      url: `/api/threads/${otherThreadId}/queued-turns/${queued.id}/reconcile`,
      headers: session.headers,
    });
    expect(wrongThread.statusCode).toBe(404);

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/queued-turns/${queued.id}/reconcile`,
      headers: session.headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      data: { status: 'stillNeedsReview', reason: 'notFound', canDismissLocal: true },
    });
    expect(repository.getQueuedTurn(queued.id)?.status).toBe('unknown');
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
    expect(
      repository.database
        .prepare("SELECT outcome FROM audit_events WHERE action='turn.queue.reconcile.manual'")
        .get(),
    ).toEqual({ outcome: 'not_found' });
  });

  it('keeps a queued turn in needs-review when authoritative native read fails', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const queued = seedUnknownQueuedTurn(
      repository,
      threadId,
      '43000000-0000-4000-8000-000000000003',
    );
    appServer.failNextRequestWith = new Error('APP_SERVER_REQUEST_TIMEOUT');

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/queued-turns/${queued.id}/reconcile`,
      headers: session.headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      data: { status: 'stillNeedsReview', reason: 'readFailed', canDismissLocal: false },
    });
    expect(repository.getQueuedTurn(queued.id)?.status).toBe('unknown');
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
    expect(
      repository.database
        .prepare("SELECT outcome FROM audit_events WHERE action='turn.queue.reconcile.manual'")
        .get(),
    ).toEqual({ outcome: 'deferred' });
  });

  it('does not offer local dismissal when native history changes during a paged absence check', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const queued = seedUnknownQueuedTurn(
      repository,
      threadId,
      '43000000-0000-4000-8000-000000000009',
    );
    const nativeRequest = appServer.request.bind(appServer);
    let changed = false;
    vi.spyOn(appServer, 'request').mockImplementation(async (method, params) => {
      const result = await nativeRequest(method, params);
      if (!changed && method === 'thread/turns/list') {
        changed = true;
        appServer.setThreadUpdatedAt(threadId, Math.floor(Date.now() / 1_000) + 60);
      }
      return result;
    });

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/queued-turns/${queued.id}/reconcile`,
      headers: session.headers,
      payload: { action: 'dismissLocal' },
    });
    expect(response.json()).toEqual({
      data: { status: 'stillNeedsReview', reason: 'readFailed', canDismissLocal: false },
    });
    expect(repository.getQueuedTurn(queued.id)?.status).toBe('unknown');
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
  });

  it('rejects queue overflow without consuming the idempotency key', async () => {
    const { app, repository, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    for (let index = 0; index < MAX_QUEUED_TURNS; index += 1) {
      const idempotencyKey = `50000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      const requestHashValue = `hash-${index}`;
      expect(
        repository.reserveIdempotent(`turn:${threadId}`, idempotencyKey, requestHashValue),
      ).toEqual({
        reserved: true,
      });
      repository.enqueueTurn({
        threadId,
        idempotencyKey,
        requestHash: requestHashValue,
        request: {
          text: `queued ${index}`,
          attachmentIds: [],
          idempotencyKey,
        },
        claimToken: `queued:${idempotencyKey}`,
      });
    }
    const overflowKey = '50000000-0000-4000-8000-999999999999';
    const overflow = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: { text: 'overflow', idempotencyKey: overflowKey },
    });
    expect(overflow.statusCode).toBe(429);
    expect(overflow.json()).toMatchObject({
      error: { code: 'TURN_QUEUE_CAPACITY_EXHAUSTED' },
    });
    expect(repository.getIdempotent(`turn:${threadId}`, overflowKey)).toBeUndefined();
  });

  it('reconciles a missed root terminal before the no-broker capacity fallback rejects', async () => {
    const { app, appServer, repository, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const firstThreadId = await createThread(app, project.id, session.headers);
    const secondThreadId = await createThread(app, project.id, session.headers);
    const firstStarted = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'first',
        idempotencyKey: '00000000-0000-4000-8000-000000000290',
      },
    });
    expect(firstStarted.statusCode).toBe(202);
    const firstTurnId = firstStarted.json<{ data: { turnId: string } }>().data.turnId;

    appServer.setThreadStatus(firstThreadId, 'idle');
    const reconciled = await app.inject({
      method: 'POST',
      url: `/api/threads/${secondThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'second',
        idempotencyKey: '00000000-0000-4000-8000-000000000291',
      },
    });

    expect(reconciled.statusCode).toBe(202);
    expect(
      appServer.requests.some(
        (request) =>
          request.method === 'thread/read' &&
          (request.params as { threadId?: string }).threadId === firstThreadId,
      ),
    ).toBe(true);
    expect(
      repository.database
        .prepare('SELECT COUNT(*) AS count FROM turn_execution_intents WHERE turn_id=?')
        .get(firstTurnId),
    ).toEqual({ count: 0 });
  });

  it('counts and reconciles an unknown-id native active root before no-broker admission', async () => {
    const { app, appServer, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const firstThreadId = await createThread(app, project.id, session.headers);
    const secondThreadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'thread/status/changed',
      params: { threadId: firstThreadId, status: { type: 'active' } },
    });
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
      upgradeDrain: { activeTurns: 1, activeExecutionUnits: 1 },
    });

    appServer.setThreadStatus(firstThreadId, 'idle');
    const admitted = await app.inject({
      method: 'POST',
      url: `/api/threads/${secondThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'start after native root stopped',
        idempotencyKey: '00000000-0000-4000-8000-000000000292',
      },
    });

    expect(admitted.statusCode).toBe(202);
    expect(
      appServer.requests.some(
        (request) =>
          request.method === 'thread/read' &&
          (request.params as { threadId?: string }).threadId === firstThreadId,
      ),
    ).toBe(true);
  });

  it('keeps a reconfirmed native root active while an idle capacity reread is in flight', async () => {
    const { app, appServer, repository, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const firstThreadId = await createThread(app, project.id, session.headers);
    const secondThreadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'thread/status/changed',
      params: { threadId: firstThreadId, status: { type: 'active' } },
    });
    appServer.setThreadStatus(firstThreadId, 'idle');
    const gate = appServer.blockThreadReads();
    const attemptedStart = app.inject({
      method: 'POST',
      url: `/api/threads/${secondThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'must remain blocked',
        idempotencyKey: '00000000-0000-4000-8000-000000000293',
      },
    });
    await gate.entered;
    appServer.emit({
      method: 'thread/status/changed',
      params: { threadId: firstThreadId, status: { type: 'active' } },
    });
    gate.release();

    expect((await attemptedStart).statusCode).toBe(202);
    expect(repository.getThread(firstThreadId)).toMatchObject({
      status: 'active',
      activeTurnId: null,
    });
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
      upgradeDrain: { activeTurns: 1, activeExecutionUnits: 1 },
    });
  });

  it('does not resurrect a native root from an active reread older than a fresh idle event', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'thread/status/changed',
      params: { threadId, status: { type: 'active' } },
    });
    appServer.setThreadStatus(threadId, 'active');
    appServer.restart();
    const gate = appServer.blockThreadReads();
    const read = app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    await gate.entered;
    appServer.emit({
      method: 'thread/status/changed',
      params: { threadId, status: { type: 'idle' } },
    });
    gate.release();

    expect((await read).json()).toMatchObject({
      data: { id: threadId, status: 'idle', activeTurnId: null },
    });
    expect(repository.getThread(threadId)).toMatchObject({ status: 'idle', activeTurnId: null });
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
      upgradeDrain: { activeTurns: 0, activeExecutionUnits: 0 },
    });
  });

  it('uses the broker execution ceiling instead of the static fallback turn limit', async () => {
    const broker = new FakeResourceBroker();
    const { app, appServer, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      broker,
    );
    const session = await login(app);
    await new Promise((resolve) => setImmediate(resolve));
    const project = await createProject(app, projectPath, session.headers);
    const threadIds = await Promise.all(
      Array.from({ length: 4 }, () => createThread(app, project.id, session.headers)),
    );

    for (const [index, threadId] of threadIds.slice(0, 3).entries()) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/threads/${threadId}/turns`,
        headers: session.headers,
        payload: {
          text: `accepted ${index}`,
          idempotencyKey: `00000000-0000-4000-8000-00000000010${index}`,
        },
      });
      expect(response.statusCode).toBe(202);
    }

    const saturatedKey = '00000000-0000-4000-8000-000000000200';
    const saturated = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadIds[3]}/turns`,
      headers: session.headers,
      payload: { text: 'wait for capacity', idempotencyKey: saturatedKey },
    });
    expect(saturated.statusCode).toBe(202);
    expect(saturated.json()).toMatchObject({
      data: { status: 'queued', queuedTurn: { position: 1 } },
    });
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(3);
    await vi.waitFor(async () => {
      expect((await app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({
        upgradeDrain: { activeTurns: 3, pendingTurnStarts: 0 },
      });
    });

    appServer.emit({
      method: 'turn/completed',
      params: { threadId: threadIds[0], turn: { id: 'turn-1' } },
    });
    await vi.waitFor(() => {
      expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(
        4,
      );
    });
    const retried = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadIds[3]}/turns`,
      headers: session.headers,
      payload: { text: 'wait for capacity', idempotencyKey: saturatedKey },
    });
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toMatchObject({ data: { status: 'started' } });
    expect(appServer.requests.filter((request) => request.method === 'turn/start')).toHaveLength(4);
  });

  it('keeps descendant work visible and reconciles missed child terminals before rejecting capacity', async () => {
    const broker = new FakeResourceBroker();
    const { app, appServer, repository, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      broker,
    );
    const session = await login(app);
    await new Promise((resolve) => setImmediate(resolve));
    const project = await createProject(app, projectPath, session.headers);
    const rootThreadId = await createThread(app, project.id, session.headers);
    const nextThreadId = await createThread(app, project.id, session.headers);
    const started = await app.inject({
      method: 'POST',
      url: `/api/threads/${rootThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'root task',
        idempotencyKey: '00000000-0000-4000-8000-000000000301',
      },
    });
    expect(started.statusCode).toBe(202);

    const baseTime = Date.parse('2026-09-29T00:00:00.000Z');
    for (let index = 0; index < 6; index += 1) {
      const observedAt = new Date(baseTime + index * 1_000).toISOString();
      appServer.addSubagentThread(`child-${index}`, projectPath, 'idle');
      repository.upsertSubagent({
        id: `child-${index}`,
        rootThreadId,
        parentThreadId: rootThreadId,
        agentPath: `/root/child-${index}`,
        nickname: null,
        role: null,
        model: null,
        reasoningEffort: null,
        status: 'running',
        message: null,
        startedAt: observedAt,
        lastActivityAt: observedAt,
        completedAt: null,
      });
    }
    repository.upsertSubagent({
      id: rootThreadId,
      rootThreadId,
      parentThreadId: rootThreadId,
      agentPath: '/root',
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: new Date(baseTime).toISOString(),
      lastActivityAt: new Date(baseTime).toISOString(),
      completedAt: null,
    });
    expect(repository.countActiveSubagents()).toBe(6);
    expect(repository.listSubagents(rootThreadId)).toHaveLength(6);

    appServer.emit({
      method: 'turn/completed',
      params: { threadId: rootThreadId, turn: { id: 'turn-1', status: 'completed', items: [] } },
    });
    expect(repository.getThread(rootThreadId)).toMatchObject({
      status: 'active',
      activeTurnId: null,
    });
    expect(
      repository
        .listEvents(rootThreadId, 0)
        .filter((event) => event.kind === 'turn')
        .at(-1),
    ).toMatchObject({
      phase: 'completed',
      payload: {
        runtime: true,
        threadRuntime: { status: 'active', activeTurnId: null },
      },
    });
    const retried = await app.inject({
      method: 'POST',
      url: `/api/threads/${nextThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'new task after missed terminal',
        idempotencyKey: '00000000-0000-4000-8000-000000000302',
      },
    });

    expect(retried.statusCode).toBe(202);
    expect(repository.countActiveSubagents()).toBe(0);
    expect(repository.listSubagents(rootThreadId).map((subagent) => subagent.status)).toEqual([
      'interrupted',
      'interrupted',
      'interrupted',
      'interrupted',
      'interrupted',
      'interrupted',
    ]);
    expect(
      appServer.requests.some(
        (request) =>
          request.method === 'thread/read' &&
          (request.params as { threadId?: string }).threadId === 'child-0',
      ),
    ).toBe(true);
  });

  it('does not regress terminal subagents from older or equal-time activity', async () => {
    const { app, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const rootThreadId = await createThread(app, project.id, session.headers);
    const completedAt = '2026-09-29T00:00:02.000Z';
    repository.upsertSubagent({
      id: 'child-terminal',
      rootThreadId,
      parentThreadId: rootThreadId,
      agentPath: null,
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'completed',
      message: 'done',
      startedAt: '2026-09-29T00:00:00.000Z',
      lastActivityAt: completedAt,
      completedAt,
    });
    for (const lastActivityAt of ['2026-09-29T00:00:01.000Z', completedAt]) {
      repository.upsertSubagent({
        id: 'child-terminal',
        rootThreadId,
        parentThreadId: rootThreadId,
        agentPath: null,
        nickname: null,
        role: null,
        model: null,
        reasoningEffort: null,
        status: 'running',
        message: 'stale',
        startedAt: '2026-09-29T00:00:00.000Z',
        lastActivityAt,
        completedAt: null,
      });
    }
    expect(repository.getSubagent('child-terminal')).toMatchObject({
      status: 'completed',
      message: 'done',
      lastActivityAt: completedAt,
      completedAt,
    });
    const futureActivity = '2026-09-29T01:00:00.000Z';
    repository.upsertSubagent({
      id: 'child-clock-skew',
      rootThreadId,
      parentThreadId: rootThreadId,
      agentPath: null,
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: futureActivity,
      lastActivityAt: futureActivity,
      completedAt: null,
    });
    expect(
      repository.reconcileActiveSubagent(
        'child-clock-skew',
        'running',
        futureActivity,
        '2026-09-29T00:59:59.000Z',
      ),
    ).toBe(true);
    expect(repository.getSubagent('child-clock-skew')).toMatchObject({
      status: 'interrupted',
      lastActivityAt: futureActivity,
      completedAt: futureActivity,
    });
  });

  it('atomically reserves a turn idempotency key across concurrent duplicates', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = (
      await app.inject({
        method: 'POST',
        url: '/api/threads',
        headers: session.headers,
        payload: { projectId: project.id },
      })
    ).json<{ data: { id: string } }>().data;
    const gate = appServer.blockTurnStarts();
    const payload = {
      text: 'one logical request',
      idempotencyKey: '44444444-4444-4444-8444-444444444444',
    };
    const firstPromise = app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/turns`,
      headers: session.headers,
      payload,
    });
    await gate.entered;
    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/turns`,
      headers: session.headers,
      payload,
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_PENDING' } });
    expect(appServer.requests.filter((item) => item.method === 'turn/start')).toHaveLength(1);
    gate.release();
    expect((await firstPromise).statusCode).toBe(202);
  });

  it('reuses a resource-bounded thread writer and resumes it only after app-server restart', async () => {
    const broker = new FakeResourceBroker();
    const { app, appServer, projectPath, repository } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      broker,
    );
    for (
      let attempt = 0;
      attempt < 20 && repository.getResourceLimits().state !== 'applied';
      attempt += 1
    )
      await new Promise((resolve) => setImmediate(resolve));
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = (
      await app.inject({
        method: 'POST',
        url: '/api/threads',
        headers: session.headers,
        payload: { projectId: project.id },
      })
    ).json<{ data: { id: string } }>().data;
    expect(appServer.requests.find((item) => item.method === 'thread/start')?.params).toMatchObject(
      { config: { agents: { max_threads: 3 } } },
    );

    const first = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/turns`,
      headers: session.headers,
      payload: {
        text: 'first',
        idempotencyKey: '66666666-6666-4666-8666-666666666666',
      },
    });
    expect(first.statusCode).toBe(202);
    expect(appServer.requests.filter((item) => item.method === 'thread/resume')).toHaveLength(0);
    const history = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}`,
      headers: { cookie: session.headers.cookie },
    });
    expect(history.statusCode).toBe(200);
    expect(appServer.requests.filter((item) => item.method === 'thread/read')).toHaveLength(0);

    appServer.emit({
      method: 'turn/completed',
      params: { threadId: thread.id, turn: { id: 'turn-1' } },
    });
    appServer.restart();
    const second = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/turns`,
      headers: session.headers,
      payload: {
        text: 'second',
        idempotencyKey: '77777777-7777-4777-8777-777777777777',
      },
    });
    expect(second.statusCode).toBe(202);
    expect(appServer.requests.filter((item) => item.method === 'thread/resume')).toHaveLength(1);
    expect(
      appServer.requests.find((item) => item.method === 'thread/resume')?.params,
    ).toMatchObject({
      sandbox: 'workspace-write',
      model: null,
      config: { agents: { max_threads: 3 } },
    });
    expect(
      appServer.requests.find((item) => item.method === 'thread/resume')?.params,
    ).not.toHaveProperty('approvalPolicy');
    expect(
      appServer.requests.find((item) => item.method === 'thread/resume')?.params,
    ).not.toHaveProperty('approvalsReviewer');
  });

  it('explains when an empty pre-restart chat was never persisted by Codex', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.restart();
    appServer.failNextRequestWith = new Error('APP_SERVER_REQUEST_FAILED');
    appServer.failNextRequestMethod = 'thread/resume';

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'first task after restart',
        idempotencyKey: '78787878-7878-4787-8787-787878787878',
      },
    });

    expect(response.statusCode).toBe(409);
    const body = response.json<{ error: { code: string; message: string } }>();
    expect(body.error.code).toBe('EMPTY_THREAD_NOT_PERSISTED');
    expect(body.error.message).toContain('Создайте новый чат');
    expect(appServer.requests.filter((item) => item.method === 'turn/start')).toHaveLength(0);
  });

  it.each([
    ['notSent', 'APP_SERVER_UNAVAILABLE'],
    ['rejected', 'APP_SERVER_REJECTED'],
    ['ambiguous', 'APP_SERVER_OUTCOME_UNKNOWN'],
  ] as const)(
    'serves hydrated journal history when a post-restart metadata refresh is %s',
    async (failureKind, historyWarning) => {
      const { app, appServer, repository, projectPath } = await fixture();
      const session = await login(app);
      const project = await createProject(app, projectPath, session.headers);
      const thread = (
        await app.inject({
          method: 'POST',
          url: '/api/threads',
          headers: session.headers,
          payload: { projectId: project.id },
        })
      ).json<{ data: { id: string } }>().data;
      repository.appendEvent({
        threadId: thread.id,
        turnId: null,
        kind: 'warning',
        phase: 'state',
        payload: { message: 'retained safe history' },
      });

      appServer.restart();
      appServer.failNextRequestWith = new AppServerRequestError(
        failureKind,
        'APP_SERVER_REQUEST_FAILED',
      );
      const response = await app.inject({
        method: 'GET',
        url: `/api/threads/${thread.id}`,
        headers: { cookie: session.headers.cookie },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        data: { id: thread.id },
        events: [{ kind: 'warning', payload: { message: 'retained safe history' } }],
        historyState: 'degraded',
        historyWarning,
      });
      expect(appServer.requests.filter((item) => item.method === 'thread/read')).toHaveLength(1);
    },
  );

  it.each([
    ['notSent', 'APP_SERVER_UNAVAILABLE'],
    ['rejected', 'APP_SERVER_REJECTED'],
    ['ambiguous', 'APP_SERVER_OUTCOME_UNKNOWN'],
  ] as const)(
    'serves persisted local history when initial native hydration is %s',
    async (failureKind, historyWarning) => {
      const { app, appServer, repository, projectPath } = await fixture();
      const session = await login(app);
      const project = await createProject(app, projectPath, session.headers);
      const threadId = await createThread(app, project.id, session.headers);
      repository.database
        .prepare('DELETE FROM thread_history_state WHERE thread_id=?')
        .run(threadId);
      repository.appendEvent({
        threadId,
        turnId: 'retained-turn',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: 'retained safe history' },
      });
      appServer.restart();
      appServer.failNextRequestWith = new AppServerRequestError(
        failureKind,
        'APP_SERVER_REQUEST_FAILED',
      );

      const response = await app.inject({
        method: 'GET',
        url: `/api/threads/${threadId}`,
        headers: { cookie: session.cookie },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        data: { id: threadId },
        events: [{ kind: 'user-message', payload: { text: 'retained safe history' } }],
        historyState: 'degraded',
        historyWarning: 'HISTORY_LOADING_DEFERRED',
      });
      expect(repository.isThreadHistoryHydrated(threadId)).toBe(false);
      await vi.waitFor(() =>
        expect(
          repository.database
            .prepare(
              "SELECT metadata_json FROM audit_events WHERE action='thread.history' AND outcome='degraded' ORDER BY id DESC LIMIT 1",
            )
            .get(),
        ).toMatchObject({ metadata_json: JSON.stringify({ threadId, reason: historyWarning }) }),
      );
      const retryInsideBackoff = await app.inject({
        method: 'GET',
        url: `/api/threads/${threadId}`,
        headers: { cookie: session.cookie },
      });
      expect(retryInsideBackoff.statusCode).toBe(200);
      expect(retryInsideBackoff.json()).toMatchObject({
        historyState: 'degraded',
        historyWarning,
      });
      expect(appServer.requests.filter((item) => item.method === 'thread/read')).toHaveLength(1);
    },
  );

  it('returns initial local history before blocked native hydration completes, then marks it complete', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = appServer.addExternalThread(projectPath);
    await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    appServer.setThreadTurns(threadId, [
      {
        id: 'historical-turn',
        status: 'completed',
        items: [
          {
            type: 'userMessage',
            content: [{ type: 'text', text: 'history arrived later' }],
          },
        ],
      },
    ]);
    const blockedRead = appServer.blockThreadReads();
    const detail = app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    await blockedRead.entered;

    const response = await Promise.race([
      detail,
      new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 100)),
    ]);
    expect(response).not.toBe('timed-out');
    if (response === 'timed-out') throw new Error('detail request waited for native hydration');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      data: { id: threadId },
      events: [],
      historyState: 'degraded',
      historyWarning: 'HISTORY_LOADING_DEFERRED',
    });
    expect(repository.isThreadHistoryHydrated(threadId)).toBe(false);

    blockedRead.release();
    await vi.waitFor(() => expect(repository.isThreadHistoryHydrated(threadId)).toBe(true));
    expect(repository.listEvents(threadId, 0)).toEqual([
      expect.objectContaining({
        kind: 'user-message',
        payload: { text: 'history arrived later' },
      }),
      expect.objectContaining({ kind: 'turn', payload: { status: 'completed' } }),
    ]);
  });

  it('retains the saved transcript and leaves hydration retryable when Codex returns summary-only turns', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = appServer.addExternalThread(projectPath);
    await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    repository.appendEvent({
      threadId,
      turnId: 'retained-turn',
      kind: 'user-message',
      phase: 'completed',
      payload: { text: 'keep this message' },
    });
    appServer.setThreadTurns(threadId, [{ id: 'historical', status: 'completed', items: [] }]);
    appServer.historyItemsView = 'summary';

    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('keep this message');
    await vi.waitFor(() =>
      expect(
        repository.database
          .prepare(
            "SELECT 1 FROM audit_events WHERE action='thread.history' AND outcome='degraded' ORDER BY id DESC LIMIT 1",
          )
          .get(),
      ).toBeDefined(),
    );
    expect(repository.isThreadHistoryHydrated(threadId)).toBe(false);
    expect(repository.listEvents(threadId, 0)).toHaveLength(1);
  });

  it('opens SSE and delivers retained and live events while initial native hydration is blocked', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = appServer.addExternalThread(projectPath);
    await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    const retained = repository.appendEvent({
      threadId,
      turnId: 'retained-turn',
      kind: 'user-message',
      phase: 'completed',
      payload: { text: 'retained before hydration' },
    });
    const blockedRead = appServer.blockThreadReads();
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const stream = await Promise.race([
      fetch(`${address}/api/threads/${threadId}/events?after=0`, {
        headers: { cookie: session.cookie },
      }),
      new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 100)),
    ]);
    expect(stream).not.toBe('timed-out');
    if (stream === 'timed-out') throw new Error('SSE headers waited for native hydration');
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let output = '';
    while (!output.includes(`id: ${retained.id}\n`)) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      output += decoder.decode(chunk.value, { stream: true });
    }
    await blockedRead.entered;

    appServer.emit({
      method: 'turn/started',
      params: {
        threadId,
        turn: { id: 'live-during-hydration', status: 'inProgress', items: [] },
      },
    });
    while (!output.includes('live-during-hydration')) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      output += decoder.decode(chunk.value, { stream: true });
    }
    expect(repository.isThreadHistoryHydrated(threadId)).toBe(false);
    await reader.cancel();
    blockedRead.release();
  });

  it('publishes only the latest bounded tail when hydrating a large native history', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = appServer.addExternalThread(projectPath);
    await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    appServer.setThreadTurns(
      threadId,
      Array.from({ length: 80 }, (_, index) => ({
        id: `historical-turn-${index}`,
        status: 'completed',
        items: [
          {
            type: 'userMessage',
            content: [{ type: 'text', text: `historical-message-${index}` }],
          },
        ],
      })),
    );

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const stream = await fetch(`${address}/api/threads/${threadId}/events?after=0`, {
      headers: { cookie: session.cookie },
    });
    expect(stream.status).toBe(200);
    await vi.waitFor(() => expect(repository.isThreadHistoryHydrated(threadId)).toBe(true));
    const persisted = repository.listEvents(threadId, 0);
    expect(persisted).toHaveLength(160);
    expect(
      appServer.requests.filter((request) => request.method === 'thread/turns/list'),
    ).toHaveLength(4);
    expect(
      appServer.requests.filter(
        (request) =>
          request.method === 'thread/read' &&
          (request.params as { includeTurns?: boolean }).includeTurns === true,
      ),
    ).toHaveLength(0);
    const expectedPublishedIds = persisted
      .slice(-Math.min(120, SSE_LIVE_QUEUE_LIMIT))
      .map((event) => event.id);
    const finalId = expectedPublishedIds.at(-1)!;
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let output = '';
    while (!output.includes(`id: ${finalId}\n`)) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      output += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel();
    const publishedIds = [...output.matchAll(/^id: (\d+)$/gmu)].map((match) => Number(match[1]));
    expect(publishedIds).toEqual(expectedPublishedIds);
  });

  it('caches an initial history integrity failure with its explicit warning', async () => {
    const { app, appServer, repository, projectPath, root } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = appServer.addExternalThread(projectPath);
    await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${project.id}&archived=false`,
      headers: { cookie: session.cookie },
    });
    appServer.setThreadCwd(threadId, root);

    const first = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ historyWarning: 'HISTORY_LOADING_DEFERRED' });
    await vi.waitFor(() =>
      expect(
        repository.database
          .prepare(
            "SELECT metadata_json FROM audit_events WHERE action='thread.history' AND outcome='degraded' ORDER BY id DESC LIMIT 1",
          )
          .get(),
      ).toMatchObject({
        metadata_json: JSON.stringify({ threadId, reason: 'APP_SERVER_CWD_MISMATCH' }),
      }),
    );

    const second = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({
      historyState: 'degraded',
      historyWarning: 'APP_SERVER_CWD_MISMATCH',
    });
    expect(appServer.requests.filter((item) => item.method === 'thread/read')).toHaveLength(1);
  });

  it('does not mask a native cwd integrity mismatch during an awaited history refresh', async () => {
    const { app, appServer, repository, projectPath, root } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    expect(repository.isThreadHistoryHydrated(threadId)).toBe(true);
    appServer.restart();
    appServer.setThreadCwd(threadId, root);

    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { cookie: session.cookie },
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ error: { code: 'APP_SERVER_CWD_MISMATCH' } });
    expect(repository.isThreadHistoryHydrated(threadId)).toBe(true);
  });

  it('builds an authenticated continuation draft from the local safe journal without a native read', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const anonymous = await app.inject({
      method: 'GET',
      url: '/api/threads/missing/continuation-draft',
    });
    expect(anonymous.statusCode).toBe(401);

    const session = await login(app);
    const missing = await app.inject({
      method: 'GET',
      url: '/api/threads/missing/continuation-draft',
      headers: { cookie: session.cookie },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: 'THREAD_NOT_FOUND' } });

    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    repository.appendEvent({
      threadId,
      turnId: 'turn-local',
      kind: 'user-message',
      phase: 'completed',
      payload: { text: 'Перенеси эту задачу' },
    });
    repository.appendEvent({
      threadId,
      turnId: 'turn-local',
      kind: 'plan',
      phase: 'completed',
      payload: { text: 'PRIVATE REASONING' },
    });
    const nativeReadsBefore = appServer.requests.filter(
      (request) => request.method === 'thread/read',
    ).length;

    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/continuation-draft`,
      headers: { cookie: session.cookie },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{
      data: {
        sourceThreadId: string;
        projectId: string;
        completeness: string;
        text: string;
        omittedCompletedTurns: number;
        sourceWork: Record<string, number | boolean>;
      };
    }>();
    expect(body).toMatchObject({
      data: {
        sourceThreadId: threadId,
        projectId: project.id,
        completeness: 'complete',
        omittedCompletedTurns: 0,
        sourceWork: { rootActive: false, activeSubagents: 0, queued: 0, needsReview: 0 },
      },
    });
    expect(body.data.text).toContain('Перенеси эту задачу');
    expect(response.body).not.toContain('PRIVATE REASONING');
    expect(appServer.requests.filter((request) => request.method === 'thread/read')).toHaveLength(
      nativeReadsBefore,
    );
  });

  it('does not mask a rejected native thread list as cached navigation', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    appServer.failNextRequestWith = new AppServerRequestError(
      'rejected',
      'APP_SERVER_REQUEST_FAILED',
    );

    const response = await app.inject({
      method: 'GET',
      url: `/api/threads?projectId=${encodeURIComponent(project.id)}&archived=false`,
      headers: { cookie: session.cookie },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
  });

  it('marks an ambiguous turn/start failure unknown and never retries it', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = (
      await app.inject({
        method: 'POST',
        url: '/api/threads',
        headers: session.headers,
        payload: { projectId: project.id },
      })
    ).json<{ data: { id: string } }>().data;
    const payload = {
      text: 'ambiguous request',
      idempotencyKey: '55555555-5555-4555-8555-555555555555',
    };
    appServer.failTurnStartWith = new Error('connection lost after write');
    const first = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/turns`,
      headers: session.headers,
      payload,
    });
    expect(first.statusCode).toBe(500);
    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/turns`,
      headers: session.headers,
      payload,
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({
      error: { code: 'IDEMPOTENCY_OUTCOME_UNKNOWN' },
    });
    expect(appServer.requests.filter((item) => item.method === 'turn/start')).toHaveLength(1);
  });

  it('releases a definitely rejected turn start so the same request can be retried', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const payload = {
      text: 'retry explicit rejection',
      idempotencyKey: '55555555-5555-4555-8555-555555555556',
    };
    appServer.failTurnStartWith = new AppServerRequestError(
      'rejected',
      'APP_SERVER_REQUEST_FAILED',
    );

    const rejected = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload,
    });
    expect(rejected.statusCode).toBe(500);
    expect(repository.getIdempotent(`turn:${threadId}`, payload.idempotencyKey)).toBeUndefined();

    const retry = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload,
    });
    expect(retry.statusCode).toBe(202);
    expect(retry.json()).toMatchObject({ data: { status: 'started' } });
    expect(appServer.requests.filter((item) => item.method === 'turn/start')).toHaveLength(2);
  });

  it('requeues and retries a dispatched turn when Codex explicitly rejects it', async () => {
    const { app, appServer, repository, projectPath } = await fixture(1);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const activeThreadId = await createThread(app, project.id, session.headers);
    const queuedThreadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'POST',
      url: `/api/threads/${activeThreadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'occupy capacity',
        idempotencyKey: '55555555-5555-4555-8555-555555555557',
      },
    });
    const queuedKey = '55555555-5555-4555-8555-555555555558';
    const accepted = await app.inject({
      method: 'POST',
      url: `/api/threads/${queuedThreadId}/turns`,
      headers: session.headers,
      payload: { text: 'retry from queue', idempotencyKey: queuedKey },
    });
    const queuedId = accepted.json<{ data: { queuedTurn: { id: number } } }>().data.queuedTurn.id;
    appServer.failTurnStartWith = new AppServerRequestError(
      'rejected',
      'APP_SERVER_REQUEST_FAILED',
    );

    appServer.setThreadStatus(activeThreadId, 'idle');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId: activeThreadId, turn: { id: 'turn-1' } },
    });
    await vi.waitFor(() => {
      expect(
        appServer.requests.filter(
          (item) =>
            item.method === 'turn/start' &&
            (item.params as { clientUserMessageId?: string }).clientUserMessageId === queuedKey,
        ),
      ).toHaveLength(2);
    });
    expect(repository.getQueuedTurn(queuedId)).toBeUndefined();
    expect(repository.getIdempotent(`turn:${queuedThreadId}`, queuedKey)).toMatchObject({
      state: 'completed',
    });
    expect(repository.listUnknownQueuedTurns()).toHaveLength(0);
  });

  it('rejects stale approvals after restart and safely reuses rpc request ids', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = (
      await app.inject({
        method: 'POST',
        url: '/api/threads',
        headers: session.headers,
        payload: { projectId: project.id },
      })
    ).json<{ data: { id: string } }>().data;
    appServer.emit({
      method: 'item/commandExecution/requestApproval',
      id: 41,
      params: { threadId: thread.id, turnId: 'turn-a', command: 'pnpm test', reason: 'Run tests' },
    });
    const stale = repository.database.prepare('SELECT id FROM approvals').get() as { id: string };
    appServer.restart();
    const staleResolution = await app.inject({
      method: 'POST',
      url: `/api/approvals/${stale.id}/resolve`,
      headers: session.headers,
      payload: { decision: 'accept' },
    });
    expect(staleResolution.statusCode).toBe(409);
    expect(staleResolution.json()).toMatchObject({
      error: { code: 'APPROVAL_NO_LONGER_ACTIVE' },
    });
    expect(appServer.responses).toEqual([]);

    appServer.emit({
      method: 'item/commandExecution/requestApproval',
      id: 41,
      params: {
        threadId: thread.id,
        turnId: 'turn-b',
        command: 'pnpm lint',
        reason: 'Run lint',
      },
    });
    const row = repository.database
      .prepare('SELECT id FROM approvals ORDER BY rowid DESC LIMIT 1')
      .get() as { id: string };
    const resolved = await app.inject({
      method: 'POST',
      url: `/api/approvals/${row.id}/resolve`,
      headers: session.headers,
      payload: { decision: 'accept' },
    });
    expect(resolved.statusCode).toBe(200);
    expect(appServer.responses).toEqual([{ id: 41, result: { decision: 'accept' } }]);
    const count = repository.database.prepare('SELECT COUNT(*) AS count FROM approvals').get() as {
      count: number;
    };
    expect(count.count).toBe(2);
  });

  it('atomically resolves a legacy approval only once under concurrent requests', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = (
      await app.inject({
        method: 'POST',
        url: '/api/threads',
        headers: session.headers,
        payload: { projectId: project.id },
      })
    ).json<{ data: { id: string } }>().data;
    appServer.emit({
      method: 'item/commandExecution/requestApproval',
      id: 51,
      params: { threadId: thread.id, turnId: 'turn-race', command: 'pnpm test' },
    });
    const row = repository.database.prepare('SELECT id FROM approvals').get() as { id: string };
    const [first, second] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/approvals/${row.id}/resolve`,
        headers: session.headers,
        payload: { decision: 'accept' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/approvals/${row.id}/resolve`,
        headers: session.headers,
        payload: { decision: 'decline' },
      }),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    expect(appServer.responses).toHaveLength(1);
    const terminals = repository
      .listEvents(thread.id, 0)
      .filter((event) => event.kind === 'approval' && event.phase !== 'state');
    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.payload).toMatchObject({ approval: { id: row.id } });
  });

  it('fails a claimed approval closed when the JSON-RPC write throws', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = (
      await app.inject({
        method: 'POST',
        url: '/api/threads',
        headers: session.headers,
        payload: { projectId: project.id },
      })
    ).json<{ data: { id: string } }>().data;
    appServer.emit({
      method: 'item/commandExecution/requestApproval',
      id: 52,
      params: { threadId: thread.id, turnId: 'turn-write-fail', command: 'pnpm test' },
    });
    const row = repository.database.prepare('SELECT id FROM approvals').get() as { id: string };
    appServer.failNextResponseWith = new Error('pipe closed');
    const failed = await app.inject({
      method: 'POST',
      url: `/api/approvals/${row.id}/resolve`,
      headers: session.headers,
      payload: { decision: 'accept' },
    });
    expect(failed.statusCode).toBe(500);
    expect(repository.getApproval(row.id)?.status).toBe('cancelled');
    expect(appServer.responses).toEqual([]);
    expect(
      repository
        .listEvents(thread.id, 0)
        .filter((event) => event.kind === 'approval')
        .at(-1)?.payload,
    ).toEqual({ approval: { id: row.id, status: 'cancelled' } });
    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/approvals/${row.id}/resolve`,
      headers: session.headers,
      payload: { decision: 'accept' },
    });
    expect(duplicate.statusCode).toBe(409);
  });

  it('cancels persisted pending approvals at process start and fails them closed', async () => {
    let staleApprovalId = '';
    const interactionIds: string[] = [];
    const pendingOperation = 'turn:seeded-thread';
    const pendingKey = '66666666-6666-4666-8666-666666666666';
    const pendingHash = 'seeded-request-hash';
    const { app, repository } = await fixture(2, ({ repository: seeded, projectPath }) => {
      const project = seeded.createProject({
        name: 'Seeded',
        path: projectPath,
        defaultModel: null,
        defaultReasoningEffort: null,
        defaultPermissionPreset: 'workspace-write',
      });
      const now = new Date().toISOString();
      const thread = seeded.upsertThread({
        id: 'seeded-thread',
        projectId: project.id,
        name: null,
        preview: '',
        model: null,
        status: 'idle',
        activeTurnId: null,
        archived: false,
        instructionSources: [],
        createdAt: now,
        updatedAt: now,
      });
      staleApprovalId = seeded.createApproval({
        threadId: thread.id,
        turnId: 'old-turn',
        rpcRequestId: 7,
        method: 'item/commandExecution/requestApproval',
        summary: 'Old request',
        details: {},
      }).id;
      interactionIds.push(
        seeded.createApproval({
          threadId: thread.id,
          turnId: 'old-user-turn',
          rpcRequestId: 8,
          method: 'item/tool/requestUserInput',
          summary: 'Old input',
          details: {},
        }).id,
      );
      const resolvingPermission = seeded.createApproval({
        threadId: thread.id,
        turnId: 'old-permission-turn',
        rpcRequestId: 9,
        method: 'item/permissions/requestApproval',
        summary: 'Old permission',
        details: {},
      }).id;
      interactionIds.push(resolvingPermission);
      expect(seeded.claimApproval(resolvingPermission)).toBe(true);
      expect(seeded.reserveIdempotent(pendingOperation, pendingKey, pendingHash)).toEqual({
        reserved: true,
      });
    });
    expect(repository.getApproval(staleApprovalId)?.status).toBe('cancelled');
    expect(interactionIds.map((id) => repository.getApproval(id)?.status)).toEqual([
      'cancelled',
      'cancelled',
    ]);
    expect(
      repository
        .listEvents('seeded-thread', 0)
        .map((event) => ({ kind: event.kind, payload: event.payload })),
    ).toEqual([
      { kind: 'approval', payload: { approval: { id: staleApprovalId, status: 'cancelled' } } },
      {
        kind: 'user-input',
        payload: { request: { id: interactionIds[0], status: 'cancelled' } },
      },
      {
        kind: 'permission-approval',
        payload: { request: { id: interactionIds[1], status: 'cancelled' } },
      },
    ]);
    expect(repository.getIdempotent(pendingOperation, pendingKey)).toMatchObject({
      requestHash: pendingHash,
      state: 'unknown',
    });
    const session = await login(app);
    const response = await app.inject({
      method: 'POST',
      url: `/api/approvals/${staleApprovalId}/resolve`,
      headers: session.headers,
      payload: { decision: 'accept' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'APPROVAL_NO_LONGER_ACTIVE' } });
  });

  it('validates user input exactly and never persists or emits secret answers', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = (
      await app.inject({
        method: 'POST',
        url: '/api/threads',
        headers: session.headers,
        payload: { projectId: project.id },
      })
    ).json<{ data: { id: string } }>().data;
    appServer.emit({
      method: 'item/tool/requestUserInput',
      id: 71,
      params: {
        threadId: thread.id,
        turnId: 'turn-input',
        itemId: 'item-input',
        isBlocking: true,
        questions: [
          {
            id: 'choice',
            header: 'Choice',
            question: 'Choose exactly',
            options: [{ label: 'One', description: 'First' }],
            isOther: false,
            isSecret: false,
          },
          {
            id: 'secret',
            header: 'Secret',
            question: 'Enter secret',
            options: null,
            isOther: true,
            isSecret: true,
          },
        ],
      },
    });
    const row = repository.database
      .prepare("SELECT id FROM approvals WHERE method='item/tool/requestUserInput'")
      .get() as { id: string };
    const pending = repository
      .listEvents(thread.id, 0)
      .find((event) => event.kind === 'user-input');
    expect(pending?.payload).toMatchObject({
      request: {
        id: row.id,
        method: 'item/tool/requestUserInput',
        itemId: 'item-input',
        isBlocking: true,
        status: 'pending',
      },
    });

    const invalid = await app.inject({
      method: 'POST',
      url: `/api/user-input-requests/${row.id}/resolve`,
      headers: session.headers,
      payload: { answers: { choice: { answers: ['Unknown'] } } },
    });
    expect(invalid.statusCode).toBe(400);
    expect(appServer.responses).toEqual([]);

    const secretAnswer = 'answer-value-must-never-persist';
    const resolved = await app.inject({
      method: 'POST',
      url: `/api/user-input-requests/${row.id}/resolve`,
      headers: session.headers,
      payload: {
        answers: {
          choice: { answers: ['One'] },
          secret: { answers: [secretAnswer] },
        },
      },
    });
    expect(resolved.statusCode).toBe(200);
    expect(appServer.responses).toEqual([
      {
        id: 71,
        result: {
          answers: {
            choice: { answers: ['One'] },
            secret: { answers: [secretAnswer] },
          },
        },
      },
    ]);
    const persisted = JSON.stringify({
      approvals: repository.database.prepare('SELECT details_json,status FROM approvals').all(),
      events: repository.database.prepare('SELECT payload_json FROM events').all(),
      audit: repository.database.prepare('SELECT metadata_json FROM audit_events').all(),
    });
    expect(persisted).not.toContain(secretAnswer);
    const terminal = repository
      .listEvents(thread.id, 0)
      .filter((event) => event.kind === 'user-input')
      .at(-1);
    expect(terminal?.payload).toEqual({ request: { id: row.id, status: 'accepted' } });

    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/user-input-requests/${row.id}/resolve`,
      headers: session.headers,
      payload: {
        answers: { choice: { answers: ['One'] }, secret: { answers: ['another'] } },
      },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(appServer.responses).toHaveLength(1);
  });

  it('validates one-turn permissions, rejects unsafe paths, and fails stale requests closed', async () => {
    const { app, appServer, repository, projectPath, root, pathPolicy } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const thread = (
      await app.inject({
        method: 'POST',
        url: '/api/threads',
        headers: session.headers,
        payload: { projectId: project.id },
      })
    ).json<{ data: { id: string } }>().data;
    const emitPermission = (id: number, permissions: unknown) =>
      appServer.emit({
        method: 'item/permissions/requestApproval',
        id,
        params: {
          threadId: thread.id,
          turnId: `turn-${id}`,
          itemId: `item-${id}`,
          cwd: projectPath,
          reason: 'Need permission',
          permissions,
          startedAtMs: Date.now(),
        },
      });
    const permissionCount = () =>
      (
        repository.database
          .prepare(
            "SELECT COUNT(*) AS count FROM approvals WHERE method='item/permissions/requestApproval'",
          )
          .get() as { count: number }
      ).count;

    const newLeaf = path.join(projectPath, 'new-file.txt');
    await writeFile(newLeaf, '');
    emitPermission(81, {
      fileSystem: { write: [newLeaf] },
      network: { enabled: true },
    });
    await expect.poll(permissionCount).toBe(1);
    const grantedRow = repository.database
      .prepare("SELECT id FROM approvals WHERE method='item/permissions/requestApproval'")
      .get() as { id: string };
    const grant = await app.inject({
      method: 'POST',
      url: `/api/permission-requests/${grantedRow.id}/resolve`,
      headers: session.headers,
      payload: { decision: 'grant', scope: 'turn' },
    });
    expect(grant.statusCode).toBe(200);
    expect(appServer.responses.at(-1)).toEqual({
      id: 81,
      result: {
        permissions: {
          fileSystem: { write: [newLeaf] },
          network: { enabled: true },
        },
        scope: 'turn',
      },
    });
    const permissionTerminal = repository
      .listEvents(thread.id, 0)
      .filter((event) => event.kind === 'permission-approval')
      .at(-1);
    expect(permissionTerminal?.payload).toEqual({
      request: { id: grantedRow.id, status: 'accepted' },
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/permission-requests/${grantedRow.id}/resolve`,
          headers: session.headers,
          payload: { decision: 'deny' },
        })
      ).statusCode,
    ).toBe(409);

    const outside = path.join(path.dirname(root), 'outside-permission');
    await mkdir(outside);
    emitPermission(82, { fileSystem: { write: [outside] } });
    emitPermission(83, {
      fileSystem: {
        entries: [{ access: 'write', path: { type: 'glob_pattern', pattern: '**/*' } }],
      },
    });
    emitPermission(86, { fileSystem: { write: [path.join(projectPath, 'missing.txt')] } });
    await expect.poll(() => appServer.responseErrors.length).toBe(3);
    expect(permissionCount()).toBe(1);
    expect(appServer.responseErrors.map((error) => error.id).sort()).toEqual([82, 83, 86]);

    emitPermission(84, { network: { enabled: true } });
    await expect.poll(permissionCount).toBe(2);
    const deniedRow = repository.database
      .prepare(
        "SELECT id FROM approvals WHERE method='item/permissions/requestApproval' ORDER BY rowid DESC LIMIT 1",
      )
      .get() as { id: string };
    const denied = await app.inject({
      method: 'POST',
      url: `/api/permission-requests/${deniedRow.id}/resolve`,
      headers: session.headers,
      payload: { decision: 'deny' },
    });
    expect(denied.statusCode).toBe(200);
    expect(appServer.responses.at(-1)).toEqual({
      id: 84,
      result: { permissions: {}, scope: 'turn' },
    });

    emitPermission(85, { network: { enabled: true } });
    await expect.poll(permissionCount).toBe(3);
    const staleRow = repository.database
      .prepare(
        "SELECT id FROM approvals WHERE method='item/permissions/requestApproval' ORDER BY rowid DESC LIMIT 1",
      )
      .get() as { id: string };
    const sessionScope = await app.inject({
      method: 'POST',
      url: `/api/permission-requests/${staleRow.id}/resolve`,
      headers: session.headers,
      payload: { decision: 'grant', scope: 'session' },
    });
    expect(sessionScope.statusCode).toBe(400);
    expect(appServer.responses.some((response) => response.id === 85)).toBe(false);
    appServer.restart();
    const stale = await app.inject({
      method: 'POST',
      url: `/api/permission-requests/${staleRow.id}/resolve`,
      headers: session.headers,
      payload: { decision: 'grant' },
    });
    expect(stale.statusCode).toBe(409);
    expect(appServer.responses.some((response) => response.id === 85)).toBe(false);

    appServer.restart();
    let releaseValidation!: () => void;
    let signalValidation!: () => void;
    const validationEntered = new Promise<void>((resolve) => {
      signalValidation = resolve;
    });
    const validationGate = new Promise<void>((resolve) => {
      releaseValidation = resolve;
    });
    const canonicalizeExisting = pathPolicy.canonicalizeExisting.bind(pathPolicy);
    vi.spyOn(pathPolicy, 'canonicalizeExisting').mockImplementation(async (candidate) => {
      signalValidation();
      await validationGate;
      return canonicalizeExisting(candidate);
    });
    emitPermission(87, { fileSystem: { write: [newLeaf] } });
    await validationEntered;
    appServer.disconnect();
    releaseValidation();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(permissionCount()).toBe(3);
    expect(appServer.responseErrors.some((response) => response.id === 87)).toBe(false);
  });
  it('reconciles the stored default resource policy when the server starts idle', async () => {
    const broker = new FakeResourceBroker();
    const { app, repository } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      broker,
    );
    for (
      let attempt = 0;
      attempt < 20 && repository.getResourceLimits().state !== 'applied';
      attempt += 1
    )
      await new Promise((resolve) => setImmediate(resolve));
    expect(repository.getResourceLimits().state).toBe('applied');
    expect(broker.applyRequests).toEqual([
      { mode: 'auto', cpuQuotaPercent: null, memoryMaxBytes: null, tasksMax: null },
    ]);
    await app.close();
  });

  it('schedules the startup retry only after a slow first broker attempt settles', async () => {
    vi.useFakeTimers();
    try {
      let rejectFirst!: (error: Error) => void;
      const firstSnapshot = new Promise<BrokerResourceSnapshot>((_resolve, reject) => {
        rejectFirst = reject;
      });
      class SlowFirstSnapshotBroker extends FakeResourceBroker {
        snapshots = 0;

        override async snapshot(): Promise<BrokerResourceSnapshot> {
          this.snapshots += 1;
          if (this.snapshots === 1) return firstSnapshot;
          return super.snapshot();
        }
      }
      const broker = new SlowFirstSnapshotBroker();
      const { app, repository } = await fixture(
        2,
        undefined,
        (root) => new AttachmentStore(root),
        broker,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(broker.snapshots).toBe(1);
      rejectFirst(new Error('first snapshot failed'));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(repository.getResourceLimits().state).toBe('applied');
      expect(broker.snapshots).toBe(2);
      await app.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies bounded resource policies and rejects host-overcommit requests', async () => {
    const broker = new FakeResourceBroker();
    const { app } = await fixture(2, undefined, (root) => new AttachmentStore(root), broker);
    const session = await login(app);
    await new Promise((resolve) => setImmediate(resolve));

    const initial = await app.inject({
      method: 'GET',
      url: '/api/system/resource-limits',
      headers: { cookie: session.cookie },
    });
    expect(initial.statusCode).toBe(200);
    expect(
      initial.json<{ data: { desired: { mode: string }; state: string } }>().data,
    ).toMatchObject({
      desired: { mode: 'auto' },
      state: 'applied',
    });

    const updated = await app.inject({
      method: 'PUT',
      url: '/api/system/resource-limits',
      headers: session.headers,
      payload: {
        expectedVersion: 0,
        desired: {
          mode: 'custom',
          cpuCores: 4,
          memoryBytes: 11 * 1_024 * 1_024 * 1_024,
          tasks: 1_024,
          maxParallelAgents: 3,
        },
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(broker.applyRequests.at(-1)).toEqual({
      mode: 'custom',
      cpuQuotaPercent: 400,
      memoryMaxBytes: 11 * 1_024 * 1_024 * 1_024,
      tasksMax: 1_024,
    });

    const excessive = await app.inject({
      method: 'PUT',
      url: '/api/system/resource-limits',
      headers: session.headers,
      payload: {
        expectedVersion: 1,
        desired: {
          mode: 'custom',
          cpuCores: 9,
          memoryBytes: 11 * 1_024 * 1_024 * 1_024,
          tasks: 1_024,
          maxParallelAgents: null,
        },
      },
    });
    expect(excessive.statusCode).toBe(409);
    expect(excessive.json<{ error: { code: string } }>().error.code).toBe(
      'RESOURCE_LIMIT_EXCEEDS_CAPACITY',
    );

    const unsafeConcurrency = await app.inject({
      method: 'PUT',
      url: '/api/system/resource-limits',
      headers: session.headers,
      payload: {
        expectedVersion: 1,
        desired: {
          mode: 'custom',
          cpuCores: 4,
          memoryBytes: 4 * 1_024 * 1_024 * 1_024,
          tasks: 1_024,
          maxParallelAgents: 4,
        },
      },
    });
    expect(unsafeConcurrency.statusCode).toBe(409);
    expect(unsafeConcurrency.json<{ error: { code: string } }>().error.code).toBe(
      'RESOURCE_AGENT_LIMIT_EXCEEDS_CAPACITY',
    );
  });

  it('bounds automatic concurrency and queues starts when the workload cgroup lacks headroom', async () => {
    const broker = new FakeResourceBroker();
    broker.current.effective.memoryCurrentBytes = 12 * 1_024 * 1_024 * 1_024;
    const { app, repository, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      broker,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    await vi.waitFor(() => expect(repository.getResourceLimits().state).toBe('applied'));

    const limits = await app.inject({
      method: 'GET',
      url: '/api/system/resource-limits',
      headers: { cookie: session.cookie },
    });
    expect(
      limits.json<{ data: { effective: { maxParallelAgents: number } } }>().data.effective
        .maxParallelAgents,
    ).toBe(3);

    const start = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'Do not start under cgroup pressure',
        idempotencyKey: '88000000-0000-4000-8000-000000000001',
      },
    });
    expect(start.statusCode).toBe(202);
    expect(repository.listVisibleQueuedTurns(threadId)).toHaveLength(1);
  });

  it('persists and returns sanitized subagent lifecycle projections', async () => {
    const { app, appServer, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    appServer.emit({
      method: 'item/started',
      params: {
        threadId,
        turnId: 'turn-1',
        startedAtMs: Date.now(),
        item: {
          type: 'collabAgentToolCall',
          id: 'collab-1',
          tool: 'spawnAgent',
          status: 'inProgress',
          senderThreadId: threadId,
          receiverThreadIds: ['agent-1'],
          agentsStates: { 'agent-1': { status: 'running', message: 'Bearer secret-token-value' } },
          model: 'gpt-6-sol',
          reasoningEffort: 'medium',
          prompt: 'must never be persisted',
        },
      },
    });
    const response = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}/subagents`,
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ data: { id: string; status: string; message: string }[] }>();
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ id: 'agent-1', status: 'running' });
    expect(body.data[0]!.message).toContain('[REDACTED]');
    expect(response.body).not.toContain('must never be persisted');
  });

  it('interrupts only the selected active subagent after authoritative turn discovery', async () => {
    const { app, appServer, repository, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const rootThreadId = await createThread(app, project.id, session.headers);
    const otherThreadId = await createThread(app, project.id, session.headers);
    const observedAt = '2026-10-06T10:00:00.000Z';
    appServer.addSubagentThread('agent-selected', projectPath, 'active');
    appServer.setThreadTurns('agent-selected', [
      { id: 'turn-agent-selected', status: 'inProgress', items: [] },
    ]);
    repository.upsertSubagent({
      id: 'agent-selected',
      rootThreadId,
      parentThreadId: rootThreadId,
      agentPath: '/root/agent-selected',
      nickname: 'Selected worker',
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: observedAt,
      lastActivityAt: observedAt,
      completedAt: null,
    });

    const foreign = await app.inject({
      method: 'POST',
      url: `/api/threads/${otherThreadId}/subagents/agent-selected/interrupt`,
      headers: session.headers,
    });
    expect(foreign.statusCode).toBe(404);
    expect(
      appServer.requests.filter((request) => request.method === 'turn/interrupt'),
    ).toHaveLength(0);

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${rootThreadId}/subagents/agent-selected/interrupt`,
      headers: session.headers,
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ data: { interruptRequested: true } });
    expect(appServer.requests).toContainEqual({
      method: 'turn/interrupt',
      params: { threadId: 'agent-selected', turnId: 'turn-agent-selected' },
    });
  });

  it('serializes concurrent resource updates and applies the newest stored version', async () => {
    const broker = new FakeResourceBroker();
    const { app, repository } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      broker,
    );
    const session = await login(app);
    await new Promise((resolve) => setImmediate(resolve));
    const gate = broker.blockApplies();
    const first = app.inject({
      method: 'PUT',
      url: '/api/system/resource-limits',
      headers: session.headers,
      payload: {
        expectedVersion: 0,
        desired: {
          mode: 'custom',
          cpuCores: 4,
          memoryBytes: 11 * 1_024 * 1_024 * 1_024,
          tasks: 1_024,
          maxParallelAgents: 3,
        },
      },
    });
    await gate.entered;
    const second = app.inject({
      method: 'PUT',
      url: '/api/system/resource-limits',
      headers: session.headers,
      payload: {
        expectedVersion: 1,
        desired: {
          mode: 'custom',
          cpuCores: 2,
          memoryBytes: 4 * 1_024 * 1_024 * 1_024,
          tasks: 512,
          maxParallelAgents: 1,
        },
      },
    });
    for (let attempt = 0; attempt < 20 && repository.getResourceLimits().version < 2; attempt += 1)
      await new Promise((resolve) => setImmediate(resolve));
    expect(repository.getResourceLimits().version).toBe(2);
    gate.release();
    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    expect(firstResponse.statusCode).toBe(200);
    expect(secondResponse.statusCode).toBe(200);
    expect(repository.getResourceLimits()).toMatchObject({
      version: 2,
      state: 'applied',
      desired: { cpuCores: 2, memoryBytes: 4 * 1_024 * 1_024 * 1_024 },
    });
    expect(broker.applyRequests.at(-1)).toMatchObject({
      cpuQuotaPercent: 200,
      memoryMaxBytes: 4 * 1_024 * 1_024 * 1_024,
      tasksMax: 512,
    });
  });

  it('defers policy changes during work and passes the effective agent ceiling to Codex', async () => {
    const broker = new FakeResourceBroker();
    const { app, appServer, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      broker,
    );
    const session = await login(app);
    await new Promise((resolve) => setImmediate(resolve));
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const turn = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'run safely',
        idempotencyKey: '00000000-0000-4000-8000-000000000123',
      },
    });
    expect(turn.statusCode).toBe(202);
    const startedThread = appServer.requests.find((request) => request.method === 'thread/start');
    expect(startedThread?.params).toMatchObject({ config: { agents: { max_threads: 3 } } });
    expect(appServer.requests.filter((request) => request.method === 'thread/resume')).toHaveLength(
      0,
    );

    const applyCount = broker.applyRequests.length;
    const deferred = await app.inject({
      method: 'PUT',
      url: '/api/system/resource-limits',
      headers: session.headers,
      payload: {
        expectedVersion: 0,
        desired: {
          mode: 'custom',
          cpuCores: 4,
          memoryBytes: 8 * 1_024 * 1_024 * 1_024,
          tasks: 1_024,
          maxParallelAgents: 2,
        },
      },
    });
    expect(deferred.statusCode).toBe(202);
    expect(deferred.json<{ data: { state: string } }>().data.state).toBe('pending-idle');
    expect(broker.applyRequests).toHaveLength(applyCount);

    const turnId = turn.json<{ data: { turnId: string } }>().data.turnId;
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(broker.applyRequests).toHaveLength(applyCount + 1);
    const current = await app.inject({
      method: 'GET',
      url: '/api/system/resource-limits',
      headers: { cookie: session.cookie },
    });
    expect(current.json<{ data: { state: string } }>().data.state).toBe('applied');
  });

  it('protects per-thread push subscription status, upsert and removal with auth and CSRF', async () => {
    const sender = new FakePushSender();
    const { app, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      sender,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const firstThread = await createThread(app, project.id, session.headers);
    const secondThread = await createThread(app, project.id, session.headers);
    const subscription = {
      endpoint: 'https://fcm.googleapis.com/device-one',
      expirationTime: null,
      keys: { p256dh: 'p'.repeat(65), auth: 'a'.repeat(24) },
    };

    const unauthenticated = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThread}/push-subscriptions/status`,
      headers: { origin: 'https://codex.test' },
      payload: { endpoint: subscription.endpoint },
    });
    expect(unauthenticated.statusCode).toBe(401);
    const missingCsrf = await app.inject({
      method: 'PUT',
      url: `/api/threads/${firstThread}/push-subscriptions`,
      headers: { origin: 'https://codex.test', cookie: session.cookie },
      payload: subscription,
    });
    expect(missingCsrf.statusCode).toBe(403);

    for (const endpoint of [
      'https://127.0.0.1/push',
      'https://[::1]/push',
      'https://localhost/push',
      'https://example.com/push',
    ]) {
      const rejected = await app.inject({
        method: 'PUT',
        url: `/api/threads/${firstThread}/push-subscriptions`,
        headers: session.headers,
        payload: { ...subscription, endpoint },
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json()).toMatchObject({ error: { code: 'PUSH_ENDPOINT_NOT_ALLOWED' } });
      expect(rejected.body).not.toContain(endpoint);
    }

    const subscribed = await app.inject({
      method: 'PUT',
      url: `/api/threads/${firstThread}/push-subscriptions`,
      headers: session.headers,
      payload: subscription,
    });
    expect(subscribed.statusCode).toBe(200);
    expect(subscribed.json()).toEqual({ subscribed: true });
    const firstStatus = await app.inject({
      method: 'POST',
      url: `/api/threads/${firstThread}/push-subscriptions/status`,
      headers: session.headers,
      payload: { endpoint: subscription.endpoint },
    });
    expect(firstStatus.json()).toEqual({ subscribed: true });
    const isolatedStatus = await app.inject({
      method: 'POST',
      url: `/api/threads/${secondThread}/push-subscriptions/status`,
      headers: session.headers,
      payload: { endpoint: subscription.endpoint },
    });
    expect(isolatedStatus.json()).toEqual({ subscribed: false });

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${firstThread}/push-subscriptions`,
      headers: session.headers,
      payload: { endpoint: subscription.endpoint },
    });
    expect(removed.json()).toEqual({ subscribed: false });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/threads/${firstThread}/push-subscriptions/status`,
          headers: session.headers,
          payload: { endpoint: subscription.endpoint },
        })
      ).json(),
    ).toEqual({ subscribed: false });

    for (let index = 0; index < 16; index += 1) {
      const withinLimit = await app.inject({
        method: 'PUT',
        url: `/api/threads/${firstThread}/push-subscriptions`,
        headers: session.headers,
        payload: { ...subscription, endpoint: `https://fcm.googleapis.com/cap-${index}` },
      });
      expect(withinLimit.statusCode).toBe(200);
    }
    const limitedEndpoint = 'https://fcm.googleapis.com/cap-overflow';
    const limited = await app.inject({
      method: 'PUT',
      url: `/api/threads/${firstThread}/push-subscriptions`,
      headers: session.headers,
      payload: { ...subscription, endpoint: limitedEndpoint },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({
      error: { code: 'PUSH_SUBSCRIPTION_LIMIT_REACHED' },
    });
    expect(limited.body).not.toContain(limitedEndpoint);

    const capabilities = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: { cookie: session.cookie },
    });
    expect(capabilities.json()).toMatchObject({
      notifications: { available: true, vapidPublicKey: 'A'.repeat(64) },
    });
  });

  it('fails closed when Web Push is unconfigured without affecting chat endpoints', async () => {
    const { app, projectPath } = await fixture();
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/push-subscriptions/status`,
      headers: session.headers,
      payload: { endpoint: 'https://fcm.googleapis.com/unavailable' },
    });
    expect(response.statusCode).toBe(503);
    const capabilities = await app.inject({
      method: 'GET',
      url: '/api/system/capabilities',
      headers: { cookie: session.cookie },
    });
    expect(capabilities.json()).toMatchObject({
      notifications: { available: false, vapidPublicKey: null },
    });
  });

  it('defers a successful root completion push until the last live child is terminal', async () => {
    const sender = new FakePushSender();
    const { app, appServer, repository, projectPath } = await fixtureWithExecutionReconciliation(
      15_000,
      sender,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'PUT',
      url: `/api/threads/${threadId}/push-subscriptions`,
      headers: session.headers,
      payload: {
        endpoint: 'https://fcm.googleapis.com/tree-completion',
        expirationTime: null,
        keys: { p256dh: 'p'.repeat(65), auth: 'a'.repeat(24) },
      },
    });
    const started = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'finish the whole task tree',
        idempotencyKey: '31000000-0000-4000-8000-000000000001',
      },
    });
    const turnId = started.json<{ data: { turnId: string } }>().data.turnId;
    const observedAt = new Date().toISOString();
    appServer.addSubagentThread('child-tree-completion', projectPath, 'active');
    repository.upsertSubagent({
      id: 'child-tree-completion',
      rootThreadId: threadId,
      parentThreadId: threadId,
      agentPath: '/root/tree-completion',
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: observedAt,
      lastActivityAt: observedAt,
      completedAt: null,
    });

    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(repository.getThread(threadId)).toMatchObject({ status: 'active', activeTurnId: null });
    expect(sender.calls).toHaveLength(0);
    expect(
      repository.database.prepare('SELECT COUNT(*) AS count FROM push_deliveries').get(),
    ).toEqual({ count: 0 });

    const terminal = {
      method: 'item/completed' as const,
      params: {
        threadId,
        turnId,
        completedAtMs: Date.now() + 1_000,
        item: {
          type: 'subAgentActivity' as const,
          id: 'child-tree-completion-terminal',
          agentThreadId: 'child-tree-completion',
          agentPath: '/root/tree-completion',
          kind: 'completed' as const,
        },
      },
    };
    appServer.emit(terminal);
    appServer.emit(terminal);

    await vi.waitFor(() => expect(sender.deliveries).toHaveLength(1));
    expect(sender.deliveries[0]?.payload).toEqual({ threadId, status: 'completed' });
    expect(repository.getThread(threadId)).toMatchObject({ status: 'idle', activeTurnId: null });
  });

  it('keeps interrupted root push status correct while a child remains live', async () => {
    const sender = new FakePushSender();
    const { app, appServer, repository, projectPath } = await fixtureWithExecutionReconciliation(
      15_000,
      sender,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'PUT',
      url: `/api/threads/${threadId}/push-subscriptions`,
      headers: session.headers,
      payload: {
        endpoint: 'https://fcm.googleapis.com/interrupted-root',
        expirationTime: null,
        keys: { p256dh: 'p'.repeat(65), auth: 'a'.repeat(24) },
      },
    });
    const observedAt = new Date().toISOString();
    repository.upsertSubagent({
      id: 'child-after-interrupt',
      rootThreadId: threadId,
      parentThreadId: threadId,
      agentPath: '/root/after-interrupt',
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: observedAt,
      lastActivityAt: observedAt,
      completedAt: null,
    });

    appServer.emit({
      method: 'turn/completed',
      params: {
        threadId,
        turn: { id: 'turn-interrupted-with-child', status: 'interrupted', items: [] },
      },
    });

    await vi.waitFor(() => expect(sender.deliveries).toHaveLength(1));
    expect(sender.deliveries[0]?.payload).toEqual({ threadId, status: 'interrupted' });
    expect(repository.getThread(threadId)).toMatchObject({ status: 'active', activeTurnId: null });
  });

  it('keeps deferred completion blocked by accepted queued work and an in-flight turn start', async () => {
    const sender = new FakePushSender();
    const { app, appServer, repository, projectPath } = await fixture(
      1,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      sender,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'PUT',
      url: `/api/threads/${threadId}/push-subscriptions`,
      headers: session.headers,
      payload: {
        endpoint: 'https://fcm.googleapis.com/follow-up-pending',
        expirationTime: null,
        keys: { p256dh: 'p'.repeat(65), auth: 'a'.repeat(24) },
      },
    });
    const first = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'first task',
        idempotencyKey: '33000000-0000-4000-8000-000000000001',
      },
    });
    const firstTurnId = first.json<{ data: { turnId: string } }>().data.turnId;
    const observedAt = new Date().toISOString();
    repository.upsertSubagent({
      id: 'child-before-follow-up',
      rootThreadId: threadId,
      parentThreadId: threadId,
      agentPath: '/root/before-follow-up',
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: observedAt,
      lastActivityAt: observedAt,
      completedAt: null,
    });
    const followUp = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'accepted follow-up',
        idempotencyKey: '33000000-0000-4000-8000-000000000002',
      },
    });
    expect(followUp.json()).toMatchObject({ data: { status: 'queued' } });
    const startGate = appServer.blockTurnStarts();

    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: firstTurnId, status: 'completed', items: [] } },
    });
    appServer.emit({
      method: 'item/completed',
      params: {
        threadId,
        turnId: firstTurnId,
        completedAtMs: Date.now() + 1_000,
        item: {
          type: 'subAgentActivity',
          id: 'child-before-follow-up-terminal',
          agentThreadId: 'child-before-follow-up',
          agentPath: '/root/before-follow-up',
          kind: 'completed',
        },
      },
    });
    expect(sender.calls).toHaveLength(0);
    await startGate.entered;
    expect(sender.calls).toHaveLength(0);
    appServer.failTurnStartWith = new Error('APP_SERVER_REQUEST_FAILED');
    startGate.release();

    await vi.waitFor(() => {
      expect(repository.listUnknownQueuedTurns()).toHaveLength(1);
    });
    expect(sender.calls).toHaveLength(0);
  });

  it('keeps deferred completion blocked by a direct in-flight follow-up start', async () => {
    const sender = new FakePushSender();
    const { app, appServer, repository, projectPath } = await fixtureWithExecutionReconciliation(
      15_000,
      sender,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'PUT',
      url: `/api/threads/${threadId}/push-subscriptions`,
      headers: session.headers,
      payload: {
        endpoint: 'https://fcm.googleapis.com/direct-follow-up',
        expirationTime: null,
        keys: { p256dh: 'p'.repeat(65), auth: 'a'.repeat(24) },
      },
    });
    const first = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'first direct task',
        idempotencyKey: '34000000-0000-4000-8000-000000000001',
      },
    });
    const firstTurnId = first.json<{ data: { turnId: string } }>().data.turnId;
    const observedAt = new Date().toISOString();
    repository.upsertSubagent({
      id: 'child-before-direct-follow-up',
      rootThreadId: threadId,
      parentThreadId: threadId,
      agentPath: '/root/before-direct-follow-up',
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: observedAt,
      lastActivityAt: observedAt,
      completedAt: null,
    });
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: firstTurnId, status: 'completed', items: [] } },
    });
    const startGate = appServer.blockTurnStarts();
    const followUp = app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'direct follow-up',
        idempotencyKey: '34000000-0000-4000-8000-000000000002',
      },
    });
    await startGate.entered;
    appServer.emit({
      method: 'item/completed',
      params: {
        threadId,
        turnId: firstTurnId,
        completedAtMs: Date.now() + 1_000,
        item: {
          type: 'subAgentActivity',
          id: 'child-before-direct-follow-up-terminal',
          agentThreadId: 'child-before-direct-follow-up',
          agentPath: '/root/before-direct-follow-up',
          kind: 'completed',
        },
      },
    });
    expect(sender.calls).toHaveLength(0);
    startGate.release();
    const response = await followUp;
    const followUpTurnId = response.json<{ data: { turnId: string } }>().data.turnId;
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: followUpTurnId, status: 'completed', items: [] } },
    });
    await vi.waitFor(() => expect(sender.deliveries).toHaveLength(1));
  });

  it('flushes deferred completion after a pre-start failure clears the thread counter', async () => {
    const sender = new FakePushSender();
    const broker = new FakeResourceBroker();
    const { app, appServer, repository, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      broker,
      undefined,
      sender,
    );
    await new Promise((resolve) => setImmediate(resolve));
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'PUT',
      url: `/api/threads/${threadId}/push-subscriptions`,
      headers: session.headers,
      payload: {
        endpoint: 'https://fcm.googleapis.com/pre-start-failure',
        expirationTime: null,
        keys: { p256dh: 'p'.repeat(65), auth: 'a'.repeat(24) },
      },
    });
    const first = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'first broker task',
        idempotencyKey: '35000000-0000-4000-8000-000000000001',
      },
    });
    const firstTurnId = first.json<{ data: { turnId: string } }>().data.turnId;
    const observedAt = new Date().toISOString();
    repository.upsertSubagent({
      id: 'child-before-pre-start-failure',
      rootThreadId: threadId,
      parentThreadId: threadId,
      agentPath: '/root/pre-start-failure',
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: observedAt,
      lastActivityAt: observedAt,
      completedAt: null,
    });
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: firstTurnId, status: 'completed', items: [] } },
    });
    const snapshotGate = broker.blockSnapshots();
    const followUp = app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'fail before turn start',
        idempotencyKey: '35000000-0000-4000-8000-000000000002',
      },
    });
    await snapshotGate.entered;
    appServer.emit({
      method: 'item/completed',
      params: {
        threadId,
        turnId: firstTurnId,
        completedAtMs: Date.now() + 1_000,
        item: {
          type: 'subAgentActivity',
          id: 'child-before-pre-start-failure-terminal',
          agentThreadId: 'child-before-pre-start-failure',
          agentPath: '/root/pre-start-failure',
          kind: 'completed',
        },
      },
    });
    expect(sender.calls).toHaveLength(0);
    broker.failNextSnapshot = true;
    snapshotGate.release();
    expect((await followUp).statusCode).toBe(500);
    await vi.waitFor(() => expect(sender.deliveries).toHaveLength(1));
    expect(sender.deliveries[0]?.payload).toEqual({ threadId, status: 'completed' });
  });

  it('flushes deferred completion after the accepted follow-up is cancelled', async () => {
    const sender = new FakePushSender();
    const { app, appServer, repository, projectPath, upgradeDrainPath } =
      await fixtureWithExecutionReconciliation(15_000, sender);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'PUT',
      url: `/api/threads/${threadId}/push-subscriptions`,
      headers: session.headers,
      payload: {
        endpoint: 'https://fcm.googleapis.com/cancel-follow-up',
        expirationTime: null,
        keys: { p256dh: 'p'.repeat(65), auth: 'a'.repeat(24) },
      },
    });
    const first = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'first queued-cancel task',
        idempotencyKey: '36000000-0000-4000-8000-000000000001',
      },
    });
    const firstTurnId = first.json<{ data: { turnId: string } }>().data.turnId;
    const observedAt = new Date().toISOString();
    repository.upsertSubagent({
      id: 'child-before-queue-cancel',
      rootThreadId: threadId,
      parentThreadId: threadId,
      agentPath: '/root/queue-cancel',
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: observedAt,
      lastActivityAt: observedAt,
      completedAt: null,
    });
    const queued = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'cancel this follow-up',
        idempotencyKey: '36000000-0000-4000-8000-000000000002',
      },
    });
    const queuedTurnId = queued.json<{ data: { queuedTurn: { id: number } } }>().data.queuedTurn.id;
    await writeFile(upgradeDrainPath, 'drain');
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: firstTurnId, status: 'completed', items: [] } },
    });
    appServer.emit({
      method: 'item/completed',
      params: {
        threadId,
        turnId: firstTurnId,
        completedAtMs: Date.now() + 1_000,
        item: {
          type: 'subAgentActivity',
          id: 'child-before-queue-cancel-terminal',
          agentThreadId: 'child-before-queue-cancel',
          agentPath: '/root/queue-cancel',
          kind: 'completed',
        },
      },
    });
    expect(sender.calls).toHaveLength(0);

    const cancelled = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${threadId}/queued-turns/${queuedTurnId}`,
      headers: session.headers,
    });
    expect(cancelled.statusCode).toBe(204);
    await vi.waitFor(() => expect(sender.deliveries).toHaveLength(1));
    expect(sender.deliveries[0]?.payload).toEqual({ threadId, status: 'completed' });
  });

  it('flushes deferred completion when stop-child discovers the child already terminal', async () => {
    const sender = new FakePushSender();
    const { app, appServer, repository, projectPath } = await fixtureWithExecutionReconciliation(
      15_000,
      sender,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'PUT',
      url: `/api/threads/${threadId}/push-subscriptions`,
      headers: session.headers,
      payload: {
        endpoint: 'https://fcm.googleapis.com/stop-terminal-child',
        expirationTime: null,
        keys: { p256dh: 'p'.repeat(65), auth: 'a'.repeat(24) },
      },
    });
    appServer.addSubagentThread('stop-terminal-child', projectPath, 'idle');
    const observedAt = new Date().toISOString();
    repository.upsertSubagent({
      id: 'stop-terminal-child',
      rootThreadId: threadId,
      parentThreadId: threadId,
      agentPath: '/root/stop-terminal',
      nickname: null,
      role: null,
      model: null,
      reasoningEffort: null,
      status: 'running',
      message: null,
      startedAt: observedAt,
      lastActivityAt: observedAt,
      completedAt: null,
    });
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-before-stop', status: 'completed', items: [] } },
    });

    const response = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/subagents/stop-terminal-child/interrupt`,
      headers: session.headers,
    });
    expect(response.statusCode).toBe(409);
    await vi.waitFor(() => expect(sender.deliveries).toHaveLength(1));
    expect(sender.deliveries[0]?.payload).toEqual({ threadId, status: 'completed' });
  });

  it('periodically reconciles a stale child without user input and never overlaps reads', async () => {
    const sender = new FakePushSender();
    const { app, appServer, repository, projectPath } = await fixtureWithExecutionReconciliation(
      20,
      sender,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    await app.inject({
      method: 'PUT',
      url: `/api/threads/${threadId}/push-subscriptions`,
      headers: session.headers,
      payload: {
        endpoint: 'https://fcm.googleapis.com/periodic-reconciliation',
        expirationTime: null,
        keys: { p256dh: 'p'.repeat(65), auth: 'a'.repeat(24) },
      },
    });
    const started = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'complete after automatic child reconciliation',
        idempotencyKey: '32000000-0000-4000-8000-000000000001',
      },
    });
    const turnId = started.json<{ data: { turnId: string } }>().data.turnId;
    const gate = appServer.blockThreadReads();
    appServer.addSubagentThread('stale-periodic-child', projectPath, 'idle');
    appServer.emit({
      method: 'item/started',
      params: {
        threadId,
        turnId: 'turn-periodic-parent',
        startedAtMs: Date.now(),
        item: {
          type: 'subAgentActivity',
          id: 'stale-periodic-child-started',
          agentThreadId: 'stale-periodic-child',
          agentPath: '/root/stale-periodic',
          kind: 'started',
        },
      },
    });
    expect(repository.getThread(threadId)).toMatchObject({
      status: 'active',
      activeTurnId: turnId,
    });
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
    });
    expect(repository.getThread(threadId)).toMatchObject({ status: 'active', activeTurnId: null });
    expect(sender.calls).toHaveLength(0);

    await gate.entered;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(
      appServer.requests.filter(
        (request) =>
          request.method === 'thread/read' &&
          (request.params as { threadId?: string }).threadId === 'stale-periodic-child',
      ),
    ).toHaveLength(1);
    gate.release();

    await vi.waitFor(
      () => {
        expect(repository.getSubagent('stale-periodic-child')).toMatchObject({
          status: 'interrupted',
        });
        expect(repository.getThread(threadId)).toMatchObject({
          status: 'idle',
          activeTurnId: null,
        });
        expect(sender.deliveries).toHaveLength(1);
      },
      { timeout: 2_000 },
    );
    expect(sender.deliveries[0]?.payload).toEqual({ threadId, status: 'completed' });
  });

  it('round-robins periodic reconciliation beyond the first thirty-two live children', async () => {
    const { app, appServer, repository, projectPath } =
      await fixtureWithExecutionReconciliation(20);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const baseTime = Date.now() - 60_000;
    for (let index = 0; index < 33; index += 1) {
      const id = `round-robin-child-${String(index).padStart(2, '0')}`;
      const status = index === 32 ? 'idle' : 'active';
      appServer.addSubagentThread(id, projectPath, status);
      const observedAt = new Date(baseTime + index).toISOString();
      repository.upsertSubagent({
        id,
        rootThreadId: threadId,
        parentThreadId: threadId,
        agentPath: `/root/round-robin-${index}`,
        nickname: null,
        role: null,
        model: null,
        reasoningEffort: null,
        status: 'running',
        message: null,
        startedAt: observedAt,
        lastActivityAt: observedAt,
        completedAt: null,
      });
    }

    await vi.waitFor(
      () => {
        expect(repository.getSubagent('round-robin-child-32')).toMatchObject({
          status: 'interrupted',
        });
      },
      { timeout: 2_000 },
    );
    expect(
      appServer.requests.some(
        (request) =>
          request.method === 'thread/read' &&
          (request.params as { threadId?: string }).threadId === 'round-robin-child-32',
      ),
    ).toBe(true);
  });

  it('stops periodic reconciliation after the current read when the server closes', async () => {
    const { app, appServer, repository, projectPath } =
      await fixtureWithExecutionReconciliation(20);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const gate = appServer.blockThreadReads();
    const observedAt = new Date().toISOString();
    for (const id of ['shutdown-child-one', 'shutdown-child-two']) {
      appServer.addSubagentThread(id, projectPath, 'active');
      repository.upsertSubagent({
        id,
        rootThreadId: threadId,
        parentThreadId: threadId,
        agentPath: `/root/${id}`,
        nickname: null,
        role: null,
        model: null,
        reasoningEffort: null,
        status: 'running',
        message: null,
        startedAt: observedAt,
        lastActivityAt: observedAt,
        completedAt: null,
      });
    }
    await gate.entered;

    const closeOutcome = await Promise.race([
      app.close().then(() => 'closed' as const),
      new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 250)),
    ]);
    expect(closeOutcome).toBe('closed');
    gate.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(appServer.requests.filter((request) => request.method === 'thread/read')).toHaveLength(
      1,
    );
  });

  it('does not mutate root runtime after a blocked root read is released during shutdown', async () => {
    const { app, appServer, projectPath } = await fixtureWithExecutionReconciliation(20);
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    const started = await app.inject({
      method: 'POST',
      url: `/api/threads/${threadId}/turns`,
      headers: session.headers,
      payload: {
        text: 'blocked root reconciliation',
        idempotencyKey: '37000000-0000-4000-8000-000000000001',
      },
    });
    expect(started.statusCode).toBe(202);
    appServer.setThreadStatus(threadId, 'idle');
    const gate = appServer.blockThreadReads();
    await gate.entered;

    const closeOutcome = await Promise.race([
      app.close().then(() => 'closed' as const),
      new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 250)),
    ]);
    expect(closeOutcome).toBe('closed');
    gate.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      appServer.requests.filter(
        (request) =>
          request.method === 'thread/read' &&
          (request.params as { threadId?: string }).threadId === threadId,
      ),
    ).toHaveLength(1);
  });

  it('deduplicates safe terminal push delivery, retries transient errors and removes stale devices', async () => {
    const sender = new FakePushSender();
    sender.failures.push(new Error('temporary push failure'));
    const { app, appServer, repository, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      sender,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const threadId = await createThread(app, project.id, session.headers);
    repository.updateThreadRuntime(threadId, { name: 'Build chat' });
    const subscription = {
      endpoint: 'https://fcm.googleapis.com/retry-device',
      expirationTime: null,
      keys: { p256dh: 'p'.repeat(65), auth: 'a'.repeat(24) },
    };
    await app.inject({
      method: 'PUT',
      url: `/api/threads/${threadId}/push-subscriptions`,
      headers: session.headers,
      payload: subscription,
    });

    const completed = {
      method: 'turn/completed' as const,
      params: { threadId, turn: { id: 'turn-push-one', status: 'completed', items: [] } },
    };
    appServer.emit(completed);
    appServer.emit(completed);
    await vi.waitFor(() => expect(sender.deliveries).toHaveLength(1), { timeout: 3_000 });
    expect(sender.calls).toHaveLength(2);
    expect(sender.deliveries[0]?.payload).toEqual({
      threadId,
      status: 'completed',
    });
    expect(Object.keys(sender.deliveries[0]!.payload).sort()).toEqual(['status', 'threadId']);

    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-push-interrupted', status: 'interrupted', items: [] } },
    });
    await vi.waitFor(() => expect(sender.deliveries).toHaveLength(2));
    expect(sender.deliveries[1]?.payload.status).toBe('interrupted');

    sender.failures.push(Object.assign(new Error('stale subscription'), { statusCode: 410 }));
    appServer.emit({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-push-stale', status: 'completed', items: [] } },
    });
    await vi.waitFor(
      () => expect(repository.hasPushSubscription(threadId, subscription.endpoint)).toBe(false),
      { timeout: 2_000 },
    );
  });

  it('aborts only the exact active thread delivery when that mapping is removed', async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let aborted = false;
    const sender: PushSender = {
      send(_subscription, _payload, signal) {
        entered();
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(new Error('unsubscribed'));
            },
            { once: true },
          );
        });
      },
    };
    const { app, appServer, repository, projectPath } = await fixture(
      2,
      undefined,
      (root) => new AttachmentStore(root),
      undefined,
      undefined,
      sender,
    );
    const session = await login(app);
    const project = await createProject(app, projectPath, session.headers);
    const firstThread = await createThread(app, project.id, session.headers);
    const secondThread = await createThread(app, project.id, session.headers);
    const subscription = {
      endpoint: 'https://fcm.googleapis.com/active-unsubscribe',
      expirationTime: null,
      keys: { p256dh: 'p'.repeat(65), auth: 'a'.repeat(24) },
    };
    for (const threadId of [firstThread, secondThread]) {
      const response = await app.inject({
        method: 'PUT',
        url: `/api/threads/${threadId}/push-subscriptions`,
        headers: session.headers,
        payload: subscription,
      });
      expect(response.statusCode).toBe(200);
    }
    appServer.emit({
      method: 'turn/completed',
      params: { threadId: firstThread, turn: { id: 'turn-active-send', status: 'completed' } },
    });
    await started;
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${firstThread}/push-subscriptions`,
      headers: session.headers,
      payload: { endpoint: subscription.endpoint },
    });
    expect(removed.statusCode).toBe(200);
    await vi.waitFor(() => expect(aborted).toBe(true));
    expect(repository.hasPushSubscription(firstThread, subscription.endpoint)).toBe(false);
    expect(repository.hasPushSubscription(secondThread, subscription.endpoint)).toBe(true);
    expect(
      repository.database.prepare('SELECT COUNT(*) AS count FROM push_deliveries').get(),
    ).toEqual({ count: 0 });
  });
});

describe('event normalization', () => {
  it('waits for SSE drain and bounds post-high-water live buffering', async () => {
    class FakeSseWritable extends EventEmitter {
      readonly chunks: string[] = [];
      blocked = true;
      destroyed = false;

      write(chunk: string): boolean {
        this.chunks.push(chunk);
        return !this.blocked;
      }

      destroy(): this {
        this.destroyed = true;
        this.emit('close');
        return this;
      }
    }

    const event = (id: number): SafeEvent => ({
      id,
      threadId: 'thread',
      turnId: null,
      kind: 'warning',
      phase: 'state',
      payload: { id },
      createdAt: '2026-09-27T00:00:00.000Z',
    });

    const raw = new FakeSseWritable();
    const delivery = createSseDelivery(raw, 10, 2);
    let replaySettled = false;
    const replay = delivery.writeReplay(event(10)).then((result) => {
      replaySettled = true;
      return result;
    });
    await Promise.resolve();
    expect(replaySettled).toBe(false);
    raw.blocked = false;
    raw.emit('drain');
    await expect(replay).resolves.toBe(true);

    delivery.deliverLive(event(11));
    delivery.deliverLive(event(12));
    delivery.deliverLive(event(13));
    expect(delivery.closed).toBe(true);
    expect(raw.destroyed).toBe(true);

    const flushingRaw = new FakeSseWritable();
    flushingRaw.blocked = false;
    const flushing = createSseDelivery(flushingRaw, 20, 2);
    flushing.deliverLive(event(20));
    flushing.deliverLive(event(21));
    await flushing.finishReplay();
    expect(flushingRaw.chunks).toHaveLength(1);
    expect(flushingRaw.chunks[0]).toContain('id: 21\n');
  });

  it('drops hidden reasoning and redacts bounded command output', () => {
    expect(
      normalizeNotification(
        {
          method: 'item/reasoning/textDelta',
          params: { threadId: 't', turnId: 'u', delta: 'private' },
        },
        2_048,
      ),
    ).toBeNull();
    const event = normalizeNotification(
      {
        method: 'item/commandExecution/outputDelta',
        params: { threadId: 't', turnId: 'u', delta: `Bearer abc.def.ghi ${'x'.repeat(5_000)}` },
      },
      1_024,
    );
    expect(JSON.stringify(event)).not.toContain('abc.def.ghi');
    expect(Buffer.byteLength(JSON.stringify(event?.payload))).toBeLessThan(1_300);

    const completed = normalizeNotification(
      {
        method: 'item/completed',
        params: {
          threadId: 't',
          turnId: 'u',
          item: {
            id: 'command-1',
            type: 'commandExecution',
            command: 'curl -H "Authorization: Bearer abc.def.ghi" https://example.test',
            aggregatedOutput: 'password=output-secret',
            status: 'completed',
          },
        },
      },
      4_096,
    );
    expect(completed?.payload).toMatchObject({
      item: {
        type: 'commandExecution',
        command: 'curl -H "Authorization[REDACTED] [REDACTED]" https://example.test',
        aggregatedOutput: 'password[REDACTED]',
      },
    });
    expect(JSON.stringify(completed)).not.toContain('abc.def.ghi');
    expect(JSON.stringify(completed)).not.toContain('output-secret');
  });

  it('enforces the serialized byte ceiling and removes hostile secret-bearing fields', () => {
    const payload = sanitizeEventPayload(
      {
        safe: 'visible',
        env: { CODEX_WEB_SESSION_SECRET: 'do-not-store' },
        environment: { API_KEY: 'also-secret' },
        apiKey: 'key-secret',
        privateKey: '-----BEGIN PRIVATE KEY----- hidden -----END PRIVATE KEY-----',
        nested: {
          password: 'password-secret',
          output: `api_key=abcd1234 ${'x'.repeat(5_000)}`,
        },
        oversizedArray: Array.from({ length: 300 }, (_, index) => `value-${index}`),
      },
      256,
    );
    const serialized = JSON.stringify(payload);
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(256);
    expect(serialized).not.toContain('do-not-store');
    expect(serialized).not.toContain('also-secret');
    expect(serialized).not.toContain('key-secret');
    expect(serialized).not.toContain('password-secret');
    expect(serialized).not.toContain('BEGIN PRIVATE KEY');
  });
});
