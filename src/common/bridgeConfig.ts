import type { DefaultPrivacyLevel } from '@datadog/browser-core';

export interface BridgeOptions {
  defaultPrivacyLevel: DefaultPrivacyLevel;
  allowedRendererHosts: string[];
  capabilities: string[];
}

/** What the preload receives: the options init() published, and whether the IPC handlers are wrapped. */
export interface BridgeConfig extends BridgeOptions {
  ipcResourcesEnabled: boolean;
}

// The instrument entry (instrument.cjs/.mjs) and init() (main index bundle) are separate module
// instances, so a module-level variable would not be shared between the responder and the writer.
// Key the holder on a process global so both observe the same value regardless of which bundle set it.
const BRIDGE_CONFIG = Symbol.for('@datadog/electron-sdk:bridgeConfig');

interface BridgeOptionsHolder {
  value: BridgeOptions | null;
}

function getHolder(): BridgeOptionsHolder {
  const store = globalThis as unknown as Record<symbol, BridgeOptionsHolder | undefined>;
  return (store[BRIDGE_CONFIG] ??= { value: null });
}

/** Current bridge options, or `null` until init() publishes them. */
export function getBridgeOptions(): BridgeOptions | null {
  const { value } = getHolder();
  if (!value) {
    return null;
  }
  // Return a copy (including fresh arrays) so callers cannot mutate the shared holder and corrupt
  // subsequent responses.
  return { ...value, allowedRendererHosts: [...value.allowedRendererHosts], capabilities: [...value.capabilities] };
}

/** Replaces the options the responder sends to the preload. */
export function setBridgeOptions(options: BridgeOptions): void {
  getHolder().value = options;
}
