export type LogSource = 'browser' | 'electron';

/**
 * A main-process or Browser Logs event, handwritten rather than generated.
 *
 * Unlike RUM and telemetry events, logs have no schema in `rum-events-format` — the Browser SDK
 * declares its own `LogsEvent` in `packages/browser-logs/src/logsEvent.types.ts`. Only the fields
 * the main process reads or replaces are named here; everything else the renderer sends is carried
 * through untouched, so a field browser-core adds does not need a change on this side.
 *
 * @example
 * ```ts
 * const event: LogsEvent = {
 *   date: Date.now(),
 *   message: 'Checkout failed',
 *   status: 'error',
 *   service: 'desktop-app',
 *   usr: { id: 'user-123' },
 * };
 * ```
 */
export interface LogsEvent extends LogEventFields, Record<string, unknown> {}

/** Named fields shared by the logs pipeline. */
export interface LogEventFields {
  /** Start of the log in ms from epoch. Resolves the session the event is attributed to. */
  date: number;
  message: string;
  status: string;
  service?: string;
  /** Comma-separated `key:value` list identifying the originating SDK and service. */
  ddtags?: string;
  /** RUM application the log belongs to. Replaced by the main process. */
  application_id?: string;
  /** Flat session id, alongside `session.id`. Both are replaced by the main process. */
  session_id?: string | null;
  session?: { id?: string | null; [key: string]: unknown };
  /** Main-process execution context at the log's timestamp, only for a tracked RUM session. */
  execution_context?: { id?: string; type?: 'main-process'; name?: string };
  /** The renderer's own view. Kept: it is the view its RUM events carry. */
  view?: { id?: string; url?: string; referrer?: string; name?: string; [key: string]: unknown };
  /** The action the renderer's own SDK attributed the log to. Kept. */
  user_action?: { id?: string | string[]; [key: string]: unknown };
  usr?: Record<string, unknown> | null;
  account?: Record<string, unknown> | null;
}
