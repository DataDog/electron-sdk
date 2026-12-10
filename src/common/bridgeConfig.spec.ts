import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getBridgeOptions, setBridgeOptions } from './bridgeConfig';

describe('bridgeConfig', () => {
  beforeEach(() => {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('@datadog/electron-sdk:bridgeConfig')];
  });

  it('returns no options until init publishes them', () => {
    expect(getBridgeOptions()).toBeNull();
  });

  it('returns the value written by setBridgeOptions', () => {
    setBridgeOptions({ defaultPrivacyLevel: 'allow', allowedRendererHosts: ['app.example.com'], capabilities: [] });
    expect(getBridgeOptions()).toEqual({
      defaultPrivacyLevel: 'allow',
      allowedRendererHosts: ['app.example.com'],
      capabilities: [],
    });
  });

  it('returns a copy so mutating the result does not corrupt the holder', () => {
    setBridgeOptions({
      defaultPrivacyLevel: 'allow',
      allowedRendererHosts: ['app.example.com'],
      capabilities: ['profiles'],
    });
    const config = getBridgeOptions()!;
    config.allowedRendererHosts.push('evil.example.com');
    config.capabilities.push('evil');
    config.defaultPrivacyLevel = 'mask';
    expect(getBridgeOptions()).toEqual({
      defaultPrivacyLevel: 'allow',
      allowedRendererHosts: ['app.example.com'],
      capabilities: ['profiles'],
    });
  });

  it('shares state across separate module evaluations via the process global', async () => {
    setBridgeOptions({ defaultPrivacyLevel: 'allow', allowedRendererHosts: ['a.com'], capabilities: [] });
    // A fresh module evaluation must observe the value through the process-global holder,
    // not its own module-level state.
    vi.resetModules();
    const fresh = await import('./bridgeConfig');
    expect(fresh.getBridgeOptions()?.allowedRendererHosts).toEqual(['a.com']);
  });
});
