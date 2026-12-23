import * as http from 'node:http';
import zlib from 'node:zlib';
import type { ElectronApplication } from '@playwright/test';
import { AppPathCheck, type PayloadText } from './appPathCheck';
import type {
  LogsEvent,
  RumActionEvent,
  RumErrorEvent,
  RumExecutionContextEvent,
  RumResourceEvent,
  RumViewEvent,
  RumVitalEvent,
  TelemetryEvent,
  TelemetryType,
} from '@datadog/electron-sdk';

/**
 * Body shape keyed by the `type` the read methods filter on, so a read returns that type rather than
 * `unknown` and call sites need no cast to reach its fields.
 *
 * `vital` and `telemetry` each cover several shapes behind a single `type`, so they resolve to a
 * union. Beware that the generated event types carry `[k: string]: unknown` index signatures, so
 * member-specific fields (`vital.step_type`, `telemetry.configuration`) degrade to `unknown` on the
 * union and stop being checked — a call site wanting those must assert to the member it expects. That
 * assertion is checked against the union, so asserting the body of a `vital` read to a telemetry event
 * is a compile error, where asserting from `unknown` allowed it and failed at runtime.
 */
export interface EventBodyByType {
  view: RumViewEvent;
  error: RumErrorEvent;
  resource: RumResourceEvent;
  vital: RumVitalEvent;
  telemetry: TelemetryEvent;
  execution_context: RumExecutionContextEvent;
  action: RumActionEvent;
}

export type EventType = keyof EventBodyByType;

export interface ReceivedEvent<Body = unknown> {
  timestamp: number;
  body: Body;
  headers: Record<string, string>;
  ddforward: string;
}

interface ReadOptions<T extends EventType> {
  timeout?: number;
  predicate?: (event: ReceivedEvent<EventBodyByType[T]>) => boolean;
}

interface SettledReadOptions<T extends EventType> extends ReadOptions<T> {
  /** How long the result must stay unchanged before it is considered final. */
  settle?: number;
}

export interface ReplaySegment {
  timestamp: number;
  /** Parsed JSON from the multipart `event` field — segment metadata + size fields. */
  metadata: Record<string, unknown>;
  headers: Record<string, string>;
  /** The compressed `segment` blob, undefined if the part was absent. */
  compressed?: Buffer;
  /**
   * The rrweb records decoded from the compressed `segment` blob, when it was a
   * standalone-inflatable ZLIB stream (the common single-segment case). Undefined
   * if the `segment` part was absent or could not be inflated on its own.
   */
  records?: unknown[];
}

export interface Trace {
  env: string;
  spans: Span[];
}

export interface Span {
  trace_id: string;
  span_id: string;
  parent_id: string;
  name: string;
  service: string;
  meta: Record<string, string>;
  [key: string]: unknown;
}

export interface ProfilingRequest {
  timestamp: number;
  contentType: string;
  headers: Record<string, string>;
  /** Parsed, inflated `wall-time.json` part. */
  trace?: ProfilingTrace;
}

export interface ProfilingTrace {
  resources: string[];
  [key: string]: unknown;
}

const byType = (type: string) => (event: ReceivedEvent) => (event.body as { type?: string }).type === type;

/**
 * Splits a Buffer on a byte delimiter, returning the chunks between delimiters.
 * Operates on raw bytes (not utf8) so binary multipart parts survive intact.
 */
function splitBuffer(buf: Buffer, delimiter: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  let idx = buf.indexOf(delimiter, start);
  while (idx !== -1) {
    if (idx > start) parts.push(buf.subarray(start, idx));
    start = idx + delimiter.length;
    idx = buf.indexOf(delimiter, start);
  }
  if (start < buf.length) parts.push(buf.subarray(start));
  return parts;
}

/**
 * Predicate for the `telemetry` event type, which carries several telemetry types on the RUM track.
 * Pass it to `getEventsByType`/`waitForEventCount` to select one, rather than assuming the type under
 * test is the only telemetry received.
 *
 * `'log'` selects message events, which the schema splits further by `status` into `debug` and
 * `error`. The SDK only ever emits `error` (see `RawTelemetryError`), so this needs no second filter
 * today — it would if debug telemetry is ever added. Telemetry relayed from a renderer is another
 * matter: the browser SDK does emit `debug` (its internal metrics), so whenever one is running — a
 * bridge window, or `test.use({ rumBrowserSdk })` on the main window — reach for
 * {@link byMainProcessTelemetryType} rather than this to assert what the Electron SDK reported.
 */
export const byTelemetryType =
  (type: TelemetryType) =>
  (event: ReceivedEvent<TelemetryEvent>): boolean =>
    event.body.telemetry?.type === type;

/**
 * Selects RUM events tagged with the main-process execution context: the main process's own
 * `execution_context` events, and every other RUM event it emits.
 */
export const isMainProcessEvent = (event: ReceivedEvent<{ execution_context?: { type: string } }>): boolean =>
  event.body.execution_context?.type === 'main-process';

/** Selects the message resources reported for an IPC `channel`. */
export const byMessageResource =
  (channel: string) =>
  ({ body }: ReceivedEvent<RumResourceEvent>): boolean =>
    body.resource.type === 'message' && body.resource.url === channel;

/** Selects views emitted by a bridge window, i.e. every view the main process did not emit. */
export const isBridgeView = (event: ReceivedEvent<RumViewEvent>): boolean => !isMainProcessEvent(event);

/**
 * Selects telemetry the main process emitted, i.e. the Electron SDK's own.
 *
 * Telemetry the SDK relays from a renderer keeps the browser SDK's `source`, so a count that means
 * "what the Electron SDK reported" has to filter on this rather than assume all telemetry is its own.
 */
export const isMainProcessTelemetry = (event: ReceivedEvent<TelemetryEvent>): boolean =>
  event.body.source === 'electron';

/** Selects telemetry a renderer's browser SDK assembled, which the SDK relays over the bridge. */
export const isRendererTelemetry = (event: ReceivedEvent<TelemetryEvent>): boolean => !isMainProcessTelemetry(event);

/**
 * Selects telemetry of a given type that the main process emitted, i.e. the Electron SDK's own.
 * The pairing {@link byTelemetryType} calls for, so an assertion about what the Electron SDK reported
 * cannot be satisfied by an event relayed from a renderer.
 */
export const byMainProcessTelemetryType =
  (type: TelemetryType) =>
  (event: ReceivedEvent<TelemetryEvent>): boolean =>
    isMainProcessTelemetry(event) && byTelemetryType(type)(event);

/** Selects telemetry of a given type that the SDK relayed from a renderer. */
export const byRendererTelemetryType =
  (type: TelemetryType) =>
  (event: ReceivedEvent<TelemetryEvent>): boolean =>
    isRendererTelemetry(event) && byTelemetryType(type)(event);

/** A segment as the replay player reads it: its records, and the metadata serialized with them. */
export interface DecodedReplaySegment {
  records: unknown[];
  index_in_view: number;
  has_full_snapshot: boolean;
}

const ZLIB_HEADER_SIZE = 2;
// The final empty deflate block (2 bytes), then the Adler-32 checksum (4 bytes).
const ZLIB_TRAILER_SIZE = 6;

/**
 * Decodes one session's segments, in the order received, as the backend stitches them (see `StreamingDeflate`). Each
 * trailer holds the Adler-32 of the session so far, so decoding throws when segments are duplicated, out of order or
 * missing before the last one received; segments missing after it go undetected.
 */
export function decodeSessionReplay(segments: ReplaySegment[]): DecodedReplaySegment[] {
  if (segments.length === 0) {
    return [];
  }
  const blobs = segments.map(({ compressed }) => {
    if (!compressed) throw new Error('Replay segment received without its segment blob');
    return compressed;
  });
  const last = blobs[blobs.length - 1];
  const stitched = Buffer.concat([
    blobs[0].subarray(0, ZLIB_HEADER_SIZE),
    ...blobs.map((blob) => blob.subarray(ZLIB_HEADER_SIZE, blob.length - ZLIB_TRAILER_SIZE)),
    last.subarray(last.length - ZLIB_TRAILER_SIZE),
  ]);
  // Every segment ends with a newline: the stitched stream holds one segment per line.
  return zlib
    .inflateSync(stitched)
    .toString('utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as DecodedReplaySegment);
}

/** The records of one session's segments as JSON, to look for the text a page rendered. */
export function replayRecordsJson(segments: ReplaySegment[]): string {
  return JSON.stringify(decodeSessionReplay(segments).map(({ records }) => records));
}

/**
 * Fake Datadog intake used to assert what the SDK sends.
 *
 * The SDK is configured (via `proxy`) to POST events to this server instead of the real Datadog endpoint.
 * The `ddforward` query param in the request URL routes events to either the `rumEvents` store or the `traces` store.
 * Tests read back captured data through `getEventsByType`, `getSettledEventsByType`, `waitForEventCount`,
 * `waitForSpan`, and `assertNoNewEvents`.
 */
export class Intake {
  private server: http.Server | null = null;
  private rumEvents: ReceivedEvent[] = [];
  private logs: ReceivedEvent<LogsEvent>[] = [];
  private logsResponseStatus = 202;
  private logRequestSizes: number[] = [];
  private replaySegments: ReplaySegment[] = [];
  private traces: Trace[] = [];
  private profilingRequests: ProfilingRequest[] = [];
  private payloadTexts: PayloadText[] = [];
  private appPathCheck = new AppPathCheck();
  private port = 0;
  private quotaDecision: 'quota_ok' | 'quota_ko' = 'quota_ok';
  private quotaCheckCount = 0;

  private storeRumEvents(parsedBody: unknown, headers: Record<string, string>, ddforward: string) {
    const items = Array.isArray(parsedBody) ? (parsedBody as unknown[]) : [parsedBody];
    for (const item of items) {
      this.rumEvents.push({
        timestamp: Date.now(),
        body: item,
        headers,
        ddforward,
      });
    }
  }

  private storeReplaySegment(rawBody: Buffer, headers: Record<string, string>, source: string) {
    const contentType = headers['content-type'] ?? '';
    const boundaryMatch = /boundary=([^\s;]+)/.exec(contentType);
    if (!boundaryMatch) return;

    // Parse the multipart body on the raw Buffer (not a utf8 string): the `segment`
    // part is deflate-compressed binary and would be corrupted by a utf8 round-trip.
    const delimiter = Buffer.from(`--${boundaryMatch[1]}`);
    let metadata: Record<string, unknown> | undefined;
    let compressed: Buffer | undefined;

    for (const part of splitBuffer(rawBody, delimiter)) {
      // Each part is `\r\n<headers>\r\n\r\n<body>\r\n`. The preamble and the closing
      // `--` marker have no header/body separator, so they're skipped here.
      const headerEnd = part.indexOf('\r\n\r\n');
      if (headerEnd === -1) continue;

      const partHeaders = part.subarray(0, headerEnd).toString('utf8');
      const body = stripTrailingCrlf(part.subarray(headerEnd + 4));

      if (partHeaders.includes('name="event"')) {
        this.payloadTexts.push({ source, text: body.toString('utf8') });
        try {
          metadata = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
        } catch {
          // malformed event part — ignore
        }
      } else if (partHeaders.includes('name="segment"')) {
        compressed = body;
      }
    }

    if (!metadata) return;

    const segment: ReplaySegment = { timestamp: Date.now(), metadata, headers, compressed };

    if (compressed) {
      const inflated = inflateSegment(compressed);
      if (inflated !== undefined) {
        this.payloadTexts.push({ source, text: inflated });
        try {
          const parsed = JSON.parse(inflated) as { records?: unknown[] };
          segment.records = parsed.records ?? [];
        } catch {
          // segment blob is not JSON: leave records undefined
        }
      }
    }

    this.replaySegments.push(segment);
  }

  private storeProfilePayloads(rawBody: Buffer, contentType: string, source: string): Pick<ProfilingRequest, 'trace'> {
    const decoded: Pick<ProfilingRequest, 'trace'> = {};
    const boundary = /boundary=([^\s;]+)/.exec(contentType)?.[1];
    if (!boundary) return decoded;

    for (const part of splitBuffer(rawBody, Buffer.from(`--${boundary}`))) {
      const headerEnd = part.indexOf('\r\n\r\n');
      if (headerEnd === -1) continue;

      const partHeaders = part.subarray(0, headerEnd).toString('utf8');
      const body = stripTrailingCrlf(part.subarray(headerEnd + 4));
      if (partHeaders.includes('name="event"')) {
        this.payloadTexts.push({ source, text: body.toString('utf8') });
      } else if (partHeaders.includes('name="wall-time.json"')) {
        try {
          const text = zlib.inflateSync(body).toString('utf8');
          this.payloadTexts.push({ source, text });
          decoded.trace = parseJson(text) as ProfilingTrace | undefined;
        } catch {
          // not a deflated profile: nothing to scan
        }
      }
    }
    return decoded;
  }

  /**
   * Logs live in their own store rather than in `rumEvents`: they arrive on a different track and
   * carry no `type` discriminator, so the `EventBodyByType` reads cannot select them.
   */
  private storeLogs(parsedBody: unknown, headers: Record<string, string>, ddforward: string) {
    const items = Array.isArray(parsedBody) ? (parsedBody as LogsEvent[]) : [parsedBody as LogsEvent];
    this.logRequestSizes.push(items.length);
    for (const item of items) {
      this.logs.push({ timestamp: Date.now(), body: item, headers, ddforward });
    }
  }

  private storeTraces(parsedBody: unknown) {
    const items = Array.isArray(parsedBody) ? (parsedBody as Trace[]) : [parsedBody as Trace];
    for (const item of items) {
      this.traces.push(item);
    }
  }

  setLogsResponseStatus(status: number): void {
    this.logsResponseStatus = status;
  }

  setQuotaResponse(decision: 'quota_ok' | 'quota_ko'): void {
    this.quotaDecision = decision;
  }

  async start(port = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const ddforward = url.searchParams.get('ddforward') ?? '';
        const ddforwardSubdomain = url.searchParams.get('ddforwardSubdomain') ?? '';

        if (req.method === 'GET' && ddforwardSubdomain === 'quota') {
          this.quotaCheckCount++;
          const admitted = this.quotaDecision === 'quota_ok';
          // Mirror the real quota API: `reason` is an admission reason, not the decision itself
          // (a denial reports why, e.g. `quota_exceeded`).
          const reason = admitted ? 'quota_ok' : 'quota_exceeded';
          req.resume();
          res.writeHead(admitted ? 200 : 429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: { attributes: { admitted, reason } } }));
          return;
        }

        if (req.method !== 'POST') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not found' }));
          return;
        }

        const chunks: Buffer[] = [];

        req.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });

        if (ddforward.startsWith('/api/v2/profile')) {
          req.on('end', () => {
            const headers: Record<string, string> = {};
            for (const [key, value] of Object.entries(req.headers)) {
              if (typeof value === 'string') headers[key.toLowerCase()] = value;
            }
            const decoded = this.storeProfilePayloads(
              Buffer.concat(chunks),
              req.headers['content-type'] ?? '',
              ddforward
            );
            this.profilingRequests.push({
              timestamp: Date.now(),
              contentType: req.headers['content-type'] ?? '',
              headers,
              ...decoded,
            });
            res.writeHead(200);
            res.end();
          });
          return;
        }

        req.on('end', () => {
          const rawBody = Buffer.concat(chunks);
          const headers: Record<string, string> = {};

          for (const [key, value] of Object.entries(req.headers)) {
            if (typeof value === 'string') {
              headers[key.toLowerCase()] = value;
            } else if (Array.isArray(value)) {
              headers[key.toLowerCase()] = value.join(', ');
            }
          }

          const isMultipart = (headers['content-type'] ?? '').includes('multipart/form-data');

          if (ddforward.startsWith('/api/v2/replay') || isMultipart) {
            this.storeReplaySegment(rawBody, headers, ddforward);
            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'accepted' }));
            return;
          }

          this.payloadTexts.push({ source: ddforward, text: rawBody.toString() });
          try {
            const parsedBody: unknown = JSON.parse(rawBody.toString());
            if (ddforward.startsWith('/api/v2/logs') && this.logsResponseStatus !== 202) {
              res.writeHead(this.logsResponseStatus);
              res.end();
              return;
            }
            if (ddforward.startsWith('/api/v2/spans')) {
              this.storeTraces(parsedBody);
            } else if (ddforward.startsWith('/api/v2/logs')) {
              this.storeLogs(parsedBody, headers, ddforward);
            } else {
              // Default: treat as RUM events (covers /api/v2/rum and any other path)
              this.storeRumEvents(parsedBody, headers, ddforward);
            }

            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'accepted' }));
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid JSON' }));
          }
        });
      });

      this.server.listen(port, () => {
        const address = this.server!.address();
        if (address && typeof address === 'object') {
          this.port = address.port;
          resolve(this.port);
        } else {
          reject(new Error('Failed to get server port'));
        }
      });

      this.server.on('error', (error) => {
        reject(error);
      });
    });
  }

  async stop(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.server) {
        this.server.close((error) => {
          if (error) {
            reject(error);
          } else {
            this.server = null;
            resolve();
          }
        });
      } else {
        resolve();
      }
    });
  }

  /**
   * Events of `type` received so far that also match `predicate`.
   *
   * The store holds every event with an `unknown` body because the intake cannot know a shape before
   * filtering. Selecting on `type` is what establishes it, so this is the single place the
   * {@link EventBodyByType} mapping is asserted — call sites inherit it already typed.
   */
  private matching<T extends EventType>(type: T, options?: ReadOptions<T>): ReceivedEvent<EventBodyByType[T]>[] {
    const ofType = this.rumEvents.filter(byType(type)) as ReceivedEvent<EventBodyByType[T]>[];
    return options?.predicate ? ofType.filter(options.predicate) : ofType;
  }

  /** Events of `type` received so far that match `predicate`, without waiting, for use inside `expect.poll`. */
  getReceivedEvents<T extends EventType>(type: T, options?: ReadOptions<T>): ReceivedEvent<EventBodyByType[T]>[] {
    return this.matching(type, options);
  }

  async getEventsByType<T extends EventType>(
    type: T,
    options?: ReadOptions<T>
  ): Promise<ReceivedEvent<EventBodyByType[T]>[]> {
    // return as soon as we have one event
    return this.waitForEventCount(type, 1, options);
  }

  /**
   * Waits for at least one matching event, then keeps polling until no new match has arrived for
   * `settle` ms, and returns everything received.
   *
   * Use this for "exactly N" assertions: `getEventsByType` returns as soon as one event matches,
   * so it cannot observe a duplicate that arrives in a later batch, and the assertion can never fail.
   */
  async getSettledEventsByType<T extends EventType>(
    type: T,
    options?: SettledReadOptions<T>
  ): Promise<ReceivedEvent<EventBodyByType[T]>[]> {
    const settle = options?.settle ?? 1000;
    const pollInterval = 100;

    let events = await this.waitForEventCount(type, 1, options);

    let quietFor = 0;
    while (quietFor < settle) {
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
      const current = this.matching(type, options);
      if (current.length > events.length) {
        events = current;
        quietFor = 0;
      } else {
        quietFor += pollInterval;
      }
    }

    return events;
  }

  async waitForEventCount<T extends EventType>(
    type: T,
    count: number,
    options?: ReadOptions<T>
  ): Promise<ReceivedEvent<EventBodyByType[T]>[]> {
    const timeout = options?.timeout ?? 10000;
    const startTime = Date.now();
    const pollInterval = 100;

    while (Date.now() - startTime < timeout) {
      const matchingEvents = this.matching(type, options);
      if (matchingEvents.length >= count) {
        return matchingEvents;
      }
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }

    const received = this.matching(type, options);
    throw new Error(
      `Timed out waiting for ${count} "${type}" event(s) after ${timeout}ms. Received ${received.length}.`
    );
  }

  async waitForSpan(predicate: (span: Span) => boolean, options?: { timeout?: number }): Promise<Span> {
    const timeout = options?.timeout ?? 10000;
    const startTime = Date.now();
    const pollInterval = 100;

    while (Date.now() - startTime < timeout) {
      for (const trace of this.traces) {
        const match = trace.spans.find(predicate);
        if (match) {
          return match;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }

    throw new Error(
      `Timed out waiting for a matching span after ${timeout}ms. Received spans: [${
        JSON.stringify(
          this.traces.flatMap((e) => e.spans),
          null,
          2
        ) || 'none'
      }]`
    );
  }

  async assertNoNewEvents<T extends EventType>(type: T, options?: ReadOptions<T>): Promise<void> {
    const duration = options?.timeout ?? 500;
    const startTime = Date.now();
    const pollInterval = 100;

    while (Date.now() - startTime < duration) {
      const matchingEvents = this.matching(type, options);
      if (matchingEvents.length > 0) {
        throw new Error(`Expected no "${type}" events but received ${matchingEvents.length} within ${duration}ms.`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }
  }

  /** Returns all received spans (across every trace) matching the predicate. */
  getSpans(predicate: (span: Span) => boolean = () => true): Span[] {
    return this.traces.flatMap((trace) => trace.spans).filter(predicate);
  }

  /** Number of profiling quota checks received. */
  getQuotaCheckCount(): number {
    return this.quotaCheckCount;
  }

  getProfilingRequests(): ProfilingRequest[] {
    return [...this.profilingRequests];
  }

  async waitForProfilingRequest(options?: { timeout?: number }): Promise<ProfilingRequest[]> {
    const timeout = options?.timeout ?? 10000;
    const startTime = Date.now();
    while (Date.now() - startTime < timeout) {
      if (this.profilingRequests.length > 0) return [...this.profilingRequests];
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for profiling request after ${timeout}ms`);
  }

  async assertNoProfilingRequest(duration = 1000): Promise<void> {
    const startTime = Date.now();
    while (Date.now() - startTime < duration) {
      if (this.profilingRequests.length > 0) {
        throw new Error(`Expected no profiling requests but received ${this.profilingRequests.length}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async waitForReplaySegment(options?: {
    timeout?: number;
    predicate?: (segment: ReplaySegment) => boolean;
  }): Promise<ReplaySegment> {
    const timeout = options?.timeout ?? 10000;
    const predicate = options?.predicate ?? (() => true);
    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      const match = this.replaySegments.find(predicate);
      if (match) return match;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    throw new Error(`Timed out waiting for a replay segment after ${timeout}ms.`);
  }

  /**
   * Waits for at least `count` logs, optionally filtered, and returns everything matching.
   * Separate from {@link waitForEventCount} because logs are their own track and carry no `type`.
   */
  async waitForLogCount(
    count: number,
    options?: { timeout?: number; predicate?: (log: ReceivedEvent<LogsEvent>) => boolean }
  ): Promise<ReceivedEvent<LogsEvent>[]> {
    const timeout = options?.timeout ?? 10000;
    const predicate = options?.predicate ?? (() => true);
    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      const matching = this.logs.filter(predicate);
      if (matching.length >= count) return matching;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    throw new Error(
      `Timed out waiting for ${count} log(s) after ${timeout}ms. Received ${this.logs.filter(predicate).length}.`
    );
  }

  getLogs(): ReceivedEvent<LogsEvent>[] {
    return [...this.logs];
  }

  getLogRequestCount(): number {
    return this.payloadTexts.filter(({ source }) => source.startsWith('/api/v2/logs')).length;
  }

  getLogRequestSizes(): number[] {
    return [...this.logRequestSizes];
  }

  getReplaySegments(): ReplaySegment[] {
    return [...this.replaySegments];
  }

  clear(): void {
    this.rumEvents = [];
    this.logs = [];
    this.logRequestSizes = [];
    this.replaySegments = [];
    this.traces = [];
    this.profilingRequests = [];
    this.quotaDecision = 'quota_ok';
    this.quotaCheckCount = 0;
  }

  registerAppPath(appPath: string): void {
    this.appPathCheck.register(appPath);
  }

  assertNoAppPath(): void {
    this.appPathCheck.assert(this.payloadTexts);
  }

  getPort(): number {
    return this.port;
  }
}

/** Records the app path of a launched app, so the intake can check no payload leaks it. */
export async function registerAppPath(intake: Intake, electronApp: ElectronApplication): Promise<void> {
  intake.registerAppPath(await electronApp.evaluate(({ app }) => app.getAppPath()));
}

// The first segment is a self-contained ZLIB stream. A continuation has a prepended header and a cumulative
// Adler-32 that a lone stream rejects, but its body is raw deflate once the header and trailer are stripped.
function inflateSegment(compressed: Buffer): string | undefined {
  try {
    return zlib.inflateSync(compressed).toString('utf8');
  } catch {
    // not a standalone ZLIB stream: try as a continuation segment
  }
  try {
    return zlib.inflateRawSync(compressed.subarray(2, -4)).toString('utf8');
  } catch {
    return undefined;
  }
}

function stripTrailingCrlf(body: Buffer): Buffer {
  return body.length >= 2 && body[body.length - 2] === 0x0d && body[body.length - 1] === 0x0a
    ? body.subarray(0, body.length - 2)
    : body;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
