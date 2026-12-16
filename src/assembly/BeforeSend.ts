import { isDeepStrictEqual } from 'node:util';
import { isEmptyObject, objectEntries, sanitize } from '@datadog/browser-core';
import { deepClone, getType } from '@datadog/js-core/util';
import type { BeforeSendContext, ElectronEventSource, LogBeforeSend, RumBeforeSend } from '../config';
import type { LogEventFields, LogsEvent } from '../domain/logs';
import type { RumEvent } from '../domain/rum';
import { display } from '../tools/display';

type ModifiableFieldType = 'string' | 'object' | 'array';
type ModifiableFieldPaths = Record<string, ModifiableFieldType>;
type ClonedArrayItems = WeakMap<unknown[], readonly unknown[]>;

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

// TODO(RUM-18372): Review shared log field definitions with Browser Logs.
// Browser Logs: https://github.com/DataDog/browser-sdk/blob/main/packages/browser-logs/src/logsEvent.types.ts
const SDK_LOG_OBJECT_FIELDS = new Map<string, readonly string[]>([
  ['account', ['id', 'name']],
  ['error', ['causes', 'fingerprint', 'handling', 'kind', 'message', 'source_type', 'stack', 'wasm_modules']],
  ['execution_context', ['id', 'name', 'type']],
  ['http', ['method', 'status_code', 'url']],
  ['logger', ['name']],
  ['session', ['id']],
  ['user_action', ['id']],
  ['usr', ['anonymous_id', 'email', 'id', 'name']],
  ['view', ['id', 'name', 'referrer', 'url']],
]);

// Keep SDK-owned edits on the allowlist above and reserve known dotted aliases explicitly,
// so that other namespaced customer attributes can still be scrubbed.
const RESERVED_LOG_FIELDS = new Set([
  ...Object.keys(LOG_EVENT_FIELDS),
  ...SDK_LOG_OBJECT_FIELDS.keys(),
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
  'error.source_type',
  'execution_context.id',
  'execution_context.type',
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
    const clonedArrayItems: ClonedArrayItems = new WeakMap();
    for (const key of SDK_LOG_OBJECT_FIELDS.keys()) {
      rememberClonedArrayItems(event[key], clone[key], clonedArrayItems);
    }
    if (callBeforeSend('beforeSendLog', this.beforeSendLog, clone, source) === false) {
      return undefined;
    }

    applyFieldModifications(
      event,
      clone,
      MODIFIABLE_LOG_FIELD_PATHS,
      sanitizeLogValue,
      reportLogEditError,
      clonedArrayItems
    );
    applyLogAttributes(event, clone, clonedArrayItems);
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

function applyLogAttributes(
  event: LogsEvent,
  clone: Record<string, unknown>,
  clonedArrayItems: ClonedArrayItems
): void {
  for (const key of Object.keys(event)) {
    if (isCustomLogAttribute(key) && !Object.prototype.hasOwnProperty.call(clone, key)) {
      delete event[key];
    }
  }
  for (const key of Object.keys(clone)) {
    const sdkFields = SDK_LOG_OBJECT_FIELDS.get(key);
    if (!sdkFields && !isCustomLogAttribute(key)) continue;
    try {
      const value = clone[key];
      if (sdkFields) {
        removeDeletedLogProperties(event[key], value, clonedArrayItems, sdkFields);
        continue;
      }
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

function rememberClonedArrayItems(original: unknown, clone: unknown, clonedArrayItems: ClonedArrayItems): void {
  if (Array.isArray(original) && Array.isArray(clone)) {
    // Keep the copied items tied to their original positions when the callback reorders the array.
    clonedArrayItems.set(original, clone.slice());
    original.forEach((item, index) => rememberClonedArrayItems(item, clone[index], clonedArrayItems));
  } else if (isValidObject(original) && isValidObject(clone)) {
    for (const key of Object.keys(original)) {
      rememberClonedArrayItems(original[key], clone[key], clonedArrayItems);
    }
  }
}

function matchEditedArrayItems(
  copiedItems: readonly unknown[],
  edited: readonly unknown[],
  allowReplacements = false
): unknown[] {
  const retainedItems = new Set(edited);
  const originalItems = allowReplacements ? new Set(copiedItems) : undefined;
  // A replacement can supply typed edits at its index when retained items have stayed in place.
  const canApplyReplacements =
    originalItems &&
    edited.length === copiedItems.length &&
    edited.every((item, index) => !originalItems.has(item) || item === copiedItems[index]);

  return copiedItems.map((item, index) => {
    if (retainedItems.has(item)) return item;
    return canApplyReplacements ? edited[index] : undefined;
  });
}

function removeDeletedLogProperties(
  original: unknown,
  edited: unknown,
  clonedArrayItems: ClonedArrayItems,
  sdkFields?: readonly string[]
): void {
  if (Array.isArray(original) && Array.isArray(edited)) {
    const copiedItems = clonedArrayItems.get(original);
    if (copiedItems) {
      const editedItems = matchEditedArrayItems(copiedItems, edited);
      original.forEach((item, index) => removeDeletedLogProperties(item, editedItems[index], clonedArrayItems));
    }
    return;
  }
  if (!isValidObject(original) || !isValidObject(edited)) {
    return;
  }
  for (const key of Object.keys(original)) {
    if (sdkFields?.includes(key)) continue;
    const property = Object.getOwnPropertyDescriptor(edited, key);
    if (property) {
      removeDeletedLogProperties(original[key], property.value, clonedArrayItems);
    } else {
      delete original[key];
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
  onError?: (error: unknown) => void,
  clonedArrayItems?: ClonedArrayItems
): void {
  for (const [fieldPath, fieldType] of objectEntries(paths)) {
    try {
      setValueAtPath(object, clone, fieldPath.split(/\.|(?=\[])/), fieldType, sanitizeValue, clonedArrayItems);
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
  sanitizeValue: (value: unknown) => unknown,
  clonedArrayItems?: ClonedArrayItems
): void {
  const [field, ...restPathSegments] = pathSegments;

  if (field === '[]') {
    if (Array.isArray(object) && Array.isArray(clone)) {
      const copiedItems = clonedArrayItems?.get(object);
      const editedItems = copiedItems ? matchEditedArrayItems(copiedItems, clone, true) : clone;
      object.forEach((item, index) =>
        setValueAtPath(item, editedItems[index], restPathSegments, fieldType, sanitizeValue, clonedArrayItems)
      );
    }
    return;
  }

  if (!isValidObject(object) || !isValidObject(clone)) {
    return;
  }
  if (restPathSegments.length > 0) {
    setValueAtPath(object[field], clone[field], restPathSegments, fieldType, sanitizeValue, clonedArrayItems);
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
