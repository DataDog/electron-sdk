import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LogsEvent } from '../domain/logs';
import type { RendererRumEvent, RumEvent, RumLongTaskEvent, RumVitalDurationEvent } from '../domain/rum';
import {
  createServerRumAction,
  createServerRumError,
  createServerRumResource,
  createServerRumView,
} from '../mocks.specUtil';
import { display } from '../tools/display';
import { BeforeSend } from './BeforeSend';

vi.mock('../tools/display', () => ({
  display: { error: vi.fn(), warn: vi.fn() },
}));

describe('beforeSendRum', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns the event unchanged when beforeSendRum is not configured', () => {
    const event = createServerRumError();

    expect(new BeforeSend().apply(event, 'main')).toBe(event);
  });

  it('uses common modifiable fields for an unknown renderer event type', () => {
    const event = {
      ...createServerRumError({ service: 'original-service' }),
      type: 'future_event',
    } as unknown as RendererRumEvent;
    const beforeSend = new BeforeSend((modifiableEvent) => {
      modifiableEvent.service = 'modified-service';
      modifiableEvent.context = { scrubbed: true };
      return true;
    });

    expect(beforeSend.apply(event, 'renderer')).toMatchObject({
      type: 'future_event',
      service: 'modified-service',
      context: { scrubbed: true },
    });
  });

  it('lets beforeSendRum modify supported fields on a fully assembled event', () => {
    const event = createServerRumError({
      service: 'original-service',
      context: { secret: 'token' },
      error: { message: 'secret message', stack: 'secret stack' },
    });
    const beforeSend = new BeforeSend((modifiableEvent, context) => {
      expect(context).toEqual({ source: 'main' });
      expect(modifiableEvent.session.id).toBe('2');
      if (modifiableEvent.type === 'error') {
        modifiableEvent.service = 'modified-service';
        modifiableEvent.view.name = 'modified-view';
        modifiableEvent.context = { scrubbed: true };
        modifiableEvent.error.message = 'redacted';
        modifiableEvent.error.stack = 'redacted';
      }
      return true;
    });

    expect(beforeSend.apply(event, 'main')).toMatchObject({
      service: 'modified-service',
      view: { name: 'modified-view' },
      context: { scrubbed: true },
      error: { message: 'redacted', stack: 'redacted' },
    });
  });

  it('ignores modifications to protected fields', () => {
    const event = createServerRumError();
    const originalDate = event.date;
    const beforeSend = new BeforeSend((modifiableEvent) => {
      if (modifiableEvent.type === 'error') {
        Object.assign(modifiableEvent, { type: 'view', date: 42 });
        Object.assign(modifiableEvent.session, { id: 'changed-session' });
        Object.assign(modifiableEvent.error, { source: 'network' });
      }
      return true;
    });

    const result = beforeSend.apply(event, 'main');

    expect(result?.type).toBe('error');
    expect(result?.date).toBe(originalDate);
    expect(result?.session.id).toBe('2');
    expect(result).toMatchObject({ error: { source: 'source' } });
  });

  it('ignores wrong-type modifications to allowlisted fields', () => {
    const event = createServerRumError({
      service: 'original-service',
      context: { secret: 'keep' },
      error: { message: 'original-message' },
    });
    const beforeSend = new BeforeSend((modifiableEvent) => {
      Object.assign(modifiableEvent, { service: 42, context: ['invalid'] });
      if (modifiableEvent.type === 'error') {
        Object.assign(modifiableEvent.error, { message: { invalid: true } });
      }
      return true;
    });

    expect(beforeSend.apply(event, 'main')).toMatchObject({
      service: 'original-service',
      context: { secret: 'keep' },
      error: { message: 'original-message' },
    });
  });

  it('lets beforeSendRum modify resource URLs', () => {
    const beforeSend = new BeforeSend((event) => {
      if (event.type === 'resource') {
        event.resource.url = 'https://redacted.example';
      }
      return true;
    });

    expect(
      beforeSend.apply(createServerRumResource({ resource: { url: 'https://secret.example' } }), 'main')
    ).toMatchObject({
      resource: { url: 'https://redacted.example' },
    });
  });

  it('lets beforeSendRum modify renderer-specific fields', () => {
    const view = createServerRumView({ view: { referrer: 'secret referrer' } });
    const error = createServerRumError({
      error: { handling_stack: 'secret handling stack', fingerprint: 'secret fingerprint' },
    });
    const resource = createServerRumResource({
      resource: {
        graphql: { variables: '{"secret":true}' },
        request: { headers: { authorization: 'secret' } },
      },
    });
    const beforeSend = new BeforeSend((evt) => {
      const event = evt as RendererRumEvent;
      event.view.referrer = 'redacted referrer';
      if (event.type === 'error') {
        event.error.handling_stack = 'redacted handling stack';
        event.error.fingerprint = 'redacted fingerprint';
      } else if (event.type === 'resource') {
        if (event.resource.graphql) {
          event.resource.graphql.variables = '{"redacted":true}';
        }
        if (event.resource.request?.headers) {
          event.resource.request.headers.authorization = '[REDACTED]';
        }
      }
      return true;
    });

    const viewResult = beforeSend.apply(view, 'renderer');
    const errorResult = beforeSend.apply(error, 'renderer');
    const resourceResult = beforeSend.apply(resource, 'renderer');

    expect(viewResult?.view.referrer).toBe('redacted referrer');
    expect(errorResult?.error).toMatchObject({
      handling_stack: 'redacted handling stack',
      fingerprint: 'redacted fingerprint',
    });
    expect(resourceResult?.resource).toMatchObject({
      graphql: { variables: '{"redacted":true}' },
      request: { headers: { authorization: '[REDACTED]' } },
    });
  });

  it('lets beforeSendRum modify action targets and long task scripts', () => {
    const action = createServerRumAction({ action: { target: { name: 'secret target' } } });
    const longTask = {
      type: 'long_task',
      date: 1,
      application: { id: 'app-id' },
      session: { id: 'session-id', type: 'user' },
      view: { id: 'view-id' },
      long_task: { duration: 1, scripts: [{ source_url: 'secret.js', invoker: 'secret invoker' }] },
    } as RumLongTaskEvent;
    const beforeSend = new BeforeSend((event) => {
      if (event.type === 'action' && event.action.target) {
        event.action.target.name = 'redacted target';
      }
      if (event.type === 'long_task' && event.long_task.scripts) {
        event.long_task.scripts[0].source_url = 'redacted.js';
        event.long_task.scripts[0].invoker = 'redacted invoker';
      }
      return true;
    });

    expect(beforeSend.apply(action, 'renderer')?.action.target?.name).toBe('redacted target');
    expect(beforeSend.apply(longTask, 'renderer')?.long_task.scripts?.[0]).toMatchObject({
      source_url: 'redacted.js',
      invoker: 'redacted invoker',
    });
  });

  it('lets beforeSendRum modify context on main-process events', () => {
    const view = createServerRumView();
    const resource = createServerRumResource();
    const vital = {
      type: 'vital',
      date: 1,
      application: { id: 'app-id' },
      session: { id: 'session-id', type: 'user' },
      view: { id: 'view-id', url: 'electron://fake', is_fake: true },
      vital: { id: 'vital-id', name: 'startup', type: 'duration', duration: 1 },
    } as RumVitalDurationEvent;
    const beforeSend = new BeforeSend((event) => {
      event.context = { scrubbed: true };
      return true;
    });

    expect(beforeSend.apply(view, 'main')?.context).toEqual({ scrubbed: true });
    expect(beforeSend.apply(resource, 'main')?.context).toEqual({ scrubbed: true });
    expect(beforeSend.apply(vital, 'main')?.context).toEqual({ scrubbed: true });
  });

  it('sanitizes context changes', () => {
    const beforeSend = new BeforeSend((event) => {
      const context: Record<string, unknown> = { secret: 'token' };
      context.circular = context;
      event.context = context;
      return true;
    });

    expect(beforeSend.apply(createServerRumError(), 'main')?.context).toEqual({
      secret: 'token',
      circular: '[Reference seen at $]',
    });
  });

  it('removes an empty context after beforeSendRum', () => {
    const originalEvent = createServerRumError();
    const beforeSend = new BeforeSend((modifiableEvent) => {
      expect(originalEvent.context).toBeUndefined();
      expect(modifiableEvent.context).toEqual({});
      return true;
    });

    expect(beforeSend.apply(originalEvent, 'main')?.context).toBeUndefined();
  });

  it('removes context cleared by beforeSendRum', () => {
    const beforeSend = new BeforeSend((event) => {
      delete event.context;
      return true;
    });

    expect(beforeSend.apply(createServerRumError({ context: { secret: 'remove' } }), 'main')?.context).toBeUndefined();
  });

  it('drops an event only when beforeSendRum returns false', () => {
    expect(new BeforeSend(() => false).apply(createServerRumError(), 'main')).toBeUndefined();
    expect(new BeforeSend(() => undefined as unknown as boolean).apply(createServerRumError(), 'main')).toBeDefined();
  });

  it('does not drop view events', () => {
    const event = createServerRumView();

    expect(new BeforeSend(() => false).apply(event, 'main')).toBe(event);
    expect(display.warn).toHaveBeenCalledWith("Can't dismiss view events using beforeSendRum!");
  });

  it('lets beforeSendRum modify execution_context.name on any event type, not just execution_context events', () => {
    const executionContextEvent = createServerRumView({
      type: 'execution_context',
      execution_context: { name: 'secret name' },
    } as never) as unknown as RumEvent;
    const view = createServerRumView({ execution_context: { name: 'secret name' } });
    const beforeSend = new BeforeSend((modifiableEvent) => {
      if (modifiableEvent.execution_context) {
        modifiableEvent.execution_context.name = 'redacted name';
      }
      return true;
    });

    expect(beforeSend.apply(executionContextEvent, 'main')).toMatchObject({
      execution_context: { name: 'redacted name' },
    });
    expect(beforeSend.apply(view, 'main')).toMatchObject({
      execution_context: { name: 'redacted name' },
    });
  });

  it('does not drop execution_context events', () => {
    const event = createServerRumView({ type: 'execution_context' } as never) as unknown as RumEvent;

    expect(new BeforeSend(() => false).apply(event, 'main')).toBe(event);
    expect(display.warn).toHaveBeenCalledWith("Can't dismiss execution_context events using beforeSendRum!");
  });

  it('does not drop crash events', () => {
    const event = createServerRumError({ error: { is_crash: true } });

    expect(new BeforeSend(() => false).apply(event, 'main')).toBe(event);
    expect(display.warn).toHaveBeenCalledWith("Can't dismiss crash events using beforeSendRum!");
  });

  it('fails open when beforeSendRum throws and keeps supported changes made before the error', () => {
    const event = createServerRumError();
    const beforeSend = new BeforeSend((modifiableEvent) => {
      if (modifiableEvent.type === 'error') {
        modifiableEvent.error.message = 'redacted before throw';
      }
      throw new Error('customer callback failed');
    });

    expect(beforeSend.apply(event, 'main')).toMatchObject({ error: { message: 'redacted before throw' } });
    expect(display.error).toHaveBeenCalledWith('beforeSendRum threw an error:', expect.any(Error));
  });
});

describe('beforeSendLog', () => {
  const log = { date: 1, status: 'error', message: 'original log' };

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('passes the existing log through when the callback is absent', () => {
    expect(new BeforeSend().applyLog(log, 'main')).toBe(log);
  });

  it.each<[string, (value: string) => Partial<LogsEvent>]>([
    ['message', (message) => ({ message })],
    ['error.message', (message) => ({ error: { message } })],
    ['error.stack', (stack) => ({ error: { stack } })],
    ['error.causes[].message', (message) => ({ error: { causes: [{ message }] } })],
    ['error.causes[].stack', (stack) => ({ error: { causes: [{ stack }] } })],
    ['http.url', (url) => ({ http: { url } })],
    ['view.name', (name) => ({ view: { name } })],
    ['view.url', (url) => ({ view: { url } })],
    ['view.referrer', (referrer) => ({ view: { referrer } })],
    ['execution_context.name', (name) => ({ execution_context: { name } })],
  ])('applies a supported edit to %s', (_path, fields) => {
    const event = { ...log, ...fields('original') };
    const beforeSend = new BeforeSend(undefined, (editable) => {
      Object.assign(editable, fields('redacted'));
      return true;
    });

    expect(beforeSend.applyLog(event, 'main')).toEqual({ ...log, ...fields('redacted') });
  });

  it.each(
    Object.entries({
      account: { id: 'account-id' },
      application_id: 'application-id',
      date: log.date,
      ddtags: 'service:original',
      execution_context: { id: 'execution-context-id', type: 'main-process' },
      message: log.message,
      service: 'original',
      session: { id: 'session-id' },
      session_id: 'session-id',
      status: log.status,
      user_action: { id: 'action-id' },
      usr: { id: 'user-id' },
      view: { id: 'view-id' },
      ['__proto__']: 'original',
      _dd: { format_version: 2 },
      '_dd.format_version': 2,
      'account.id': 'account-id',
      application: { id: 'application-id' },
      'application.id': 'application-id',
      dd: { trace_id: 'trace-id' },
      'dd.env': 'test',
      'dd.service': 'original',
      'dd.span_id': 'span-id',
      'dd.trace_id': 'trace-id',
      'dd.version': '1.0.0',
      ddsource: 'electron',
      error: { source_type: 'nodejs' },
      'error.source_type': 'nodejs',
      'execution_context.id': 'execution-context-id',
      'execution_context.type': 'main-process',
      http: { url: 'https://example.com', authorization: 'secret' },
      logger: { name: 'original' },
      'logger.name': 'original',
      origin: 'electron',
      'session.id': 'session-id',
      source: 'electron',
      span_id: 'span-id',
      trace_id: 'trace-id',
      'user_action.id': 'action-id',
      'usr.anonymous_id': 'anonymous-id',
      'usr.id': 'user-id',
      version: '1.0.0',
      'view.id': 'view-id',
    })
  )('ignores a numeric replacement or deletion of reserved field %s', (field, original) => {
    const replaceField = new BeforeSend(undefined, (editable) => {
      Object.defineProperty(editable, field, { value: 42, enumerable: true });
      return true;
    });
    const deleteField = new BeforeSend(undefined, (editable) => {
      delete editable[field];
      return true;
    });

    expect(replaceField.applyLog({ ...log, [field]: original }, 'main')?.[field]).toEqual(original);
    expect(deleteField.applyLog({ ...log, [field]: original }, 'main')?.[field]).toEqual(original);
  });

  it('scrubs custom attributes and supported nested fields while preserving their metadata', () => {
    const event: LogsEvent = {
      ...log,
      view: { id: 'view-id', url: 'https://example.com?token=secret' },
      error: { source_type: 'nodejs', causes: [{ message: 'secret', stack: 'secret stack' }] },
      workspace: { region: 'us', token: 'secret' },
    };
    const beforeSend = new BeforeSend(undefined, (editable) => {
      editable.view!.url = 'https://example.com';
      editable.view!.id = 'replacement';
      const error = editable.error as { source_type: string; causes: { message: string }[] };
      error.causes[0].message = '';
      error.source_type = 'browser';
      editable.workspace = { region: 'us' };
      editable.scrubbed = true;
      return true;
    });

    expect(beforeSend.applyLog(event, 'main')).toEqual({
      ...log,
      view: { id: 'view-id', url: 'https://example.com' },
      error: { source_type: 'nodejs', causes: [{ message: '', stack: 'secret stack' }] },
      workspace: { region: 'us' },
      scrubbed: true,
    });
  });

  it('deletes nested and literal dotted HTTP attributes while preserving SDK fields', () => {
    const sdkFields = { url: 'https://example.com', method: 'GET', status_code: 200 };
    const event: LogsEvent = {
      ...log,
      http: {
        ...sdkFields,
        authorization: 'nested-secret',
        headers: { authorization: 'header-secret', accept: 'application/json' },
      },
      'http.authorization': 'dotted-secret',
    };
    const beforeSend = new BeforeSend(undefined, (editable) => {
      const http = editable.http as Record<string, unknown> & { headers: Record<string, string> };
      delete http.authorization;
      delete http.headers.authorization;
      http.headers.accept = 'text/plain';
      delete editable['http.authorization'];
      delete http.url;
      delete http.method;
      delete http.status_code;
      return true;
    });

    expect(beforeSend.applyLog(event, 'main')).toEqual({
      ...log,
      http: { ...sdkFields, headers: { accept: 'application/json' } },
    });
  });

  it.each([
    ['account', { id: 'account-id', name: 'account-name' }],
    [
      'error',
      {
        causes: [{ message: 'cause message', source: 'source' }],
        fingerprint: 'error-fingerprint',
        handling: 'handled',
        kind: 'TypeError',
        message: 'error message',
        source_type: 'nodejs',
        stack: 'error stack',
        wasm_modules: [{ url: 'https://example.com/app.wasm', build_id: 'module-build-id' }],
      },
    ],
    ['execution_context', { id: 'execution-id', type: 'main-process', name: 'Main Process' }],
    ['logger', { name: 'worker' }],
    ['session', { id: 'session-id' }],
    ['user_action', { id: ['action-id'] }],
    ['usr', { id: 'user-id', anonymous_id: 'anonymous-id', name: 'user-name', email: 'user@example.com' }],
    ['view', { id: 'view-id', name: 'view-name', url: 'https://example.com', referrer: 'https://example.org' }],
  ] as const)('deletes a custom property inside %s and preserves its SDK fields', (field, sdkFields) => {
    const event: LogsEvent = { ...log, [field]: { ...sdkFields, custom: { secret: 'token', label: 'keep' } } };
    const beforeSend = new BeforeSend(undefined, (editable) => {
      const section = editable[field] as Record<string, unknown> & { custom: Record<string, string> };
      delete section.custom.secret;
      for (const key of Object.keys(sdkFields)) {
        delete section[key];
      }
      return true;
    });

    expect(beforeSend.applyLog(event, 'renderer')).toEqual({
      ...log,
      [field]: { ...sdkFields, custom: { label: 'keep' } },
    });
  });

  it('applies custom array item deletions while preserving membership and order', () => {
    const event: LogsEvent = {
      ...log,
      usr: {
        credentials: [
          { label: 'replaced', token: 'first-token' },
          { label: 'filtered', token: 'second-token' },
          { label: 'retained', token: 'third-token' },
        ],
      },
    };
    const beforeSend = new BeforeSend(undefined, (editable) => {
      const usr = editable.usr!;
      const credentials = usr.credentials as { label: string; token?: string }[];
      credentials[0] = { label: 'replaced' };
      const retained = credentials.filter(({ label }) => label !== 'filtered').reverse();
      delete retained[0].token;
      usr.credentials = retained;
      return true;
    });

    expect(beforeSend.applyLog(event, 'renderer')).toEqual({
      ...log,
      usr: {
        credentials: [
          { label: 'replaced', token: 'first-token' },
          { label: 'filtered', token: 'second-token' },
          { label: 'retained' },
        ],
      },
    });
  });

  it.each(['reorders', 'filters'] as const)('keeps text on its original cause when the callback %s causes', (edit) => {
    const first = { message: 'first message', stack: 'first stack', source: 'first source' };
    const second = { message: 'second message', stack: 'second stack', source: 'second source' };
    const event: LogsEvent = { ...log, error: { causes: [{ ...first }, { ...second }] } };
    const beforeSend = new BeforeSend(undefined, (editable) => {
      const error = editable.error as { causes: (typeof first)[] };
      error.causes[1].message = 'redacted message';
      error.causes[1].stack = 'redacted stack';
      error.causes[1].source = 'attempted source edit';
      error.causes = edit === 'reorders' ? error.causes.reverse() : error.causes.slice(1);
      return true;
    });

    expect(beforeSend.applyLog(event, 'main')).toEqual({
      ...log,
      error: { causes: [first, { ...second, message: 'redacted message', stack: 'redacted stack' }] },
    });
  });

  it.each([
    ['causes', { message: 'cause message', source: 'source' }],
    ['wasm_modules', { url: 'https://example.com/app.wasm', build_id: 'module-build-id' }],
  ] as const)('preserves custom properties in SDK-owned error.%s items', (field, sdkFields) => {
    const item = { ...sdkFields, token: 'secret' };
    const event: LogsEvent = { ...log, error: { [field]: [{ ...item }] } };
    const beforeSend = new BeforeSend(undefined, (editable) => {
      const error = editable.error as Record<string, { token?: string }[]>;
      delete error[field][0].token;
      return true;
    });

    expect(beforeSend.applyLog(event, 'renderer')).toEqual({ ...log, error: { [field]: [item] } });
  });

  it('keeps a renderer log with a non-string message when the callback leaves it as is', () => {
    const event = { ...log, message: { details: 'legacy renderer payload' } } as unknown as LogsEvent;
    const beforeSend = new BeforeSend(undefined, (editable) => {
      if (typeof editable.message === 'string') editable.message = '[redacted]';
      return true;
    });

    expect(beforeSend.applyLog(event, 'renderer')).toBe(event);
    expect(event.message).toEqual({ details: 'legacy renderer payload' });
  });

  it('drops the log only on an explicit false', () => {
    expect(new BeforeSend(undefined, () => false).applyLog(log, 'main')).toBeUndefined();
    expect(new BeforeSend(undefined, () => undefined as unknown as boolean).applyLog(log, 'main')).toBe(log);
  });

  it('reports a thrown callback error and keeps edits made before the throw', () => {
    const error = new Error('callback failed');
    const beforeSend = new BeforeSend(undefined, (editable) => {
      editable.message = '[redacted]';
      throw error;
    });

    expect(beforeSend.applyLog({ ...log }, 'renderer')).toMatchObject({ message: '[redacted]' });
    expect(display.error).toHaveBeenCalledWith('beforeSendLog threw an error:', error);
  });

  it('keeps applying log edits after an unreadable attribute', () => {
    const error = new Error('attribute unavailable');
    const beforeSend = new BeforeSend(undefined, (editable) => {
      editable.message = '[redacted]';
      editable.broken = {
        get value() {
          throw error;
        },
      };
      editable.token = '[redacted]';
      return true;
    });

    expect(beforeSend.applyLog({ ...log, broken: 'original', token: 'secret' }, 'main')).toEqual({
      ...log,
      message: '[redacted]',
      broken: 'original',
      token: '[redacted]',
    });
    expect(display.error).toHaveBeenCalledWith('Failed to apply beforeSendLog edits:', error);
  });
});
