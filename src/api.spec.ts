import { beforeEach, describe, expect, it, vi } from 'vitest';

const { addUsage, display, rumApi, globalContextApi } = vi.hoisted(() => ({
  addUsage: vi.fn(),
  display: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  rumApi: {
    addFeatureFlagEvaluations: vi.fn<(evaluations: Record<string, unknown>) => void>(),
    addDurationVital: vi.fn(),
    startDurationVital: vi.fn(),
    stopDurationVital: vi.fn(),
  },
  globalContextApi: {
    getContext: vi.fn(() => ({})),
    setContext: vi.fn(),
    setProperty: vi.fn(),
    removeProperty: vi.fn(),
    clearContext: vi.fn(),
  },
}));

vi.mock('./domain/telemetry', () => ({
  addUsage,
  callMonitored: (callback: () => unknown) => callback(),
}));
vi.mock('./tools/display', () => ({ display }));

import {
  addFeatureFlagEvaluations,
  setFeatureFlagApi,
  addDurationVital,
  clearGlobalContext,
  getGlobalContext,
  removeGlobalContextProperty,
  setDurationVitalApi,
  setGlobalContext,
  setGlobalContextApi,
  setGlobalContextProperty,
  startDurationVital,
  stopDurationVital,
} from './api';

describe('feature flag public API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setFeatureFlagApi(undefined);
  });

  it('ignores calls before initialization and reports usage without the flag values', () => {
    expect(() => addFeatureFlagEvaluations({ search: true, theme: 'dark' })).not.toThrow();
    expect(rumApi.addFeatureFlagEvaluations).not.toHaveBeenCalled();
    expect(addUsage).toHaveBeenCalledExactlyOnceWith({ feature: 'add-feature-flag-evaluation' });
  });

  it.each([null, undefined, [], 'search', 42])('rejects invalid batches: %j', (evaluations) => {
    setFeatureFlagApi(rumApi);
    addFeatureFlagEvaluations(evaluations as unknown as Record<string, unknown>);
    expect(display.error).toHaveBeenCalledOnce();
    expect(rumApi.addFeatureFlagEvaluations).not.toHaveBeenCalled();
    expect(addUsage).toHaveBeenCalledExactlyOnceWith({ feature: 'add-feature-flag-evaluation' });
  });

  it.each(['', ' ', ' padded '])('rejects a batch with an invalid key: %j', (key) => {
    setFeatureFlagApi(rumApi);
    addFeatureFlagEvaluations({ [key]: true });
    expect(display.error).toHaveBeenCalledOnce();
    expect(rumApi.addFeatureFlagEvaluations).not.toHaveBeenCalled();
    expect(addUsage).toHaveBeenCalledExactlyOnceWith({ feature: 'add-feature-flag-evaluation' });
  });

  it('forwards valid entries together while reporting invalid keys', () => {
    setFeatureFlagApi(rumApi);
    addFeatureFlagEvaluations({ search: true, ' padded ': false, theme: 'dark' });

    expect(display.error).toHaveBeenCalledOnce();
    expect(rumApi.addFeatureFlagEvaluations).toHaveBeenCalledExactlyOnceWith({ search: true, theme: 'dark' });
    expect(addUsage).toHaveBeenCalledExactlyOnceWith({ feature: 'add-feature-flag-evaluation' });
  });

  it('ignores empty batches', () => {
    setFeatureFlagApi(rumApi);
    addFeatureFlagEvaluations({});

    expect(display.error).not.toHaveBeenCalled();
    expect(rumApi.addFeatureFlagEvaluations).not.toHaveBeenCalled();
  });

  it('sanitizes the batch into a copy that can be serialized', () => {
    setFeatureFlagApi(rumApi);
    const value: Record<string, unknown> = { variant: 'dark' };
    value.self = value;
    const evaluations = { theme: value };
    addFeatureFlagEvaluations(evaluations);
    value.variant = 'light';

    const [sanitized] = rumApi.addFeatureFlagEvaluations.mock.calls[0];
    expect(sanitized).not.toBe(evaluations);
    expect(sanitized).toMatchObject({ theme: { variant: 'dark' } });
    expect(() => JSON.stringify(sanitized)).not.toThrow();
  });

  it('preserves JSON values including falsy values in the same batch', () => {
    setFeatureFlagApi(rumApi);
    const evaluations = { disabled: false, zero: 0, empty: '', missing: null };
    addFeatureFlagEvaluations(evaluations);
    expect(rumApi.addFeatureFlagEvaluations).toHaveBeenCalledExactlyOnceWith(evaluations);
  });
});

describe('duration vital public API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDurationVitalApi(undefined);
  });

  it('validates arguments before initialization', () => {
    addDurationVital('', { startTime: 0, duration: 1 });

    expect(display.error).toHaveBeenCalledOnce();
    expect(rumApi.addDurationVital).not.toHaveBeenCalled();
  });

  describe('after initialization', () => {
    beforeEach(() => {
      setDurationVitalApi(rumApi);
    });

    it('sanitizes and forwards duration vital options', () => {
      const addContext = { nested: { source: 'add' } };
      const startContext = { nested: { source: 'start' } };
      const stopContext = { nested: { source: 'stop' } };

      addDurationVital('database.migration', {
        startTime: 500,
        duration: 1_234,
        vitalKey: 'direct',
        context: addContext,
        description: 'migration',
      });
      startDurationVital('document.open', {
        vitalKey: 'document-1',
        context: startContext,
        description: 'opening',
      });
      stopDurationVital('document.open', {
        vitalKey: 'document-1',
        context: stopContext,
        description: 'opened',
      });

      addContext.nested.source = 'changed';
      startContext.nested.source = 'changed';
      stopContext.nested.source = 'changed';

      expect(rumApi.addDurationVital).toHaveBeenCalledWith('database.migration', {
        startTime: 500,
        duration: 1_234,
        vitalKey: 'direct',
        context: { nested: { source: 'add' } },
        description: 'migration',
      });
      expect(rumApi.startDurationVital).toHaveBeenCalledWith('document.open', {
        vitalKey: 'document-1',
        context: { nested: { source: 'start' } },
        description: 'opening',
      });
      expect(rumApi.stopDurationVital).toHaveBeenCalledWith('document.open', {
        vitalKey: 'document-1',
        context: { nested: { source: 'stop' } },
        description: 'opened',
      });
    });

    it.each([
      ['blank name', '', { startTime: 0, duration: 1 }],
      ['missing options', 'vital', undefined],
      ['non-finite startTime', 'vital', { startTime: Number.NaN, duration: 1 }],
      ['non-finite duration', 'vital', { startTime: 0, duration: Number.POSITIVE_INFINITY }],
    ])('rejects invalid addDurationVital input: %s', (_label, name, options) => {
      addDurationVital(name, options as never);

      expect(rumApi.addDurationVital).not.toHaveBeenCalled();
      expect(display.error).toHaveBeenCalledOnce();
    });

    it('rejects invalid startDurationVital options', () => {
      startDurationVital('checkout', { context: 'invalid' } as never);

      expect(rumApi.startDurationVital).not.toHaveBeenCalled();
      expect(display.error).toHaveBeenCalledOnce();
    });

    it('rejects invalid stopDurationVital options', () => {
      stopDurationVital('checkout', { description: 42 } as never);

      expect(rumApi.stopDurationVital).not.toHaveBeenCalled();
      expect(display.error).toHaveBeenCalledOnce();
    });

    it('warns but forwards a name outside the documented backend character set', () => {
      addDurationVital('document open', { startTime: 0, duration: 1 });

      expect(rumApi.addDurationVital).toHaveBeenCalledOnce();
      expect(display.warn).toHaveBeenCalledOnce();
    });
  });

  describe('usage telemetry', () => {
    it('reports the feature used by each duration vital API', () => {
      addDurationVital('database.migration', { startTime: 0, duration: 1 });
      startDurationVital('document.open');
      stopDurationVital('document.open');

      expect(addUsage.mock.calls.flat()).toEqual([
        { feature: 'add-duration-vital' },
        { feature: 'start-duration-vital' },
        { feature: 'stop-duration-vital' },
      ]);
    });

    it('reports usage of a call rejected by validation', () => {
      addDurationVital('', { startTime: 0, duration: 1 });

      expect(rumApi.addDurationVital).not.toHaveBeenCalled();
      expect(addUsage).toHaveBeenCalledWith({ feature: 'add-duration-vital' });
    });
  });
});

describe('global context public API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setGlobalContextApi(globalContextApi);
  });

  describe('before initialization', () => {
    it('does not throw or report an error', () => {
      setGlobalContextApi(undefined);

      expect(() => {
        setGlobalContext({ team: 'checkout' });
        setGlobalContextProperty('build', '1.2.3');
        removeGlobalContextProperty('build');
        clearGlobalContext();
      }).not.toThrow();
      expect(getGlobalContext()).toEqual({});
      expect(display.error).not.toHaveBeenCalled();
    });
  });

  describe('setGlobalContext', () => {
    it('forwards a sanitized copy of the context', () => {
      setGlobalContext({ team: 'checkout' });

      expect(globalContextApi.setContext).toHaveBeenCalledWith({ team: 'checkout' });
    });

    it('drops invalid top-level keys while preserving the rest of the context', () => {
      setGlobalContext({ team: 'checkout', '  ': 'blank', ' padded ': 'value' });

      expect(globalContextApi.setContext).toHaveBeenCalledWith({ team: 'checkout' });
      expect(display.error).toHaveBeenCalledTimes(2);
    });

    it('is rejected when the context is not an object', () => {
      setGlobalContext('nope' as never);

      expect(globalContextApi.setContext).not.toHaveBeenCalled();
      expect(display.error).toHaveBeenCalledOnce();
    });

    it('drops values that cannot be serialized rather than forwarding them', () => {
      const circular: Record<string, unknown> = { team: 'checkout' };
      circular.self = circular;

      setGlobalContext(circular);

      const forwarded = globalContextApi.setContext.mock.calls[0][0] as Record<string, unknown>;
      expect(forwarded.team).toBe('checkout');
      expect(() => JSON.stringify(forwarded)).not.toThrow();
    });
  });

  describe('setGlobalContextProperty', () => {
    it('forwards the key and value', () => {
      setGlobalContextProperty('build', '1.2.3');

      expect(globalContextApi.setProperty).toHaveBeenCalledWith('build', '1.2.3');
    });

    it.each(['', '   ', ' build '])('is rejected for an invalid key %j', (key) => {
      setGlobalContextProperty(key, 'v');

      expect(globalContextApi.setProperty).not.toHaveBeenCalled();
      expect(display.error).toHaveBeenCalledOnce();
    });
  });

  describe('removeGlobalContextProperty', () => {
    it('forwards the key', () => {
      removeGlobalContextProperty('build');

      expect(globalContextApi.removeProperty).toHaveBeenCalledWith('build');
    });

    it.each(['  ', ' build '])('is rejected for an invalid key %j', (key) => {
      removeGlobalContextProperty(key);

      expect(globalContextApi.removeProperty).not.toHaveBeenCalled();
      expect(display.error).toHaveBeenCalledOnce();
    });
  });

  describe('clearGlobalContext', () => {
    it('delegates to the context store', () => {
      clearGlobalContext();

      expect(globalContextApi.clearContext).toHaveBeenCalledOnce();
    });
  });

  describe('getGlobalContext', () => {
    it('returns what the context store reports', () => {
      globalContextApi.getContext.mockReturnValueOnce({ team: 'checkout' });

      expect(getGlobalContext()).toEqual({ team: 'checkout' });
    });
  });

  describe('usage telemetry', () => {
    it('reports the feature used by each global context API', () => {
      setGlobalContext({ team: 'checkout' });
      getGlobalContext();
      setGlobalContextProperty('build', '1.2.3');
      removeGlobalContextProperty('build');
      clearGlobalContext();

      expect(addUsage.mock.calls.flat()).toEqual([
        { feature: 'set-global-context' },
        { feature: 'get-global-context' },
        { feature: 'set-global-context-property' },
        { feature: 'remove-global-context-property' },
        { feature: 'clear-global-context' },
      ]);
    });

    it('reports usage of a call rejected by validation', () => {
      setGlobalContextProperty('', 'value');

      expect(globalContextApi.setProperty).not.toHaveBeenCalled();
      expect(addUsage).toHaveBeenCalledWith({ feature: 'set-global-context-property' });
    });
  });
});

describe('tracking consent public API', () => {
  let api: typeof import('./api');
  const manager = { update: vi.fn() };

  beforeEach(async () => {
    vi.clearAllMocks();
    // The registered manager is module state: each test starts from a fresh module.
    vi.resetModules();
    api = await import('./api');
  });

  it('updates the registered manager', () => {
    api.setTrackingConsentApi(manager);

    api.setTrackingConsent('pending');

    expect(manager.update).toHaveBeenCalledExactlyOnceWith('pending');
  });

  it('reports usage after applying the consent', () => {
    api.setTrackingConsentApi(manager);

    api.setTrackingConsent('granted');

    expect(addUsage).toHaveBeenCalledExactlyOnceWith({ feature: 'set-tracking-consent', tracking_consent: 'granted' });
    expect(manager.update.mock.invocationCallOrder[0]).toBeLessThan(addUsage.mock.invocationCallOrder[0]);
  });

  it('handles an invalid consent as a refusal', () => {
    api.setTrackingConsentApi(manager);

    api.setTrackingConsent('denied' as never);

    expect(display.error).toHaveBeenCalledExactlyOnceWith(
      'setTrackingConsent: consent must be one of: granted, pending, not-granted. It is handled as not-granted.'
    );
    expect(manager.update).toHaveBeenCalledExactlyOnceWith('not-granted');
    expect(addUsage).toHaveBeenCalledExactlyOnceWith({
      feature: 'set-tracking-consent',
      tracking_consent: 'not-granted',
    });
  });

  it('ignores a consent set before init()', () => {
    api.setTrackingConsent('not-granted');
    api.setTrackingConsentApi(manager);

    expect(manager.update).not.toHaveBeenCalled();
  });
});
