import { ONE_SECOND } from '@datadog/js-core/time';
import { isIndexableObject, ONE_KIBI_BYTE, ONE_MEBI_BYTE } from '@datadog/js-core/util';
import { DefaultPrivacyLevel } from '@datadog/browser-core';
import { display } from './tools/display';
import type { RumEvent } from './domain/rum/types';
import type { LogEventFields } from './domain/logs';
import type { TrackingConsent } from './domain/tracking-consent';
import { isFiniteNumber, isOneOf, isValidString } from './tools/validation';

// Best-effort check copied from the Browser SDK, so new Datadog sites work without an SDK release:
// https://github.com/DataDog/browser-sdk/blob/main/packages/js-core/src/entries/configuration.ts
const DATADOG_SITE_REGEX = /(datadog|ddog|datad0g|dd0g)/;

export const VALID_TRACKING_CONSENTS: readonly TrackingConsent[] = ['granted', 'pending', 'not-granted'];

export const BatchSizes = {
  SMALL: 16 * ONE_KIBI_BYTE,
  MEDIUM: 512 * ONE_KIBI_BYTE,
  LARGE: 4 * ONE_MEBI_BYTE,
} as const;

export const BatchUploadFrequencies = {
  RARE: 30 * ONE_SECOND,
  NORMAL: 10 * ONE_SECOND,
  FREQUENT: 5 * ONE_SECOND,
} as const;

export type BatchSize = keyof typeof BatchSizes;
export type UploadFrequency = keyof typeof BatchUploadFrequencies;

/** Additional main-process RUM event types that can carry evaluated feature flags. */
export type FeatureFlagsForEvents = 'resource' | 'vital';

const VALID_FEATURE_FLAG_EVENTS: readonly FeatureFlagsForEvents[] = ['resource', 'vital'];

export interface TraceSamplingRule {
  /** Percentage of matching traces to keep, between 0 and 100. */
  sampleRate: number;
  /** Case-insensitive glob matched against the root span operation name. */
  name?: string;
  /** Case-insensitive glob matched against the root span resource name. */
  resource?: string;
  /** Case-insensitive glob patterns matched against root span tags. */
  tags?: Record<string, string>;
}

const DEFAULT_BATCH_SIZE: BatchSize = 'MEDIUM';
const DEFAULT_UPLOAD_FREQUENCY: UploadFrequency = 'NORMAL';

export type ElectronEventSource = 'main' | 'renderer' | 'utility';

export interface BeforeSendContext {
  source: ElectronEventSource;
}

/**
 * Synchronous function called before a fully assembled RUM event is sent to Datadog.
 * Keep this callback fast. Only supported field changes are applied; mutations to unsupported fields are ignored.
 * Editable string fields must remain strings. To clear one, assign an empty string; deleting it or assigning null or
 * undefined is ignored.
 * Only an explicit false discards the event; any other return value keeps it. View, execution context and crash
 * events cannot be discarded.
 *
 * @example
 * ```ts
 * beforeSendRum: (event) => {
 *   if (event.type === 'error') {
 *     event.error.message = '[REDACTED]';
 *   }
 *   return true;
 * }
 * ```
 */
export type RumBeforeSend = (event: RumEvent, context: BeforeSendContext) => boolean;

/**
 * Synchronous callback for a fully assembled main-process or renderer log.
 * Return `false` to discard the log. The SDK applies supported edits and ignores changes to reserved fields.
 * Use `delete` to remove custom attributes. Check the type of `message` and `status` before using them as strings.
 * If the callback throws, the SDK reports the error and keeps the log.
 *
 * @example
 * ```ts
 * beforeSendLog: (log) => {
 *   delete log.access_token;
 *   return log.message !== 'discard-me';
 * }
 * ```
 */
export type LogBeforeSend = (
  event: Omit<LogEventFields, 'message' | 'status'> & Record<string, unknown>,
  context: BeforeSendContext
) => boolean;

export interface InitConfiguration {
  site: string;
  proxy?: string;
  service: string;
  clientToken: string;
  applicationId: string;
  env?: string;
  version?: string;
  sessionSampleRate?: number;
  /**
   * Initial tracking consent of the end user, defaults to `'granted'`:
   * - `'granted'`: data is collected and sent.
   * - `'pending'`: data is collected and kept on disk, then sent if consent is granted, or deleted
   *   if it is refused or still pending at the next launch.
   * - `'not-granted'`: no new data is kept or sent; data stored earlier with consent is still sent.
   *
   * Update it with `setTrackingConsent()` once `init()` has resolved. The SDK does not restore the
   * consent at the next launch, so pass it at each launch. An invalid value aborts `init()`.
   * @example trackingConsent: 'pending'
   */
  trackingConsent?: TrackingConsent;
  /**
   * Include evaluated feature flags on these additional main-process RUM event types.
   * Views and errors always include flags. Defaults to `[]`; renderer events use the Browser RUM SDK configuration.
   * Unsupported entries are reported and ignored. Non-array values other than `null` or `undefined` are reported
   * and fall back to `[]` without aborting `init()`.
   * @example trackFeatureFlagsForEvents: ['resource', 'vital']
   */
  trackFeatureFlagsForEvents?: FeatureFlagsForEvents[];
  /**
   * Percentage of main-process and renderer logs to send (0–100), defaults to `100`.
   * Applied independently to each log.
   * In bridge mode this is the authoritative log sampling option; the Browser Logs SDK does not
   * apply its `sessionSampleRate` before forwarding events to the host SDK.
   * @example logsSampleRate: 25
   */
  logsSampleRate?: number;
  /**
   * Percentage of main-process traces to keep when no {@link InitConfiguration.traceSamplingRules}
   * rule matches. Applied independently to each root trace within a sampled RUM session.
   * @example 20
   */
  traceSampleRate?: number;
  /**
   * Ordered sampling rules for main-process traces. The first matching rule
   * determines the percentage of traces to keep. Traces that do not match a rule use
   * {@link InitConfiguration.traceSampleRate}.
   * @example [{ tags: { 'http.url': '*health' }, sampleRate: 0 }]
   */
  traceSamplingRules?: TraceSamplingRule[];
  sessionReplaySampleRate?: number;
  profilingSampleRate?: number;
  /**
   * Percentage of SDK instances that report telemetry (0–100), defaults to `20`. Drawn once at
   * `init()` and kept for the lifetime of the process, so an instance either reports telemetry for
   * its whole life or never does.
   * @example telemetrySampleRate: 100
   */
  telemetrySampleRate?: number;
  /**
   * Percentage of telemetry-enabled SDK instances that also report the resolved SDK configuration
   * (0–100), defaults to `20`. Applied as a child of {@link InitConfiguration.telemetrySampleRate}:
   * the effective rate is the product of the two, so the default pair reports from 4% of instances.
   * Drawn once at `init()`.
   * @example telemetryConfigurationSampleRate: 100
   */
  telemetryConfigurationSampleRate?: number;
  /**
   * Percentage of telemetry-enabled SDK instances that also report which public APIs the app calls
   * (0–100), defaults to `20`. Applied as a child of {@link InitConfiguration.telemetrySampleRate}:
   * the effective rate is the product of the two, so the default pair reports from 4% of instances.
   * Drawn once at `init()`.
   * @example telemetryUsageSampleRate: 100
   */
  telemetryUsageSampleRate?: number;
  batchSize?: BatchSize;
  uploadFrequency?: UploadFrequency;
  defaultPrivacyLevel?: DefaultPrivacyLevel;
  /**
   * Synchronously modify supported fields on fully assembled RUM events.
   *
   * Supported string fields accept only string replacements. Assigning `null`, `undefined`, or another type is
   * ignored, preserving the original value. Supported object and array fields can be cleared with `null` or
   * `undefined`; they are normalized to an empty object or array, respectively.
   *
   * Mutations to unsupported fields are ignored. Only an explicit `false` discards an event; view, execution context
   * and crash events cannot be discarded.
   *
   * @example
   * ```ts
   * beforeSendRum: (event, { source }) => source !== 'main' || event.context?.internal !== true
   * ```
   */
  beforeSendRum?: RumBeforeSend;
  /**
   * Synchronously edit supported fields or return `false` to discard a fully assembled main or renderer log.
   *
   * @example
   * ```ts
   * beforeSendLog: (log, { source }) => source !== 'main' || log.internal !== true
   * ```
   */
  beforeSendLog?: LogBeforeSend;
  /**
   * Hostnames allowed to send bridge events to the main process. Supports exact hostnames,
   * subdomain suffixes, single-wildcard globs, `'file://'` for local files, and `'*'` for all.
   * @example ['app.example.com', '*.staging.example.com', 'file://', '*']
   */
  allowedRendererHosts: string[];
}

export interface Configuration {
  site: string;
  service: string;
  clientToken: string;
  applicationId: string;
  env?: string;
  version?: string;
  proxy?: string;
  sessionSampleRate: number;
  trackingConsent: TrackingConsent;
  trackFeatureFlagsForEvents: FeatureFlagsForEvents[];
  logsSampleRate: number;
  traceSampleRate: number;
  traceSamplingRules: TraceSamplingRule[];
  sessionReplaySampleRate: number;
  profilingSampleRate: number;
  telemetrySampleRate: number;
  telemetryConfigurationSampleRate: number;
  telemetryUsageSampleRate: number;
  batchSize: BatchSize;
  uploadFrequency: UploadFrequency;
  defaultPrivacyLevel: DefaultPrivacyLevel;
  allowedRendererHosts: string[];
  beforeSendRum?: RumBeforeSend;
  beforeSendLog?: LogBeforeSend;
}

/**
 * Batch byte threshold the resolved `batchSize` stands for.
 *
 * Caps how large a single batch file may grow before it is rotated early; the batch window itself is
 * driven by {@link resolveUploadFrequency}. Configuration telemetry deliberately does not report this
 * — the schema's `batch_size` is a window duration in milliseconds, not a byte count; see
 * `buildConfigurationTelemetry`.
 */
export function resolveBatchSize(configuration: Configuration): number {
  return BatchSizes[configuration.batchSize];
}

/**
 * Upload period in milliseconds the resolved `uploadFrequency` stands for.
 *
 * Doubles as the batch window: each upload cycle seals the open batch and drains every pending one,
 * so events accumulate for exactly this long. Shared by the transport and configuration telemetry so
 * both report the same value.
 */
export function resolveUploadFrequency(configuration: Configuration): number {
  return BatchUploadFrequencies[configuration.uploadFrequency];
}

function validateRequiredString(value: unknown, fieldName: string): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    display.error(`Configuration error: '${fieldName}' must be a non-empty string`);
    return undefined;
  }
  return value;
}

function validateSite(value: unknown): string | undefined {
  if (typeof value !== 'string' || !DATADOG_SITE_REGEX.test(value)) {
    display.error(
      "Configuration error: 'site' must be a valid Datadog site, see https://docs.datadoghq.com/getting_started/site/"
    );
    return undefined;
  }
  return value;
}

// Unlike validateEnumOption, which falls back to the default, an invalid or null consent aborts
// init(): the default grants consent.
function validateTrackingConsent(value: unknown): TrackingConsent | undefined {
  if (value === undefined) {
    return 'granted';
  }
  if (!isOneOf(value, VALID_TRACKING_CONSENTS)) {
    display.error(`Configuration error: 'trackingConsent' must be one of: ${VALID_TRACKING_CONSENTS.join(', ')}`);
    return undefined;
  }
  return value;
}

function validateOptionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  if (typeof value !== 'string') {
    return undefined;
  }

  return value.length > 0 ? value : undefined;
}

/**
 * Validate a 0–100 percentage. Returns `defaultValue` when unset, or `undefined` on an invalid
 * value to signal that initialization should abort.
 */
function validateSampleRate(value: unknown, fieldName: string, defaultValue: number): number | undefined {
  if (value === undefined || value === null) {
    return defaultValue;
  }
  if (!isFiniteNumber(value) || value < 0 || value > 100) {
    display.error(`Configuration error: '${fieldName}' must be a number between 0 and 100`);
    return undefined;
  }
  return value;
}

function validateTraceSamplingRules(value: unknown): TraceSamplingRule[] | undefined {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || !value.every(isValidTraceSamplingRule)) {
    display.error(
      "Configuration error: 'traceSamplingRules' must be an array of rules with a sampleRate between 0 and 100"
    );
    return undefined;
  }
  return value;
}

function isValidTraceSamplingRule(value: unknown): value is TraceSamplingRule {
  if (!isIndexableObject(value)) {
    return false;
  }
  const allowedKeys = new Set(['sampleRate', 'name', 'resource', 'tags']);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) {
    return false;
  }
  if (!isFiniteNumber(value.sampleRate) || value.sampleRate < 0 || value.sampleRate > 100) {
    return false;
  }
  if (!['name', 'resource'].every((key) => value[key] === undefined || isValidString(value[key]))) {
    return false;
  }
  if (value.tags === undefined) {
    return true;
  }
  return (
    isIndexableObject(value.tags) &&
    Object.entries(value.tags).every(([key, pattern]) => isValidString(key) && isValidString(pattern))
  );
}

function validateTrackFeatureFlagsForEvents(value: unknown): FeatureFlagsForEvents[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    display.error("Configuration error: 'trackFeatureFlagsForEvents' must be an array of 'resource' or 'vital'");
    return [];
  }
  return value.filter((eventType): eventType is FeatureFlagsForEvents => {
    if (isOneOf(eventType, VALID_FEATURE_FLAG_EVENTS)) return true;
    display.error(
      "Configuration error: unsupported 'trackFeatureFlagsForEvents' entry ignored; use 'resource' or 'vital'"
    );
    return false;
  });
}

/**
 * Validate an option whose value must be one of a fixed set of strings, resolving it to
 * `defaultValue` when unset.
 *
 * An invalid value is reported and falls back to the default rather than aborting `init()`.
 */
function validateEnumOption<T extends string>(
  value: unknown,
  fieldName: string,
  allowedValues: readonly T[],
  defaultValue: T
): T {
  if (value === undefined || value === null) {
    return defaultValue;
  }
  if (!isOneOf(value, allowedValues)) {
    display.error(`Configuration error: '${fieldName}' must be one of: ${allowedValues.join(', ')}`);
    return defaultValue;
  }
  return value;
}

const VALID_BATCH_SIZES = Object.keys(BatchSizes) as BatchSize[];
const VALID_UPLOAD_FREQUENCIES = Object.keys(BatchUploadFrequencies) as UploadFrequency[];

const VALID_PRIVACY_LEVELS: readonly DefaultPrivacyLevel[] = [
  DefaultPrivacyLevel.MASK,
  DefaultPrivacyLevel.ALLOW,
  DefaultPrivacyLevel.MASK_USER_INPUT,
];

function validateAllowedRendererHosts(value: unknown): string[] | undefined {
  if (
    value === undefined ||
    value === null ||
    !Array.isArray(value) ||
    !value.every((item) => typeof item === 'string')
  ) {
    display.error(
      "Configuration error: 'allowedRendererHosts' must be an array of hostnames (e.g. ['example.com', 'myapp']), ['file://'] for file:// renderers, or ['*'] to allow all renderers including file://"
    );
    return undefined;
  }
  return value.flatMap((host) => {
    if (host === '*') return ['*', ''];
    if (host === 'file://') return [''];
    if (host === '') {
      display.error(
        `Configuration error: 'allowedRendererHosts' entry '${host}' is invalid and will be ignored (empty string)`
      );
      return [];
    }
    // Reject entries that contain URL-syntax characters that would cause the URL constructor
    // to silently extract a different host (e.g. 'foo@evil.com' → 'evil.com', 'host:8443' → 'host').
    // Also reject trailing dots: 'com.' has a dot, bypassing the single-label guard, and Node.js
    // does not normalize trailing dots in URL.hostname, so 'attacker.com.' would match '.com.'.
    if (/[@/:?#\s]/.test(host) || host.endsWith('.')) {
      display.error(
        `Configuration error: 'allowedRendererHosts' entry '${host}' is not a valid hostname and will be ignored`
      );
      return [];
    }
    // Only ASCII hostnames are supported. For internationalized domain names, provide the
    // ASCII-compatible encoding (punycode) directly (e.g. 'bücher.example' → 'xn--bcher-kva.example').
    if (/[-￿]/.test(host)) {
      display.error(
        `Configuration error: 'allowedRendererHosts' entry '${host}' is not a valid hostname and will be ignored (non-ASCII hostnames are not supported; use the ASCII-compatible encoding)`
      );
      return [];
    }
    const wildcardCount = (host.match(/\*/g) ?? []).length;
    if (wildcardCount > 1) {
      display.error(
        `Configuration error: 'allowedRendererHosts' entry '${host}' is invalid and will be ignored (multiple wildcards)`
      );
      return [];
    }
    if (wildcardCount === 1) {
      const suffix = host.slice(host.indexOf('*') + 1);
      // Best-effort check: the wildcard must be immediately followed by '.' and the suffix must
      // contain at least two domain labels (e.g. '.example.com') to reject obvious broad patterns
      // like '*.com'. Country-code second-level domains such as '*.co.uk' pass this check by
      // design — full public-suffix-list validation would require an additional dependency.
      if (!suffix.startsWith('.') || suffix.split('.').length < 3) {
        display.error(
          `Configuration error: 'allowedRendererHosts' entry '${host}' is invalid and will be ignored (wildcard must match subdomains of a full domain, e.g. '*.example.com')`
        );
        return [];
      }
    }
    return [host];
  });
}

function validateBeforeSend<T extends RumBeforeSend | LogBeforeSend>(
  value: T | null | undefined,
  key: keyof InitConfiguration
): T | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'function') {
    display.error(`Configuration error: '${key}' must be a function`);
    return undefined;
  }
  return value;
}

export function buildConfiguration(initConfig: InitConfiguration): Configuration | undefined {
  const service = validateRequiredString(initConfig.service, 'service');
  const clientToken = validateRequiredString(initConfig.clientToken, 'clientToken');
  const applicationId = validateRequiredString(initConfig.applicationId, 'applicationId');
  const site = validateSite(initConfig.site);

  if (service === undefined || clientToken === undefined || applicationId === undefined || site === undefined) {
    return undefined;
  }

  const proxy = validateOptionalString(initConfig.proxy);
  const sessionSampleRate = validateSampleRate(initConfig.sessionSampleRate, 'sessionSampleRate', 100);
  const logsSampleRate = validateSampleRate(initConfig.logsSampleRate, 'logsSampleRate', 100);
  const traceSampleRate = validateSampleRate(initConfig.traceSampleRate, 'traceSampleRate', 100);
  const traceSamplingRules = validateTraceSamplingRules(initConfig.traceSamplingRules);
  const sessionReplaySampleRate = validateSampleRate(initConfig.sessionReplaySampleRate, 'sessionReplaySampleRate', 0);
  const profilingSampleRate = validateSampleRate(initConfig.profilingSampleRate, 'profilingSampleRate', 0);
  const telemetrySampleRate = validateSampleRate(initConfig.telemetrySampleRate, 'telemetrySampleRate', 20);
  const telemetryConfigurationSampleRate = validateSampleRate(
    initConfig.telemetryConfigurationSampleRate,
    'telemetryConfigurationSampleRate',
    20
  );
  const telemetryUsageSampleRate = validateSampleRate(
    initConfig.telemetryUsageSampleRate,
    'telemetryUsageSampleRate',
    20
  );

  if (
    sessionSampleRate === undefined ||
    logsSampleRate === undefined ||
    traceSampleRate === undefined ||
    traceSamplingRules === undefined ||
    sessionReplaySampleRate === undefined ||
    profilingSampleRate === undefined ||
    telemetrySampleRate === undefined ||
    telemetryConfigurationSampleRate === undefined ||
    telemetryUsageSampleRate === undefined
  ) {
    return undefined;
  }

  const allowedRendererHosts = validateAllowedRendererHosts(initConfig.allowedRendererHosts);
  if (allowedRendererHosts === undefined) {
    return undefined;
  }

  const trackingConsent = validateTrackingConsent(initConfig.trackingConsent);
  if (trackingConsent === undefined) {
    return undefined;
  }

  return {
    site,
    service,
    clientToken,
    applicationId,
    env: validateOptionalString(initConfig.env),
    version: validateOptionalString(initConfig.version),
    proxy,
    sessionSampleRate,
    trackingConsent,
    trackFeatureFlagsForEvents: validateTrackFeatureFlagsForEvents(initConfig.trackFeatureFlagsForEvents),
    logsSampleRate,
    traceSampleRate,
    traceSamplingRules,
    sessionReplaySampleRate,
    profilingSampleRate,
    telemetrySampleRate,
    telemetryConfigurationSampleRate,
    telemetryUsageSampleRate,
    batchSize: validateEnumOption(initConfig.batchSize, 'batchSize', VALID_BATCH_SIZES, DEFAULT_BATCH_SIZE),
    uploadFrequency: validateEnumOption(
      initConfig.uploadFrequency,
      'uploadFrequency',
      VALID_UPLOAD_FREQUENCIES,
      DEFAULT_UPLOAD_FREQUENCY
    ),
    defaultPrivacyLevel: validateEnumOption(
      initConfig.defaultPrivacyLevel,
      'defaultPrivacyLevel',
      VALID_PRIVACY_LEVELS,
      DefaultPrivacyLevel.MASK
    ),
    allowedRendererHosts,
    beforeSendRum: validateBeforeSend(initConfig.beforeSendRum, 'beforeSendRum'),
    beforeSendLog: validateBeforeSend(initConfig.beforeSendLog, 'beforeSendLog'),
  };
}
