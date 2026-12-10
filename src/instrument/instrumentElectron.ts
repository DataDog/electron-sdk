import { resolvePreloadPath, patchBrowserWindow } from './browserWindow';
import { patchIpcHandlers } from './ipc';
import { patchNet } from './net';
import { registerBridgeConfigResponder } from './registerBridgeConfig';

// Applied at most once per electron module. The instrumentation entry point can be evaluated twice
// in the same process: bundler plugins inject a CJS banner that requires it (instrument.cjs) while
// an app following the README also `import '@datadog/electron-sdk/instrument'` (instrument.mjs).
// Node keeps CJS and ESM as separate module instances, so a module-level flag would not be shared.
// The `electron` module is a native singleton shared by both copies, so we flag it directly —
// without the guard the patches would wrap net twice (duplicate nested spans), wrap IPC handlers
// twice (duplicate IPC resources) and register the bridge preload twice (duplicate renderer RUM events).
const INSTRUMENTED = Symbol.for('@datadog/electron-sdk:instrumented');

/**
 * Instruments the Electron main-process APIs: injects the bridge preload via BrowserWindow, answers
 * bridge-config requests on ipcMain, times IPC handlers and pairs them with the renderers' calls when the app opts
 * in, and patches net for outgoing HTTP spans. Idempotent — a second call on the same electron module is a no-op.
 */
export function instrumentElectron(electron: typeof import('electron')): void {
  const guarded = electron as unknown as Record<symbol, boolean>;
  if (guarded[INSTRUMENTED]) {
    return;
  }
  guarded[INSTRUMENTED] = true;

  const preloadPath = resolvePreloadPath();
  if (preloadPath) {
    try {
      patchBrowserWindow(electron, preloadPath);
    } catch {
      // skip if BrowserWindow is not patchable in this context
    }
  }
  if (electron.ipcMain) {
    // Off by default while IPC resources are experimental, since every call to an app handler runs through the wrapper.
    const ipcResourcesEnabled = process.env['DD_ELECTRON_EXPERIMENTAL_IPC_RESOURCES_ENABLED'] === 'true';
    // Registered at instrumentation time so it always exists, even before init(). It also tells the preloads whether
    // the handlers are wrapped.
    registerBridgeConfigResponder(electron.ipcMain, ipcResourcesEnabled);
    // Patched at instrumentation time: handlers are wrapped when registered, which apps often do before init().
    if (ipcResourcesEnabled) {
      patchIpcHandlers(electron.app, electron.ipcMain);
    }
  }
  if (electron.net) {
    patchNet(electron.net);
  }
}
