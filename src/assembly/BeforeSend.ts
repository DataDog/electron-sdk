import { isDeepStrictEqual } from 'node:util';
import { isEmptyObject, objectEntries, sanitize } from '@datadog/browser-core';
import { deepClone, getType } from '@datadog/js-core/util';
import type { BeforeSendContext, ElectronEventSource, LogBeforeSend, RumBeforeSend } from '../config';
import type { LogEventFields, LogsEvent } from '../domain/logs';
import type { RumEvent } from '../domain/rum';
import { display } from '../tools/display';

type ModifiableFieldType = 'string' | 'object' | 'array';
type ModifiableFieldPaths = Record<string, ModifiableFieldType>;

const COMMON_MODIFIABLE_FIELD_PATHS: ModifiableFieldPaths = {
  'view.name': 'string',
  'view.url': 'string',
  'view.referrer': 'string',
  'execution_context.name': 'string',
  service: 'string',
  version: 'string',
  context: 'object',
};

// TODO(RUM-18372): Share this mapping with the Browser SDK.
// Keep aligned with the Browser SDK beforeSend mapping:
// https://github.com/DataDog/browser-sdk/blob/main/packages/browser-rum-core/src/domain/assembly.ts
const MODIFIABLE_FIELD_PATHS_BY_EVENT: Record<RumEvent['type'], ModifiableFieldPaths> = {
  view: {
    ...COMMON_MODIFIABLE_FIELD_PATHS,
    'view.performance.lcp.resource_url': 'string',
  },
  error: {
    ...COMMON_MODIFIABLE_FIELD_PATHS,
    'error.message': 'string',
    'error.stack': 'string',
    'error.handling_stack': 'string',
    'error.resource.url': 'string',
    'error.fingerprint': 'string',
    '_dd.debug_ids': 'array',
  },
  resource: {
    ...COMMON_MODIFIABLE_FIELD_PATHS,
    'resource.url': 'string',
    'resource.graphql.variables': 'string',
    'resource.request.headers': 'object',
    'resource.response.headers': 'object',
    'resource.websocket.close_reason': 'string',
    'resource.websocket.protocol': 'string',
  },
  action: {
    ...COMMON_MODIFIABLE_FIELD_PATHS,
    'action.target.name': 'string',
  },
  long_task: {
    ...COMMON_MODIFIABLE_FIELD_PATHS,
    'long_task.scripts[].source_url': 'string',
    'long_task.scripts[].invoker': 'string',
    '_dd.debug_ids': 'array',
  },
  vital: COMMON_MODIFIABLE_FIELD_PATHS,
  transition: COMMON_MODIFIABLE_FIELD_PATHS,
  view_update: COMMON_MODIFIABLE_FIELD_PATHS,
  execution_context: COMMON_MODIFIABLE_FIELD_PATHS,
};

const MODIFIABLE_LOG_FIELD_PATHS: ModifiableFieldPaths = {
  message: 'string',
  'error.message': 'string',
  'error.stack': 'string',
  'error.causes[].message': 'string',
  'error.causes[].stack': 'string',
  'http.url': 'string',
  'view.name': 'string',
  'view.url': 'string',
  'view.referrer': 'string',
  'execution_context.name': 'string',
};

const LOG_EVENT_FIELDS = {
  account: true,
  application_id: true,
  date: true,
  ddtags: true,
  execution_context: true,
  message: true,
  service: true,
  session: true,
  session_id: true,
  status: true,
  user_action: true,
  usr: true,
  view: true,
} satisfies Record<keyof LogEventFields, true>;

// Keep structured fields on the allowlist above and reserve known dotted aliases explicitly,
// so that other namespaced customer attributes can still be scrubbed.
const RESERVED_LOG_FIELDS = new Set([
  ...Object.keys(LOG_EVENT_FIELDS),
  '__proto__',
  '_dd',
  'account.id',
  'application',
  'application.id',
  'dd',
  'dd.env',
  'dd.service',
  'dd.span_id',
  'dd.trace_id',
  'dd.version',
  'ddsource',
  'error',
  'error.source_type',
  'execution_context.id',
  'execution_context.type',
  'http',
  'logger',
  'logger.name',
  'origin',
  'session.id',
  'source',
  'span_id',
  'trace_id',
  'user_action.id',
  'usr.anonymous_id',
  'usr.id',
  'version',
  'view.id',
]);

/** Applies filtering and supported field changes to fully assembled RUM events and logs. */
export class BeforeSend {
  constructor(
    private readonly beforeSendRum?: RumBeforeSend,
    private readonly beforeSendLog?: LogBeforeSend
  ) {}

  apply<T extends RumEvent>(event: T, source: ElectronEventSource): T | undefined {
    const beforeSendRum = this.beforeSendRum;
    if (!beforeSendRum) {
      return event;
    }

    const modifiableFieldPaths = MODIFIABLE_FIELD_PATHS_BY_EVENT[event.type] ?? COMMON_MODIFIABLE_FIELD_PATHS;
    const clone = deepClone(event);
    clone.context ??= {};
    const result = callBeforeSend('beforeSendRum', beforeSendRum, clone, source);
    applyFieldModifications(event, clone, modifiableFieldPaths, sanitize);

    if (event.context && isEmptyObject(event.context)) {
      delete event.context;
    }

    if (result !== false) {
      return event;
    }
    if (event.type === 'view') {
      display.warn("Can't dismiss view events using beforeSendRum!");
      return event;
    }
    // Every other RUM event references execution_context.id; discarding this event would leave
    // those references without the instance_id/duration/exit info it carries.
    if (event.type === 'execution_context') {
      display.warn("Can't dismiss execution_context events using beforeSendRum!");
      return event;
    }
    // Match mobile SDKs: native crashes may be scrubbed, but are never discarded to preserve the fatal report.
    if (event.type === 'error' && event.error.is_crash) {
      display.warn("Can't dismiss crash events using beforeSendRum!");
      return event;
    }
    return undefined;
  }

  applyLog(event: LogsEvent, source: ElectronEventSource): LogsEvent | undefined {
    if (!this.beforeSendLog) {
      return event;
    }

    const clone = deepClone(event);
    if (callBeforeSend('beforeSendLog', this.beforeSendLog, clone, source) === false) {
      return undefined;
    }

    applyFieldModifications(event, clone, MODIFIABLE_LOG_FIELD_PATHS, sanitizeLogValue, reportLogEditError);
    applyLogAttributes(event, clone);
    return event;
  }
}

function callBeforeSend<T>(
  name: 'beforeSendRum' | 'beforeSendLog',
  callback: (event: T, context: BeforeSendContext) => boolean,
  event: T,
  source: ElectronEventSource
): boolean | undefined {
  try {
    return callback(event, { source });
  } catch (error) {
    display.error(`${name} threw an error:`, error);
    return undefined;
  }
}

function applyLogAttributes(event: LogsEvent, clone: Record<string, unknown>): void {
  for (const key of Object.keys(event)) {
    if (isCustomLogAttribute(key) && !Object.prototype.hasOwnProperty.call(clone, key)) {
      delete event[key];
    }
  }
  for (const key of Object.keys(clone)) {
    if (!isCustomLogAttribute(key)) continue;
    try {
      const value = clone[key];
      if (isDeepStrictEqual(event[key], value)) continue;
      const sanitized = sanitizeLogValue(value);
      if (sanitized === undefined) {
        delete event[key];
      } else {
        event[key] = sanitized;
      }
    } catch (error) {
      reportLogEditError(error);
    }
  }
}

function isCustomLogAttribute(key: string): boolean {
  return !RESERVED_LOG_FIELDS.has(key) && !key.startsWith('_dd.');
}

function sanitizeLogValue(value: unknown): unknown {
  // The default sanitizer can print oversized values. Use the existing transport size limit
  // so a scrubbing callback cannot expose a value in that warning.
  return sanitize(value, Infinity);
}

function reportLogEditError(error: unknown): void {
  display.error('Failed to apply beforeSendLog edits:', error);
}

function applyFieldModifications(
  object: Record<string, unknown>,
  clone: Record<string, unknown>,
  paths: ModifiableFieldPaths,
  sanitizeValue: (value: unknown) => unknown,
  onError?: (error: unknown) => void
): void {
  for (const [fieldPath, fieldType] of objectEntries(paths)) {
    try {
      setValueAtPath(object, clone, fieldPath.split(/\.|(?=\[])/), fieldType, sanitizeValue);
    } catch (error) {
      if (!onError) throw error;
      onError(error);
    }
  }
}

function setValueAtPath(
  object: unknown,
  clone: unknown,
  pathSegments: string[],
  fieldType: ModifiableFieldType,
  sanitizeValue: (value: unknown) => unknown
): void {
  const [field, ...restPathSegments] = pathSegments;

  if (field === '[]') {
    if (Array.isArray(object) && Array.isArray(clone)) {
      object.forEach((item, index) => setValueAtPath(item, clone[index], restPathSegments, fieldType, sanitizeValue));
    }
    return;
  }

  if (!isValidObject(object) || !isValidObject(clone)) {
    return;
  }
  if (restPathSegments.length > 0) {
    setValueAtPath(object[field], clone[field], restPathSegments, fieldType, sanitizeValue);
    return;
  }

  setNestedValue(object, field, clone[field], fieldType, sanitizeValue);
}

function setNestedValue(
  object: Record<string, unknown>,
  field: string,
  value: unknown,
  fieldType: ModifiableFieldType,
  sanitizeValue: (value: unknown) => unknown
): void {
  if (object[field] === value) {
    return;
  }

  const newType = getType(value);
  if (newType === fieldType) {
    object[field] = sanitizeValue(value);
  } else if (fieldType === 'object' && (newType === 'undefined' || newType === 'null')) {
    object[field] = {};
  } else if (fieldType === 'array' && (newType === 'undefined' || newType === 'null')) {
    object[field] = [];
  }
}

function isValidObject(object: unknown): object is Record<string, unknown> {
  return getType(object) === 'object';
}
