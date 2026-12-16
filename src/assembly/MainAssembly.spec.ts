import { beforeEach, describe, it, expect, vi } from 'vitest';
import { type TimeStamp } from '@datadog/js-core/time';
import { DISCARDED } from '@datadog/js-core/assembly';
import { MainAssembly } from './MainAssembly';
import { BeforeSend } from './BeforeSend';
import { createFormatHooks, type FormatHooks } from './hooks';
import {
  EventFormat,
  EventKind,
  EventManager,
  EventSource,
  EventTrack,
  type RawRumEvent,
  type RawTelemetryEvent,
  type ServerEvent,
  type ServerRumEvent,
  type ServerTelemetryEvent,
} from '../event';
import type { RumEvent, RawRumData } from '../domain/rum';
import type { RawTelemetryData } from '../domain/telemetry';

const RAW_ERROR_DATA: RawRumData = {
  type: 'error',
  error: { id: '1', message: 'test', source: 'custom', handling: 'handled' },
};

const RAW_TELEMETRY_DATA: RawTelemetryData = {
  type: 'telemetry',
  telemetry: { type: 'log', status: 'error', message: 'sdk error' },
};

describe('MainAssembly', () => {
  let eventManager: EventManager;
  let hooks: FormatHooks;
  let beforeSend: BeforeSend;
  let serverEvents: ServerEvent[];

  function notifyRawRumEvent(overrides?: Partial<RawRumEvent>) {
    eventManager.notify({
      kind: EventKind.RAW,
      format: EventFormat.RUM,
      data: RAW_ERROR_DATA,
      ...overrides,
    });
  }

  function notifyRawTelemetryEvent(overrides?: Partial<RawTelemetryEvent>) {
    eventManager.notify({
      kind: EventKind.RAW,
      format: EventFormat.TELEMETRY,
      data: RAW_TELEMETRY_DATA,
      ...overrides,
    });
  }

  function notifyRawLog(message: string) {
    eventManager.notify({
      kind: EventKind.RAW,
      format: EventFormat.LOGS,
      startTime: 123 as TimeStamp,
      data: { date: 123, message, status: 'info' },
    });
  }

  beforeEach(() => {
    eventManager = new EventManager();
    hooks = createFormatHooks();
    beforeSend = new BeforeSend();
    serverEvents = [];

    eventManager.registerHandler<ServerEvent>({
      canHandle: (event): event is ServerEvent => event.kind === EventKind.SERVER,
      handle: (event) => serverEvents.push(event),
    });

    new MainAssembly(eventManager, hooks, beforeSend);
  });

  it('favors raw event attributes over hook attributes', () => {
    hooks.registerRum(() => ({ date: 999, session: { id: 'hook-session' } }));

    notifyRawRumEvent({ data: { ...RAW_ERROR_DATA, date: 1234567890 } });

    expect(serverEvents).toHaveLength(1);
    const rumEvent = serverEvents[0].data as RumEvent;
    expect(rumEvent.date).toBe(1234567890);
    expect(rumEvent.session.id).toBe('hook-session');
  });

  it('uses hook attributes when raw event does not provide them', () => {
    hooks.registerRum(() => ({ date: 999, session: { id: 'hook-session' } }));

    notifyRawRumEvent();

    expect(serverEvents).toHaveLength(1);
    const rumEvent = serverEvents[0].data as RumEvent;
    expect(rumEvent.date).toBe(999);
    expect(rumEvent.session.id).toBe('hook-session');
  });

  it('lets event context replace a conflicting nested global context value', () => {
    hooks.registerRum(() => ({ context: { feature: { owner: 'global', enabled: true }, build: '1.2.3' } }));

    notifyRawRumEvent({
      data: { ...RAW_ERROR_DATA, context: { feature: { owner: 'event' } } },
    });

    expect((serverEvents[0].data as RumEvent).context).toEqual({
      feature: { owner: 'event' },
      build: '1.2.3',
    });
  });

  it('clones nested event context values before storing the assembled event', () => {
    const eventContext = { feature: { owner: 'event' } };
    hooks.registerRum(() => ({ context: { build: '1.2.3' } }));

    notifyRawRumEvent({ data: { ...RAW_ERROR_DATA, context: eventContext } });
    eventContext.feature.owner = 'changed';

    expect((serverEvents[0].data as RumEvent).context).toEqual({
      feature: { owner: 'event' },
      build: '1.2.3',
    });
  });

  it('discards events when hook returns DISCARDED', () => {
    hooks.registerRum(() => DISCARDED);

    notifyRawRumEvent();

    expect(serverEvents).toHaveLength(0);
  });

  it('passes startTime from raw event to hooks', () => {
    hooks.registerRum((params) => ({ date: params.startTime }));

    notifyRawRumEvent({ startTime: 42 as TimeStamp });

    expect(serverEvents).toHaveLength(1);
    const rumEvent = serverEvents[0].data as RumEvent;
    expect(rumEvent.date).toBe(42);
  });

  it('emits ServerRumEvent with source MAIN', () => {
    hooks.registerRum(() => ({}));

    notifyRawRumEvent();

    expect((serverEvents[0] as ServerRumEvent).source).toBe(EventSource.MAIN);
  });

  it('applies beforeSendRum to fully assembled RUM events after hooks', () => {
    hooks.registerRum(() => ({ session: { id: 'hook-session' } }));
    const applySpy = vi.spyOn(beforeSend, 'apply').mockImplementation((event) => {
      expect(event.session.id).toBe('hook-session');
      if (event.type === 'error') {
        event.error.message = 'modified';
      }
      return event;
    });

    notifyRawRumEvent();

    expect(applySpy).toHaveBeenCalledWith(expect.any(Object), 'main');
    expect(serverEvents[0].data).toMatchObject({ error: { message: 'modified' } });
  });

  it('does not emit RUM events discarded by beforeSendRum', () => {
    hooks.registerRum(() => ({}));
    vi.spyOn(beforeSend, 'apply').mockReturnValue(undefined);

    notifyRawRumEvent();

    expect(serverEvents).toHaveLength(0);
  });

  it('drops a main log before beforeSendLog when an enrichment hook discards it', () => {
    hooks.registerLogs(() => DISCARDED);
    const applyLog = vi.spyOn(beforeSend, 'applyLog');

    notifyRawLog('not collected');

    expect(serverEvents).toEqual([]);
    expect(applyLog).not.toHaveBeenCalled();
  });

  it('emits only the main log kept by beforeSendLog after enrichment', () => {
    hooks.registerLogs(() => ({ application_id: 'main-app' }));
    const applyLog = vi
      .spyOn(beforeSend, 'applyLog')
      .mockImplementationOnce((log) => ({ ...log, message: 'redacted' }))
      .mockReturnValueOnce(undefined);

    notifyRawLog('keep');
    notifyRawLog('discard');

    expect(applyLog).toHaveBeenCalledWith(expect.objectContaining({ application_id: 'main-app' }), 'main');
    expect(serverEvents).toHaveLength(1);
    expect(serverEvents[0]).toMatchObject({
      track: EventTrack.LOGS,
      source: EventSource.MAIN,
      data: { application_id: 'main-app', message: 'redacted' },
    });
  });

  describe('TELEMETRY events', () => {
    it('emits ServerTelemetryEvent with source MAIN', () => {
      hooks.registerTelemetry(() => ({}));
      const applySpy = vi.spyOn(beforeSend, 'apply');

      notifyRawTelemetryEvent();

      expect(serverEvents).toHaveLength(1);
      expect((serverEvents[0] as ServerTelemetryEvent).source).toBe(EventSource.MAIN);
      expect(applySpy).not.toHaveBeenCalled();
    });

    it('discards telemetry events when hook returns DISCARDED', () => {
      hooks.registerTelemetry(() => DISCARDED);

      notifyRawTelemetryEvent();

      expect(serverEvents).toHaveLength(0);
    });

    it('passes startTime from raw event to telemetry hook', () => {
      hooks.registerTelemetry((params) => ({ date: params.startTime }));

      notifyRawTelemetryEvent({ startTime: 42 as TimeStamp });

      expect(serverEvents).toHaveLength(1);
      expect(serverEvents[0].data).toMatchObject({ date: 42 });
    });
  });
});
