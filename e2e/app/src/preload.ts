import { contextBridge, ipcRenderer } from 'electron';

// Without context isolation, the preload shares the page's world, where `contextBridge.exposeInMainWorld` throws.
function exposeInMainWorld(key: string, api: Record<string, unknown>): void {
  if (process.contextIsolated) {
    contextBridge.exposeInMainWorld(key, api);
  } else {
    (globalThis as unknown as Record<string, unknown>)[key] = api;
  }
}

const rumBrowserSdkConfig = process.env.DD_RUM_BROWSER_SDK
  ? (JSON.parse(process.env.DD_RUM_BROWSER_SDK) as Record<string, unknown>)
  : null;
exposeInMainWorld('e2eConfig', {
  rumBrowserSdk: rumBrowserSdkConfig,
  electronPluginEnabled: process.env.DD_E2E_ELECTRON_PLUGIN === '1',
});

// Read once at load, as apps that keep a reference to `ipcRenderer.invoke` do: with IPC resources on, it is already the
// SDK preload's wrapper, since that preload runs first.
const invoke = ipcRenderer.invoke.bind(ipcRenderer);

exposeInMainWorld('electronAPI', {
  generateTelemetryErrors: (count: number) => ipcRenderer.invoke('generateTelemetryErrors', count),
  stopSession: () => ipcRenderer.invoke('stopSession'),
  setTrackingConsent: (consent: string) => ipcRenderer.invoke('setTrackingConsent', consent),
  getSessionId: () => ipcRenderer.invoke('getSessionId'),
  generateUncaughtException: () => ipcRenderer.invoke('generateUncaughtException'),
  generateUnhandledRejection: () => ipcRenderer.invoke('generateUnhandledRejection'),
  generateMainLog: (message: string, status: string, context?: Record<string, unknown>, errorMessage?: string) =>
    ipcRenderer.invoke('generateMainLog', message, status, context, errorMessage),
  generateManualError: (startTime?: number, context?: Record<string, string>) =>
    ipcRenderer.invoke('generateManualError', startTime, context),
  addDurationVital: (name: string, options: Record<string, unknown>) =>
    ipcRenderer.invoke('addDurationVital', name, options),
  startDurationVital: (name: string, options?: Record<string, unknown>) =>
    ipcRenderer.invoke('startDurationVital', name, options),
  stopDurationVital: (name: string, options?: Record<string, unknown>) =>
    ipcRenderer.invoke('stopDurationVital', name, options),
  startOperation: (name: string, options?: Record<string, unknown>) =>
    ipcRenderer.invoke('startOperation', name, options),
  succeedOperation: (name: string, options?: Record<string, unknown>) =>
    ipcRenderer.invoke('succeedOperation', name, options),
  failOperation: (name: string, failureReason: string, options?: Record<string, unknown>) =>
    ipcRenderer.invoke('failOperation', name, failureReason, options),
  mainFetch: (url: string) => ipcRenderer.invoke('mainFetch', url),
  mainHttpRequest: (url: string) => ipcRenderer.invoke('mainHttpRequest', url),
  mainNetRequest: (url: string) => ipcRenderer.invoke('mainNetRequest', url),
  mainNetFetch: (url: string) => ipcRenderer.invoke('mainNetFetch', url),
  flushTransport: () => ipcRenderer.invoke('flushTransport'),
  invoke,
  setGlobalContext: (context: Record<string, unknown>) => ipcRenderer.invoke('setGlobalContext', context),
  setGlobalContextProperty: (key: string, value: unknown) => ipcRenderer.invoke('setGlobalContextProperty', key, value),
  removeGlobalContextProperty: (key: string) => ipcRenderer.invoke('removeGlobalContextProperty', key),
  clearGlobalContext: () => ipcRenderer.invoke('clearGlobalContext'),
  setUserInfo: (user: Record<string, unknown>) => ipcRenderer.invoke('setUserInfo', user),
  clearUserInfo: () => ipcRenderer.invoke('clearUserInfo'),
  addUserExtraInfo: (extraInfo: Record<string, unknown>) => ipcRenderer.invoke('addUserExtraInfo', extraInfo),
  setAccountInfo: (accountInfo: Record<string, unknown>) => ipcRenderer.invoke('setAccountInfo', accountInfo),
  clearAccountInfo: () => ipcRenderer.invoke('clearAccountInfo'),
  addAccountExtraInfo: (extraInfo: Record<string, unknown>) => ipcRenderer.invoke('addAccountExtraInfo', extraInfo),
  crash: () => ipcRenderer.invoke('crash'),
  openBridgeFileWindow: () => ipcRenderer.invoke('openBridgeFileWindow'),
  openBridgeFileWindowNoIsolation: () => ipcRenderer.invoke('openBridgeFileWindowNoIsolation'),
  openBridgeHttpWindow: () => ipcRenderer.invoke('openBridgeHttpWindow'),
  openBridgeAppProtocolWindow: () => ipcRenderer.invoke('openBridgeAppProtocolWindow'),
  openRendererProcess: () => ipcRenderer.invoke('openRendererProcess'),
  closeRendererProcess: () => ipcRenderer.invoke('closeRendererProcess'),
  crashAndReloadRendererProcess: () => ipcRenderer.invoke('crashAndReloadRendererProcess'),
});
