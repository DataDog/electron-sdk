import { CONFIG_CHANNEL, getBridgeOptions, type BridgeConfig } from '../common';
import { monitor } from '../domain/telemetry';

/**
 * Registers the bridge-config IPC responder at instrument time so the preload's synchronous config
 * request always finds a listener and returns immediately, even when init() is deferred or never called.
 */
export function registerBridgeConfigResponder(ipcMain: Electron.IpcMain, ipcResourcesEnabled: boolean): void {
  ipcMain.on(
    CONFIG_CHANNEL,
    monitor((event: { returnValue: unknown }) => {
      const options = getBridgeOptions();
      const config: BridgeConfig | null = options && { ...options, ipcResourcesEnabled };
      event.returnValue = config;
    })
  );
}
