import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AuxLlmUsage, CompactionTrigger } from '../algorithm/contracts.js';

export interface CompactionRecord {
  id: string;
  timestampMs: number;
  turn: number;
  kind: 'compact' | 'prune';
  trigger: CompactionTrigger;
  rationale: string;
  shadowedNodes: number;
  shadowedTokens: number;
  replacementTokens: number;
  directTokensReduced: number;
  auxInputTokens: number;
  auxOutputTokens: number;
  auxCachedTokens: number;
  auxCalls: number;
  stepsElapsedAfter: number;
  compoundedInputSaved: number;
}

export interface SessionSavingsSnapshot {
  sessionId: string;
  compactionCount: number;
  pruneCount: number;
  directTokensReduced: number;
  cumulativeInputTokensSaved: number;
  auxTokensSpent: number;
  netTokensSaved: number;
  observedInputTokens: number;
  baselineEstimatedInputTokens: number;
  savingsRatePct: number;
  currentSurfaceTokens: number;
  contextWindow: number;
  pressureRatio: number;
  memorySummaryPreview: string;
  recentEvents: CompactionRecord[];
  updatedAt: number;
}

export interface GlobalSavingsSummary {
  totalSessions: number;
  totalCompactions: number;
  totalPrunes: number;
  totalDirectTokensReduced: number;
  totalCumulativeInputTokensSaved: number;
  totalAuxTokensSpent: number;
  totalNetTokensSaved: number;
  updatedAt: number;
}

interface InternalSessionState {
  sessionId: string;
  compactionCount: number;
  pruneCount: number;
  directTokensReduced: number;
  cumulativeInputTokensSaved: number;
  auxTokensSpent: number;
  observedInputTokens: number;
  currentSurfaceTokens: number;
  contextWindow: number;
  memorySummaryPreview: string;
  events: CompactionRecord[];
  /** Running sum of net active surface token reduction currently avoiding re-transmission on every new LLM step. */
  activeReducedTokensPerStep: number;
  updatedAt: number;
}

const MAX_RECENT_EVENTS = 30;
const MAX_PERSISTED_SESSIONS = 200;

export interface HydratedSessionInput {
  sessionId: string;
  compactionCount: number;
  pruneCount: number;
  directTokensReduced: number;
  cumulativeInputTokensSaved: number;
  auxTokensSpent?: number;
  observedInputTokens: number;
  activeReducedTokensPerStep: number;
  currentSurfaceTokens?: number;
  contextWindow?: number;
  updatedAt?: number;
}

export class SavingsTracker {
  private readonly sessions = new Map<string, InternalSessionState>();
  private readonly globalFilePath: string;
  private readonly sessionsFilePath: string;
  private readonly knownSessionIds = new Set<string>();
  private globalTotals: GlobalSavingsSummary = {
    totalSessions: 0,
    totalCompactions: 0,
    totalPrunes: 0,
    totalDirectTokensReduced: 0,
    totalCumulativeInputTokensSaved: 0,
    totalAuxTokensSpent: 0,
    totalNetTokensSaved: 0,
    updatedAt: Date.now(),
  };
  private cursor = 1;
  private waiters = new Set<() => void>();
  private persistTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(dataDir: string) {
    this.globalFilePath = path.join(dataDir, 'stats.json');
    this.sessionsFilePath = path.join(dataDir, 'sessions.json');
  }

  getCursor(): number {
    return this.cursor;
  }

  hasSession(sessionId: string): boolean {
    return Boolean(sessionId && this.sessions.has(sessionId));
  }

  async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.globalFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.globalTotals = {
          totalSessions: Number(parsed.totalSessions) || 0,
          totalCompactions: Number(parsed.totalCompactions) || 0,
          totalPrunes: Number(parsed.totalPrunes) || 0,
          totalDirectTokensReduced: Number(parsed.totalDirectTokensReduced) || 0,
          totalCumulativeInputTokensSaved: Number(parsed.totalCumulativeInputTokensSaved) || 0,
          totalAuxTokensSpent: Number(parsed.totalAuxTokensSpent) || 0,
          totalNetTokensSaved: Number(parsed.totalNetTokensSaved) || 0,
          updatedAt: Number(parsed.updatedAt) || Date.now(),
        };
      }
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }

    try {
      const rawSessions = await fs.readFile(this.sessionsFilePath, 'utf8');
      const parsedSessions = JSON.parse(rawSessions);
      const list: unknown[] = Array.isArray(parsedSessions)
        ? parsedSessions
        : parsedSessions && typeof parsedSessions === 'object' && Array.isArray(parsedSessions.sessions)
          ? parsedSessions.sessions
          : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const sid = typeof rec.sessionId === 'string' ? rec.sessionId : '';
        if (!sid) continue;
        const direct = Math.max(0, Number(rec.directTokensReduced) || 0);
        const active = Math.max(0, Number(rec.activeReducedTokensPerStep ?? direct) || 0);
        this.sessions.set(sid, {
          sessionId: sid,
          compactionCount: Math.max(0, Number(rec.compactionCount) || 0),
          pruneCount: Math.max(0, Number(rec.pruneCount) || 0),
          directTokensReduced: direct,
          cumulativeInputTokensSaved: Math.max(0, Number(rec.cumulativeInputTokensSaved) || 0),
          auxTokensSpent: Math.max(0, Number(rec.auxTokensSpent) || 0),
          observedInputTokens: Math.max(0, Number(rec.observedInputTokens) || 0),
          currentSurfaceTokens: Math.max(0, Number(rec.currentSurfaceTokens) || 0),
          contextWindow: Math.max(0, Number(rec.contextWindow) || 0),
          memorySummaryPreview: typeof rec.memorySummaryPreview === 'string' ? rec.memorySummaryPreview : '',
          events: Array.isArray(rec.events) ? (rec.events as CompactionRecord[]).slice(0, MAX_RECENT_EVENTS) : [],
          activeReducedTokensPerStep: active,
          updatedAt: Number(rec.updatedAt) || Date.now(),
        });
        this.knownSessionIds.add(sid);
      }
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  hydrateSession(input: HydratedSessionInput): void {
    if (!input.sessionId || this.sessions.has(input.sessionId)) return;
    const direct = Math.max(0, Math.round(input.directTokensReduced));
    const active = Math.max(0, Math.round(input.activeReducedTokensPerStep));
    this.sessions.set(input.sessionId, {
      sessionId: input.sessionId,
      compactionCount: Math.max(0, Math.round(input.compactionCount)),
      pruneCount: Math.max(0, Math.round(input.pruneCount)),
      directTokensReduced: direct,
      cumulativeInputTokensSaved: Math.max(0, Math.round(input.cumulativeInputTokensSaved)),
      auxTokensSpent: Math.max(0, Math.round(input.auxTokensSpent ?? 0)),
      observedInputTokens: Math.max(0, Math.round(input.observedInputTokens)),
      currentSurfaceTokens: Math.max(0, Math.round(input.currentSurfaceTokens ?? 0)),
      contextWindow: Math.max(0, Math.round(input.contextWindow ?? 0)),
      memorySummaryPreview: '',
      events: [],
      activeReducedTokensPerStep: active,
      updatedAt: input.updatedAt ?? Date.now(),
    });
    this.knownSessionIds.add(input.sessionId);
    this.bump();
  }

  async flush(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    await fs.mkdir(path.dirname(this.globalFilePath), { recursive: true });
    const suffix = `${process.pid}-${Date.now()}`;
    const tmpGlobal = `${this.globalFilePath}.tmp-${suffix}`;
    await fs.writeFile(tmpGlobal, `${JSON.stringify(this.globalTotals, null, 2)}\n`, 'utf8');
    await fs.rename(tmpGlobal, this.globalFilePath);

    const persistedSessions = [...this.sessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_PERSISTED_SESSIONS)
      .map((s) => ({
        ...s,
        events: s.events.slice(0, MAX_RECENT_EVENTS),
      }));
    const tmpSessions = `${this.sessionsFilePath}.tmp-${suffix}`;
    await fs.writeFile(
      tmpSessions,
      `${JSON.stringify({ version: 1, sessions: persistedSessions }, null, 2)}\n`,
      'utf8',
    );
    await fs.rename(tmpSessions, this.sessionsFilePath);
  }

  close(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.flush().catch(() => {});
    }, 300);
  }

  private bump(): void {
    this.cursor += 1;
    for (const wake of this.waiters) wake();
    this.waiters.clear();
    this.schedulePersist();
  }

  waitForChange(sinceCursor: number, signal?: AbortSignal, timeoutMs = 25000): Promise<number> {
    if (this.cursor > sinceCursor || signal?.aborted) {
      return Promise.resolve(this.cursor);
    }
    return new Promise<number>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        this.waiters.delete(done);
        resolve(this.cursor);
      };
      const timer = setTimeout(done, timeoutMs);
      signal?.addEventListener('abort', done, { once: true });
      this.waiters.add(done);
    });
  }

  private ensureSession(sessionId: string): InternalSessionState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        sessionId,
        compactionCount: 0,
        pruneCount: 0,
        directTokensReduced: 0,
        cumulativeInputTokensSaved: 0,
        auxTokensSpent: 0,
        observedInputTokens: 0,
        currentSurfaceTokens: 0,
        contextWindow: 0,
        memorySummaryPreview: '',
        events: [],
        activeReducedTokensPerStep: 0,
        updatedAt: Date.now(),
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  recordReduction(input: {
    sessionId: string;
    turn: number;
    kind: 'compact' | 'prune';
    trigger: CompactionTrigger;
    rationale: string;
    shadowedNodes: number;
    shadowedTokens: number;
    replacementTokens: number;
    auxUsage: AuxLlmUsage;
  }): CompactionRecord {
    const state = this.ensureSession(input.sessionId);
    const directTokensReduced = Math.max(0, input.shadowedTokens - input.replacementTokens);
    const auxTotal = Math.max(
      0,
      input.auxUsage.inputTokens + input.auxUsage.cachedTokens + input.auxUsage.outputTokens,
    );

    const record: CompactionRecord = {
      id: randomUUID(),
      timestampMs: Date.now(),
      turn: input.turn,
      kind: input.kind,
      trigger: input.trigger,
      rationale: input.rationale,
      shadowedNodes: input.shadowedNodes,
      shadowedTokens: input.shadowedTokens,
      replacementTokens: input.replacementTokens,
      directTokensReduced,
      auxInputTokens: input.auxUsage.inputTokens,
      auxOutputTokens: input.auxUsage.outputTokens,
      auxCachedTokens: input.auxUsage.cachedTokens,
      auxCalls: input.auxUsage.calls,
      stepsElapsedAfter: 0,
      compoundedInputSaved: 0,
    };

    if (!this.knownSessionIds.has(input.sessionId)) {
      this.knownSessionIds.add(input.sessionId);
      this.globalTotals.totalSessions += 1;
    }

    if (input.kind === 'compact') {
      state.compactionCount += 1;
      this.globalTotals.totalCompactions += 1;
    } else {
      state.pruneCount += 1;
      this.globalTotals.totalPrunes += 1;
    }

    state.directTokensReduced += directTokensReduced;
    state.auxTokensSpent += auxTotal;
    state.activeReducedTokensPerStep += directTokensReduced;
    state.events.unshift(record);
    if (state.events.length > MAX_RECENT_EVENTS) {
      state.events.length = MAX_RECENT_EVENTS;
    }
    state.updatedAt = record.timestampMs;

    this.globalTotals.totalDirectTokensReduced += directTokensReduced;
    this.globalTotals.totalAuxTokensSpent += auxTotal;
    this.globalTotals.totalNetTokensSaved =
      this.globalTotals.totalCumulativeInputTokensSaved - this.globalTotals.totalAuxTokensSpent;
    this.globalTotals.updatedAt = record.timestampMs;

    this.bump();
    return record;
  }

  recordAuxOverheadOnly(sessionId: string, auxUsage: AuxLlmUsage): void {
    const auxTotal = Math.max(0, auxUsage.inputTokens + auxUsage.cachedTokens + auxUsage.outputTokens);
    if (auxTotal === 0) return;
    const state = this.ensureSession(sessionId);
    state.auxTokensSpent += auxTotal;
    state.updatedAt = Date.now();
    this.globalTotals.totalAuxTokensSpent += auxTotal;
    this.globalTotals.totalNetTokensSaved =
      this.globalTotals.totalCumulativeInputTokensSaved - this.globalTotals.totalAuxTokensSpent;
    this.globalTotals.updatedAt = state.updatedAt;
    this.bump();
  }

  /**
   * Called whenever an assistant step completes in a session.
   * Every active reduction on the surface avoided re-sending `activeReducedTokensPerStep`
   * input tokens on this LLM request!
   */
  recordModelStepCompleted(
    sessionId: string,
    observedInputTokens: number,
    surfaceTokens: number,
    contextWindow: number,
  ): void {
    const state = this.ensureSession(sessionId);
    if (observedInputTokens > 0) {
      state.observedInputTokens += observedInputTokens;
    }
    if (surfaceTokens > 0) state.currentSurfaceTokens = surfaceTokens;
    if (contextWindow > 0) state.contextWindow = contextWindow;

    if (observedInputTokens > 0 && state.activeReducedTokensPerStep > 0) {
      const savedThisStep = state.activeReducedTokensPerStep;
      state.cumulativeInputTokensSaved += savedThisStep;
      for (const ev of state.events) {
        ev.stepsElapsedAfter += 1;
        ev.compoundedInputSaved += ev.directTokensReduced;
      }
      this.globalTotals.totalCumulativeInputTokensSaved += savedThisStep;
      this.globalTotals.totalNetTokensSaved =
        this.globalTotals.totalCumulativeInputTokensSaved - this.globalTotals.totalAuxTokensSpent;
      this.globalTotals.updatedAt = Date.now();
    }
    state.updatedAt = Date.now();
    this.bump();
  }

  updateSessionContext(
    sessionId: string,
    surfaceTokens: number,
    contextWindow: number,
    memorySummaryPreview?: string,
  ): void {
    const state = this.ensureSession(sessionId);
    state.currentSurfaceTokens = surfaceTokens;
    if (contextWindow > 0) state.contextWindow = contextWindow;
    if (memorySummaryPreview !== undefined) {
      state.memorySummaryPreview = memorySummaryPreview;
    }
    state.updatedAt = Date.now();
    this.bump();
  }

  resetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.bump();
  }

  getSessionSnapshot(sessionId: string): SessionSavingsSnapshot {
    const state = this.sessions.get(sessionId);
    if (!state) {
      return {
        sessionId,
        compactionCount: 0,
        pruneCount: 0,
        directTokensReduced: 0,
        cumulativeInputTokensSaved: 0,
        auxTokensSpent: 0,
        netTokensSaved: 0,
        observedInputTokens: 0,
        baselineEstimatedInputTokens: 0,
        savingsRatePct: 0,
        currentSurfaceTokens: 0,
        contextWindow: 0,
        pressureRatio: 0,
        memorySummaryPreview: '',
        recentEvents: [],
        updatedAt: Date.now(),
      };
    }

    // Before the first post-compaction step completes, show direct reduction as effective floor for display;
    // once steps run, cumulativeInputTokensSaved captures true compounding input savings.
    const grossSaved = Math.max(state.cumulativeInputTokensSaved, state.directTokensReduced);
    const netTokensSaved = grossSaved - state.auxTokensSpent;
    const baselineEstimatedInputTokens = state.observedInputTokens + state.cumulativeInputTokensSaved;
    const savingsRatePct =
      baselineEstimatedInputTokens > 0
        ? Math.round((Math.max(0, state.cumulativeInputTokensSaved - state.auxTokensSpent) / baselineEstimatedInputTokens) * 1000) / 10
        : state.currentSurfaceTokens + state.directTokensReduced > 0
          ? Math.round((state.directTokensReduced / (state.currentSurfaceTokens + state.directTokensReduced)) * 1000) / 10
          : 0;

    return {
      sessionId: state.sessionId,
      compactionCount: state.compactionCount,
      pruneCount: state.pruneCount,
      directTokensReduced: state.directTokensReduced,
      cumulativeInputTokensSaved: state.cumulativeInputTokensSaved,
      auxTokensSpent: state.auxTokensSpent,
      netTokensSaved,
      observedInputTokens: state.observedInputTokens,
      baselineEstimatedInputTokens,
      savingsRatePct,
      currentSurfaceTokens: state.currentSurfaceTokens,
      contextWindow: state.contextWindow,
      pressureRatio:
        state.contextWindow > 0 ? Math.min(1, state.currentSurfaceTokens / state.contextWindow) : 0,
      memorySummaryPreview: state.memorySummaryPreview,
      recentEvents: state.events.map((e) => ({ ...e })),
      updatedAt: state.updatedAt,
    };
  }

  getGlobalSummary(): GlobalSavingsSummary {
    return { ...this.globalTotals };
  }
}
