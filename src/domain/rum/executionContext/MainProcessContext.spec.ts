import { mockFs } from '../../../mocks.specUtil';

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/mock/user/data') },
}));

vi.mock('../../../tools/display', () => ({
  display: { error: vi.fn() },
}));

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { timeStampNow } from '@datadog/js-core/time';
import { DISCARDED } from '@datadog/js-core/assembly';
import { MainProcessContext } from './MainProcessContext';
import { PROCESS_UPDATE_INTERVAL } from './executionContext.constants';
import { EventManager, EventKind, EventFormat, EventSource, LifecycleKind, type RawRumEvent } from '../../../event';
import { createFormatHooks, type FormatHooks } from '../../../assembly';
import type { SessionManager } from '../../session';
import type { RawRumExecutionContext, RawRumView } from '../types';

vi.mock('node:fs/promises');
const mfs = mockFs();

describe('MainProcessContext', () => {
  let eventManager: EventManager;
  let hooks: FormatHooks;
  let rawRumEvents: RawRumEvent[];
  let currentSessionId: string;
  let getTrackedSessionId: Mock<SessionManager['getTrackedSessionId']>;
  let context: MainProcessContext;

  beforeEach(async () => {
    vi.useFakeTimers();
    mfs.readFile.mockRejectedValue(new Error('ENOENT'));
    mfs.writeFile.mockResolvedValue(undefined);

    eventManager = new EventManager();
    hooks = createFormatHooks();
    rawRumEvents = [];
    eventManager.registerHandler<RawRumEvent>({
      canHandle: (e): e is RawRumEvent => e.kind === EventKind.RAW && e.format === EventFormat.RUM,
      handle: (e) => rawRumEvents.push(e),
    });

    currentSessionId = 'session-1';
    getTrackedSessionId = vi.fn(() => currentSessionId);
    const sessionManager = {
      getSession: () => ({ id: currentSessionId, status: 'active' }),
      getTrackedSessionId,
    } as unknown as SessionManager;

    context = await MainProcessContext.start(eventManager, hooks, sessionManager);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    mfs.reset();
    context.stop();
  });

  it('emits a view and an execution_context event on start, cross-tagged with each other', () => {
    expect(rawRumEvents).toHaveLength(2);

    const view = rawRumEvents.find((e) => e.data.type === 'view')!;
    const executionContext = rawRumEvents.find((e) => e.data.type === 'execution_context')!;
    const viewData = view.data as RawRumView;
    const contextData = executionContext.data as RawRumExecutionContext;

    expect(viewData.view.id).toBe('session-1');
    expect(viewData.view.is_fake).toBe(true);
    expect(contextData.execution_context.type).toBe('main-process');
    expect(contextData.execution_context.name).toBe('Main Process');
    expect(contextData.execution_context.instance_id).toBe(String(process.pid));

    expect(hooks.triggerRum({ eventType: 'view', startTime: view.startTime!, source: EventSource.MAIN })).toMatchObject(
      { execution_context: { id: contextData.execution_context.id, name: 'Main Process' } }
    );
    expect(
      hooks.triggerRum({
        eventType: 'execution_context',
        startTime: executionContext.startTime!,
        source: EventSource.MAIN,
      })
    ).toMatchObject({ view: { id: 'session-1' } });
  });

  it('does not tag an execution_context event with its own execution_context field', () => {
    // Regression: this hook must not tag execution_context events at all — otherwise combine()
    // lets its name fill in for any execution_context event (main's own or a renderer's) whose
    // own name hasn't resolved yet (undefined at emit time), since both reach here with source
    // MAIN — RendererProcessContexts's own tagging code also runs in the main process.
    const executionContext = rawRumEvents.find((e) => e.data.type === 'execution_context')!;
    const result = hooks.triggerRum({
      eventType: 'execution_context',
      startTime: executionContext.startTime!,
      source: EventSource.MAIN,
    }) as { execution_context?: unknown };
    expect(result.execution_context).toBeUndefined();
  });

  it('ignores an empty batch and emits one updated view for a non-empty batch', () => {
    const startTime = rawRumEvents[0].startTime!;
    vi.advanceTimersByTime(10);
    context.getApi().addFeatureFlagEvaluations({});
    expect(rawRumEvents).toHaveLength(2);

    context.getApi().addFeatureFlagEvaluations({ search: true, theme: 'dark' });
    expect(rawRumEvents).toHaveLength(3);

    const update = rawRumEvents[rawRumEvents.length - 1];
    expect(update.data).toMatchObject({
      type: 'view',
      view: { id: 'session-1', is_active: true },
      _dd: { document_version: 2 },
    });
    expect(update.startTime).toBe(startTime);
    expect(hooks.triggerRum({ eventType: 'view', startTime, source: EventSource.MAIN })).toMatchObject({
      feature_flags: { search: true, theme: 'dark' },
    });
  });

  it('stops accepting flags at expiry, retains the final view flags, and resets on renewal', () => {
    const startTime = rawRumEvents[0].startTime!;
    context.getApi().addFeatureFlagEvaluations({ search: true });
    vi.advanceTimersByTime(10);
    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_EXPIRED });
    const finalView = rawRumEvents.filter((event) => event.data.type === 'view').slice(-1)[0];
    expect(finalView.data).toMatchObject({ view: { is_active: false } });
    expect(hooks.triggerRum({ eventType: 'view', startTime, source: EventSource.MAIN })).toMatchObject({
      feature_flags: { search: true },
    });
    const count = rawRumEvents.length;
    context.getApi().addFeatureFlagEvaluations({ search: false });
    expect(rawRumEvents).toHaveLength(count);

    vi.advanceTimersByTime(10);
    currentSessionId = 'session-2';
    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_RENEW });
    expect(
      hooks.triggerRum({ eventType: 'error', startTime: timeStampNow(), source: EventSource.MAIN })
    ).not.toHaveProperty('feature_flags');
  });

  it('span hook tags spans within the pair with _dd.execution_context.id', () => {
    const executionContext = rawRumEvents.find((e) => e.data.type === 'execution_context')!;
    const contextData = (executionContext.data as RawRumExecutionContext).execution_context;

    expect(hooks.triggerSpan({ startTime: executionContext.startTime!, source: EventSource.MAIN })).toMatchObject({
      meta: { '_dd.execution_context.id': contextData.id },
    });
  });

  it('tags main logs with the execution context, without adding a fake view or tagging renderer logs', () => {
    const executionContext = rawRumEvents.find((e) => e.data.type === 'execution_context')!;
    const contextData = (executionContext.data as RawRumExecutionContext).execution_context;

    expect(hooks.triggerLogs({ startTime: executionContext.startTime!, source: EventSource.MAIN })).toEqual({
      execution_context: { id: contextData.id, type: 'main-process', name: 'Main Process' },
    });
    expect(hooks.triggerLogs({ startTime: executionContext.startTime!, source: EventSource.RENDERER })).toBeUndefined();
  });

  it('keeps tracked history while leaving an unsampled session without a context', () => {
    const originalStart = rawRumEvents[0].startTime!;
    const originalId = (
      rawRumEvents.find((event) => event.data.type === 'execution_context')!.data as RawRumExecutionContext
    ).execution_context.id;
    context.getApi().addFeatureFlagEvaluations({ search: 'tracked' });

    vi.advanceTimersByTime(1_000);
    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_EXPIRED });
    currentSessionId = 'session-2';
    getTrackedSessionId.mockReturnValue(undefined);
    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_RENEW });
    const unsampledStart = timeStampNow();
    rawRumEvents.length = 0;
    context.getApi().addFeatureFlagEvaluations({ search: 'unsampled' });
    vi.advanceTimersByTime(PROCESS_UPDATE_INTERVAL);
    expect(rawRumEvents).toEqual([]);
    expect(hooks.triggerLogs({ startTime: unsampledStart, source: EventSource.MAIN })).toBeUndefined();
    expect(hooks.triggerSpan({ startTime: unsampledStart, source: EventSource.MAIN })).toBe(DISCARDED);
    expect(hooks.triggerTelemetry({ startTime: unsampledStart, source: EventSource.MAIN })).toBeUndefined();
    expect(
      hooks.triggerRum({ eventType: 'error', startTime: unsampledStart, source: EventSource.MAIN })
    ).not.toHaveProperty('feature_flags');
    expect(hooks.triggerRum({ eventType: 'error', startTime: originalStart, source: EventSource.MAIN })).toMatchObject({
      feature_flags: { search: 'tracked' },
    });
    expect(hooks.triggerLogs({ startTime: originalStart, source: EventSource.MAIN })).toMatchObject({
      execution_context: { id: originalId },
    });

    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_EXPIRED });
    currentSessionId = 'session-3';
    getTrackedSessionId.mockReturnValue('session-3');
    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_RENEW });
    const newContextId = (
      rawRumEvents.find((event) => event.data.type === 'execution_context')!.data as RawRumExecutionContext
    ).execution_context.id;
    expect(newContextId).not.toBe(originalId);
    expect(hooks.triggerLogs({ startTime: timeStampNow(), source: EventSource.MAIN })).toMatchObject({
      execution_context: { id: newContextId },
    });
  });

  it('keeps logs without an execution context during a session gap', () => {
    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_EXPIRED });
    vi.advanceTimersByTime(PROCESS_UPDATE_INTERVAL / 2);

    expect(hooks.triggerLogs({ startTime: timeStampNow(), source: EventSource.MAIN })).toBeUndefined();
  });

  it('SESSION_RENEW starts a new pair with a new execution_context.id but the same instance_id', () => {
    const initialContextId = (
      rawRumEvents.find((e) => e.data.type === 'execution_context')!.data as RawRumExecutionContext
    ).execution_context.id;

    currentSessionId = 'session-2';
    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_RENEW });

    const newContextEvents = rawRumEvents.filter((e) => e.data.type === 'execution_context');
    const newContext = newContextEvents[newContextEvents.length - 1].data as RawRumExecutionContext;
    expect(newContext.execution_context.id).not.toBe(initialContextId);
    expect(newContext.execution_context.instance_id).toBe(String(process.pid));
    expect(newContext._dd.document_version).toBe(1);

    const newView = rawRumEvents.filter((e) => e.data.type === 'view').slice(-1)[0].data as RawRumView;
    expect(newView.view.id).toBe('session-2');
    expect(newView.view.is_active).toBe(true);
  });

  it('SESSION_EXPIRED emits a final inactive view and a final execution_context update with no exit_reason, at the pinned startTime', () => {
    const originalStartTime = rawRumEvents[0].startTime;
    // Advance the clock without reaching PROCESS_UPDATE_INTERVAL, so only the elapsed "now" moves
    // and no heartbeat fires in between.
    vi.advanceTimersByTime(PROCESS_UPDATE_INTERVAL / 2);
    rawRumEvents.length = 0;
    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_EXPIRED });

    expect(rawRumEvents).toHaveLength(2);
    const view = rawRumEvents.find((e) => e.data.type === 'view')!;
    const executionContext = rawRumEvents.find((e) => e.data.type === 'execution_context')!;

    expect((view.data as RawRumView).view.is_active).toBe(false);
    expect((view.data as RawRumView)._dd.document_version).toBe(2);
    expect((executionContext.data as RawRumExecutionContext).execution_context.exit_reason).toBeUndefined();
    expect((executionContext.data as RawRumExecutionContext)._dd.document_version).toBe(2);
    // Both assembled at the pair's original pinned startTime, not a fresh now() read taken when
    // SESSION_EXPIRED actually fires (after the clock has already moved).
    expect(view.startTime).toBe(originalStartTime);
    expect(executionContext.startTime).toBe(originalStartTime);
  });

  it('closes the view and execution_context histories on SESSION_EXPIRED, so telemetry during the gap resolves to neither', () => {
    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_EXPIRED });
    vi.advanceTimersByTime(PROCESS_UPDATE_INTERVAL / 2);
    const duringTheGap = timeStampNow();

    // FakeViewContext discards main-sourced RUM events outside an active view, so a closed view history
    // surfaces as DISCARDED.
    expect(hooks.triggerRum({ eventType: 'view', startTime: duringTheGap, source: EventSource.MAIN })).toBe(DISCARDED);
    // Spans only consult mainHistory (not fakeViewContext), so this checks that mainHistory is closed too.
    expect(hooks.triggerSpan({ startTime: duringTheGap, source: EventSource.MAIN })).toBe(DISCARDED);
  });

  it('heartbeat emits every PROCESS_UPDATE_INTERVAL, always at the pinned startTime', () => {
    const originalStartTime = rawRumEvents[0].startTime;
    rawRumEvents.length = 0;
    vi.advanceTimersByTime(PROCESS_UPDATE_INTERVAL);

    expect(rawRumEvents).toHaveLength(1);
    const heartbeat = rawRumEvents[0].data as RawRumExecutionContext;
    expect(heartbeat._dd.document_version).toBe(2);
    expect(heartbeat.execution_context.duration).toBeGreaterThanOrEqual(0);
    // Assembled at the pair's original pinned startTime, not a fresh now() read taken when the
    // heartbeat fires PROCESS_UPDATE_INTERVAL later.
    expect(rawRumEvents[0].startTime).toBe(originalStartTime);
  });

  it('SESSION_EXPIRED stops the heartbeat', () => {
    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_EXPIRED });
    rawRumEvents.length = 0;
    vi.advanceTimersByTime(PROCESS_UPDATE_INTERVAL * 3);
    expect(rawRumEvents).toHaveLength(0);
  });

  it('stop() tears down the heartbeat', () => {
    context.stop();
    rawRumEvents.length = 0;
    vi.advanceTimersByTime(PROCESS_UPDATE_INTERVAL * 3);
    expect(rawRumEvents).toHaveLength(0);
  });

  it('resolves execution_context by time even after a SESSION_RENEW, matching what a replayed crash file needs', () => {
    const originalEvent = rawRumEvents.find((e) => e.data.type === 'execution_context')!;
    const originalStartTime = originalEvent.startTime!;
    const originalContextId = (originalEvent.data as RawRumExecutionContext).execution_context.id;

    vi.advanceTimersByTime(PROCESS_UPDATE_INTERVAL / 2);
    currentSessionId = 'session-2';
    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_RENEW });

    const renewedEvent = rawRumEvents.filter((e) => e.data.type === 'execution_context').slice(-1)[0];
    const renewedStartTime = renewedEvent.startTime!;
    const renewedContextId = (renewedEvent.data as RawRumExecutionContext).execution_context.id;

    expect(
      hooks.triggerRum({ eventType: 'view', startTime: originalStartTime, source: EventSource.MAIN })
    ).toMatchObject({ execution_context: { id: originalContextId } });
    expect(
      hooks.triggerRum({ eventType: 'view', startTime: renewedStartTime, source: EventSource.MAIN })
    ).toMatchObject({ execution_context: { id: renewedContextId } });
    expect(hooks.triggerLogs({ startTime: originalStartTime, source: EventSource.MAIN })).toMatchObject({
      execution_context: { id: originalContextId },
    });
    expect(hooks.triggerLogs({ startTime: renewedStartTime, source: EventSource.MAIN })).toMatchObject({
      execution_context: { id: renewedContextId },
    });
  });

  it('starts no state while consent is refused at start, until a session starts', async () => {
    context.stop();
    rawRumEvents.length = 0;
    const session: { trackedSessionId?: string } = {};
    const refusedSessionManager = {
      getSession: () =>
        session.trackedSessionId ? { id: session.trackedSessionId, status: 'active' } : { status: 'not-granted' },
      getTrackedSessionId: () => session.trackedSessionId,
    } as unknown as SessionManager;

    context = await MainProcessContext.start(eventManager, createFormatHooks(), refusedSessionManager);
    context.getApi().addFeatureFlagEvaluations({ refused_flag: true });

    expect(rawRumEvents).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    session.trackedSessionId = 'session-2';
    eventManager.notify({ kind: EventKind.LIFECYCLE, lifecycle: LifecycleKind.SESSION_RENEW });

    expect(rawRumEvents.map((e) => e.data.type)).toEqual(['view', 'execution_context']);
    expect((rawRumEvents[0].data as RawRumView).view.id).toBe('session-2');
  });

  describe('with a pre-existing history file left open by a previous run', () => {
    it('closes the prior context when the new session is unsampled', async () => {
      context.stop();
      const previousTime = timeStampNow();
      mfs.readFile.mockResolvedValue(
        JSON.stringify([{ value: { id: 'previous-id', type: 'main-process' }, startTime: previousTime, endTime: null }])
      );
      vi.advanceTimersByTime(1_000);
      const localHooks = createFormatHooks();
      const localContext = await MainProcessContext.start(eventManager, localHooks, {
        getSession: () => ({ id: 'unsampled', status: 'active' }),
        getTrackedSessionId: () => undefined,
      } as unknown as SessionManager);

      expect(localHooks.triggerLogs({ startTime: previousTime, source: EventSource.MAIN })).toMatchObject({
        execution_context: { id: 'previous-id' },
      });
      expect(localHooks.triggerLogs({ startTime: timeStampNow(), source: EventSource.MAIN })).toBeUndefined();
      localContext.stop();
    });

    it('does not tag the new pair with the stale entry', async () => {
      context.stop();
      mfs.readFile.mockResolvedValue(
        JSON.stringify([{ value: { id: 'stale-id', type: 'main-process' }, startTime: 0, endTime: null }])
      );

      const localEventManager = new EventManager();
      const localHooks = createFormatHooks();
      const localRawRumEvents: RawRumEvent[] = [];
      localEventManager.registerHandler<RawRumEvent>({
        canHandle: (e): e is RawRumEvent => e.kind === EventKind.RAW && e.format === EventFormat.RUM,
        handle: (e) => localRawRumEvents.push(e),
      });
      const localSessionManager = {
        getSession: () => ({ id: 'session-new', status: 'active' }),
        getTrackedSessionId: () => 'session-new',
      } as unknown as SessionManager;

      const localContext = await MainProcessContext.start(localEventManager, localHooks, localSessionManager);

      const newContextEvent = localRawRumEvents.find((e) => e.data.type === 'execution_context')!;
      const newContextId = (newContextEvent.data as RawRumExecutionContext).execution_context.id;
      expect(newContextId).not.toBe('stale-id');

      expect(
        localHooks.triggerRum({
          eventType: 'view',
          startTime: newContextEvent.startTime!,
          source: EventSource.MAIN,
        })
      ).toMatchObject({ execution_context: { id: newContextId } });

      localContext.stop();
    });
  });
});
