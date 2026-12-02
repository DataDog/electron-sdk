import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { instrumentElectron } from './instrumentElectron';
import { patchBrowserWindow } from './browserWindow';
import { patchIpcHandlers } from './ipc';
import { patchNet } from './net';
import { registerBridgeConfigResponder } from './registerBridgeConfig';

vi.mock('./browserWindow', () => ({
  resolvePreloadPath: vi.fn(() => '/fake/preload.js'),
  patchBrowserWindow: vi.fn(),
}));
vi.mock('./ipc', () => ({
  patchIpcHandlers: vi.fn(),
}));
vi.mock('./net', () => ({
  patchNet: vi.fn(),
}));
vi.mock('./registerBridgeConfig', () => ({
  registerBridgeConfigResponder: vi.fn(),
}));

function fakeElectron(): typeof import('electron') {
  return {
    ipcMain: {},
    BrowserWindow: class BrowserWindow {},
    net: {},
    session: { defaultSession: {} },
    app: { isReady: () => true, once: vi.fn() },
  } as unknown as typeof import('electron');
}

const IPC_RESOURCES_ENV_VAR = 'DD_ELECTRON_EXPERIMENTAL_IPC_RESOURCES_ENABLED';

describe('instrumentElectron', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv(IPC_RESOURCES_ENV_VAR, 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('patches each Electron API once for a fresh electron module', () => {
    const electron = fakeElectron();

    instrumentElectron(electron);

    expect(patchBrowserWindow).toHaveBeenCalledTimes(1);
    expect(patchBrowserWindow).toHaveBeenCalledWith(expect.anything(), '/fake/preload.js');
    expect(patchNet).toHaveBeenCalledTimes(1);
    expect(registerBridgeConfigResponder).toHaveBeenCalledTimes(1);
    expect(registerBridgeConfigResponder).toHaveBeenCalledWith(electron.ipcMain, true);
    expect(patchIpcHandlers).toHaveBeenCalledTimes(1);
    expect(patchIpcHandlers).toHaveBeenCalledWith(electron.app, electron.ipcMain);
  });

  it.each([undefined, 'false'])(
    `does not patch IPC handlers, and tells renderers so, when ${IPC_RESOURCES_ENV_VAR} is %s`,
    (value) => {
      vi.stubEnv(IPC_RESOURCES_ENV_VAR, value);
      const electron = fakeElectron();

      instrumentElectron(electron);

      expect(patchIpcHandlers).not.toHaveBeenCalled();
      expect(registerBridgeConfigResponder).toHaveBeenCalledWith(electron.ipcMain, false);
    }
  );

  it('is idempotent: a second call on the same electron module does not re-patch', () => {
    const electron = fakeElectron();

    instrumentElectron(electron);
    instrumentElectron(electron);

    expect(patchBrowserWindow).toHaveBeenCalledTimes(1);
    expect(patchNet).toHaveBeenCalledTimes(1);
    expect(registerBridgeConfigResponder).toHaveBeenCalledTimes(1);
    expect(patchIpcHandlers).toHaveBeenCalledTimes(1);
  });

  it('patches a different electron module independently', () => {
    // Simulates the CJS and ESM copies sharing the same native electron singleton: the guard lives
    // on the module object, so a distinct object is instrumented on its own.
    instrumentElectron(fakeElectron());
    instrumentElectron(fakeElectron());

    expect(patchNet).toHaveBeenCalledTimes(2);
  });

  it('skips patching APIs that are absent', () => {
    instrumentElectron({ app: { isReady: () => true } } as unknown as typeof import('electron'));

    expect(registerBridgeConfigResponder).not.toHaveBeenCalled();
    expect(patchIpcHandlers).not.toHaveBeenCalled();
    expect(patchNet).not.toHaveBeenCalled();
  });

  it('does not skip other patches when BrowserWindow injection throws', () => {
    vi.mocked(patchBrowserWindow).mockImplementationOnce(() => {
      throw new Error('BrowserWindow not writable');
    });

    instrumentElectron(fakeElectron());

    expect(registerBridgeConfigResponder).toHaveBeenCalledTimes(1);
    expect(patchIpcHandlers).toHaveBeenCalledTimes(1);
    expect(patchNet).toHaveBeenCalledTimes(1);
  });
});
