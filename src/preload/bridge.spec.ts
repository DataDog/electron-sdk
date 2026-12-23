/// <reference types="vitest/globals" />
/// <reference lib="dom" />

/**
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BridgeConfig, ElectronBridge, IpcCallEvent } from '../common';

const mockSend = vi.fn();
const mockExposeInMainWorld = vi.fn();
const mockSendSync = vi.fn();
const mockInvoke = vi.fn();
const ipcRenderer = {
  sendSync: mockSendSync,
  send: mockSend as (channel: string, ...args: unknown[]) => void,
  invoke: mockInvoke as (channel: unknown, ...args: unknown[]) => Promise<unknown>,
};

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: mockExposeInMainWorld },
  ipcRenderer,
}));

const UUID_REGEX = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

describe('bridge', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mockSendSync.mockReturnValue(null);
    const win = window as unknown as Record<string, unknown>;
    delete win.DatadogEventBridge;
    delete win.DatadogElectronBridge;
    delete win.__dd_bridge_initialized;
    // The preload replaces `invoke`, and tests wrap `send`, on an object that outlives vi.resetModules().
    ipcRenderer.invoke = mockInvoke;
    ipcRenderer.send = mockSend;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function load(config: Partial<BridgeConfig> | null): Promise<void> {
    // Once init() has published the options, the main process sends every field.
    mockSendSync.mockReturnValue(
      config && {
        defaultPrivacyLevel: 'mask',
        allowedRendererHosts: ['*', ''],
        capabilities: [],
        ipcResourcesEnabled: false,
        ...config,
      }
    );
    await import('./bridge');
  }

  it('sets window.DatadogEventBridge', async () => {
    await load(null);
    expect((window as unknown as Record<string, unknown>).DatadogEventBridge).toBeDefined();
  });

  it('advertises no capability to a page loaded before init', async () => {
    await load(null);
    const bridge = (window as unknown as Record<string, { getCapabilities(): string }>).DatadogEventBridge;
    expect(bridge.getCapabilities()).toBe('[]');
  });

  it('getCapabilities returns configured capabilities', async () => {
    await load({ capabilities: ['profiles', 'records'] });
    const bridge = (window as unknown as Record<string, { getCapabilities(): string }>).DatadogEventBridge;
    expect(JSON.parse(bridge.getCapabilities())).toEqual(['profiles', 'records']);
  });

  it('masks a page loaded before init', async () => {
    await load(null);
    const bridge = (window as unknown as Record<string, { getPrivacyLevel(): string }>).DatadogEventBridge;
    expect(bridge.getPrivacyLevel()).toBe('mask');
  });

  it('getPrivacyLevel returns configured privacy level', async () => {
    await load({ defaultPrivacyLevel: 'allow' });
    const bridge = (window as unknown as Record<string, { getPrivacyLevel(): string }>).DatadogEventBridge;
    expect(bridge.getPrivacyLevel()).toBe('allow');
  });

  it('getAllowedWebViewHosts does NOT include location.hostname by default', async () => {
    await load({ allowedRendererHosts: ['*', ''] });
    const bridge = (window as unknown as Record<string, { getAllowedWebViewHosts(): string }>).DatadogEventBridge;
    const hosts = JSON.parse(bridge.getAllowedWebViewHosts()) as string[];
    // The preload must NOT inject location.hostname — it returns the stored list as-is
    expect(hosts).not.toContain('localhost');
    expect(hosts).toEqual(['*', '']);
  });

  it('getAllowedWebViewHosts returns only configured hosts', async () => {
    await load({ allowedRendererHosts: ['example.com'] });
    const bridge = (window as unknown as Record<string, { getAllowedWebViewHosts(): string }>).DatadogEventBridge;
    const hosts = JSON.parse(bridge.getAllowedWebViewHosts()) as string[];
    expect(hosts).toEqual(['example.com']);
    expect(hosts).not.toContain('localhost');
  });

  it('getAllowedWebViewHosts returns empty array when allowedRendererHosts is []', async () => {
    await load({ allowedRendererHosts: [] });
    const bridge = (window as unknown as Record<string, { getAllowedWebViewHosts(): string }>).DatadogEventBridge;
    const hosts = JSON.parse(bridge.getAllowedWebViewHosts()) as string[];
    expect(hosts).toEqual([]);
  });

  it("getAllowedWebViewHosts returns [''] when allowedRendererHosts is [''] (normalized from 'file://')", async () => {
    await load({ allowedRendererHosts: [''] });
    const bridge = (window as unknown as Record<string, { getAllowedWebViewHosts(): string }>).DatadogEventBridge;
    const hosts = JSON.parse(bridge.getAllowedWebViewHosts()) as string[];
    expect(hosts).toEqual(['']);
  });

  it('send calls ipcRenderer.send with the bridge channel', async () => {
    await load({});
    const bridge = (window as unknown as Record<string, { send(msg: string): void }>).DatadogEventBridge;
    bridge.send('{"type":"rum"}');
    expect(mockSend).toHaveBeenCalledWith('datadog:bridge-send', '{"type":"rum"}');
  });

  it('keeps a page loaded before init on the bridge, but drops what it sends', async () => {
    await load(null);
    const bridge = (window as unknown as Record<string, { getAllowedWebViewHosts(): string; send(msg: string): void }>)
      .DatadogEventBridge;
    bridge.send('{"type":"rum"}');
    expect(JSON.parse(bridge.getAllowedWebViewHosts())).toEqual(['*', '']);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('calls contextBridge.exposeInMainWorld with the bridge object', async () => {
    await load(null);
    expect(mockExposeInMainWorld).toHaveBeenCalledWith(
      'DatadogEventBridge',
      expect.objectContaining({
        getCapabilities: expect.any(Function) as unknown,
        getPrivacyLevel: expect.any(Function) as unknown,
        getAllowedWebViewHosts: expect.any(Function) as unknown,
        send: expect.any(Function) as unknown,
      })
    );
  });

  it('exposes both bridges on the page window when contextIsolation is disabled', async () => {
    const throwIsolationError = () => {
      throw new Error('contextIsolation is disabled');
    };
    mockExposeInMainWorld.mockImplementationOnce(throwIsolationError).mockImplementationOnce(throwIsolationError);

    await load({ ipcResourcesEnabled: true });

    const win = window as unknown as Record<string, unknown>;
    expect(win.DatadogEventBridge).toBeDefined();
    expect(win.DatadogElectronBridge).toBeDefined();
  });

  it('does not re-initialize when loaded a second time in the same frame', async () => {
    await load({ defaultPrivacyLevel: 'allow' });

    // Simulate a second preload execution: new module instance (vi.resetModules) but the same
    // window state, as would happen when Electron runs the same preload script twice per frame.
    vi.resetModules();
    vi.clearAllMocks();
    await load({ defaultPrivacyLevel: 'mask' });

    expect(mockSendSync).not.toHaveBeenCalled();
    expect(mockExposeInMainWorld).not.toHaveBeenCalled();
    const bridge = (window as unknown as Record<string, { getPrivacyLevel(): string }>).DatadogEventBridge;
    expect(bridge.getPrivacyLevel()).toBe('allow');
  });

  describe('DatadogElectronBridge', () => {
    let events: IpcCallEvent[];
    const listener = (event: IpcCallEvent) => events.push(event);

    beforeEach(() => {
      mockInvoke.mockResolvedValue('value');
      events = [];
    });

    async function loadWithIpcResources(config: Partial<BridgeConfig> = {}): Promise<ElectronBridge> {
      await load({ ipcResourcesEnabled: true, ...config });
      return (window as unknown as Record<string, ElectronBridge>).DatadogElectronBridge;
    }

    function announcements(): unknown[] {
      return (mockSend.mock.calls as unknown[][])
        .filter(([channel]) => channel === 'datadog:ipc-call')
        .map(([, announcement]) => announcement);
    }

    it.each([
      { description: 'a page loaded before init', config: null },
      { description: 'a page when IPC resources are disabled', config: { ipcResourcesEnabled: false } },
      {
        description: 'a page whose host is not allowed',
        config: { ipcResourcesEnabled: true, allowedRendererHosts: ['example.com'] },
      },
    ])('does not expose DatadogElectronBridge to $description, and leaves invoke untouched', async ({ config }) => {
      await load(config);

      expect((window as unknown as Record<string, unknown>).DatadogElectronBridge).toBeUndefined();
      expect(ipcRenderer.invoke).toBe(mockInvoke);
    });

    it.each([
      {
        description: 'its origin',
        location: { origin: 'http://localhost:3000', href: 'http://localhost:3000/' },
        allowedRendererHosts: ['localhost'],
      },
      {
        description: 'its URL, when its origin is opaque',
        location: { origin: 'null', href: 'app://bundle/index.html' },
        allowedRendererHosts: ['bundle'],
      },
      {
        description: 'its file:// origin',
        location: { origin: 'file://', href: 'file:///app/index.html' },
        allowedRendererHosts: [''],
      },
    ])(
      'exposes DatadogElectronBridge through contextBridge to a page whose host is allowed by $description',
      async ({ location, allowedRendererHosts }) => {
        vi.stubGlobal('location', location);

        await loadWithIpcResources({ allowedRendererHosts });

        expect(mockExposeInMainWorld).toHaveBeenCalledWith(
          'DatadogElectronBridge',
          expect.objectContaining({ setIpcCallListener: expect.any(Function) as unknown })
        );
      }
    );

    it('calls invoke untouched while there is no listener', async () => {
      await loadWithIpcResources();
      const result = Promise.resolve('value');
      mockInvoke.mockReturnValue(result);

      expect(ipcRenderer.invoke('settings:get', 'theme')).toBe(result);
      expect(mockInvoke).toHaveBeenCalledWith('settings:get', 'theme');
      expect(announcements()).toEqual([]);
    });

    it('reports a call to the listener, and announces it to the main process right before invoking', async () => {
      const bridge = await loadWithIpcResources();
      bridge.setIpcCallListener(listener);
      mockInvoke.mockImplementation(() => {
        expect(events).toEqual([expect.objectContaining({ phase: 'start' })]);
        expect(announcements()).toHaveLength(1);
        return Promise.resolve('value');
      });

      await expect(ipcRenderer.invoke('settings:get', 'theme')).resolves.toBe('value');

      expect(mockInvoke).toHaveBeenCalledWith('settings:get', 'theme');
      const [{ messageId }] = events;
      expect(messageId).toMatch(UUID_REGEX);
      expect(announcements()).toEqual([{ messageId, channel: 'settings:get' }]);
      expect(events).toEqual([
        { phase: 'start', messageId, channel: 'settings:get' },
        { phase: 'end', messageId, channel: 'settings:get', isError: false },
      ]);
    });

    it('reports a call that rejects, and rejects with its error', async () => {
      const bridge = await loadWithIpcResources();
      bridge.setIpcCallListener(listener);
      const error = new Error("Error invoking remote method 'settings:get'");
      mockInvoke.mockRejectedValue(error);

      await expect(ipcRenderer.invoke('settings:get')).rejects.toBe(error);

      expect(events[1]).toEqual(expect.objectContaining({ phase: 'end', isError: true }));
    });

    it('reports a call the app makes through the invoke it read at load, unbound', async () => {
      const bridge = await loadWithIpcResources();
      const { invoke } = ipcRenderer;
      bridge.setIpcCallListener(listener);

      await invoke('settings:get');

      expect(events.map(({ phase }) => phase)).toEqual(['start', 'end']);
      expect(mockInvoke.mock.contexts[0]).toBe(ipcRenderer);
    });

    it('gives each call a message id of its own', async () => {
      const bridge = await loadWithIpcResources();
      bridge.setIpcCallListener(listener);

      await ipcRenderer.invoke('settings:get');
      await ipcRenderer.invoke('settings:get');

      const [first, , second] = events;
      expect(first.messageId).not.toBe(second.messageId);
      expect(announcements()).toEqual([
        { messageId: first.messageId, channel: 'settings:get' },
        { messageId: second.messageId, channel: 'settings:get' },
      ]);
    });

    it('announces the calls through the send it read at load, whatever the app puts on ipcRenderer.send', async () => {
      const bridge = await loadWithIpcResources();
      bridge.setIpcCallListener(listener);
      ipcRenderer.send = () => {
        throw new Error('channel not allowed');
      };

      await expect(ipcRenderer.invoke('settings:get')).resolves.toBe('value');

      expect(events.map(({ phase }) => phase)).toEqual(['start', 'end']);
      expect(announcements()).toEqual([{ messageId: events[0].messageId, channel: 'settings:get' }]);
    });

    it('calls invoke untouched for a channel that is not a string', async () => {
      const bridge = await loadWithIpcResources();
      bridge.setIpcCallListener(listener);

      await ipcRenderer.invoke(42);

      expect(mockInvoke).toHaveBeenCalledWith(42);
      expect(events).toEqual([]);
      expect(announcements()).toEqual([]);
    });

    it('calls invoke untouched, unannounced and with no end, when the listener throws at start', async () => {
      const bridge = await loadWithIpcResources();
      bridge.setIpcCallListener((event) => {
        events.push(event);
        throw new Error('listener failure');
      });

      await expect(ipcRenderer.invoke('settings:get', 'theme')).resolves.toBe('value');

      expect(mockInvoke).toHaveBeenCalledWith('settings:get', 'theme');
      expect(events.map(({ phase }) => phase)).toEqual(['start']);
      expect(announcements()).toEqual([]);
    });

    it.each([
      {
        description: 'resolves',
        settle: () => mockInvoke.mockResolvedValue('value'),
        check: (call: Promise<unknown>) => expect(call).resolves.toBe('value'),
      },
      {
        description: 'rejects',
        settle: () => mockInvoke.mockRejectedValue('error'),
        check: (call: Promise<unknown>) => expect(call).rejects.toBe('error'),
      },
    ])(
      'keeps the outcome of a call that $description when the listener throws at its end',
      async ({ settle, check }) => {
        const bridge = await loadWithIpcResources();
        bridge.setIpcCallListener((event) => {
          if (event.phase === 'end') {
            throw new Error('listener failure');
          }
        });
        settle();

        await check(ipcRenderer.invoke('settings:get'));
      }
    );

    it('reports a call to the listener that saw it start, after another one replaces it', async () => {
      const bridge = await loadWithIpcResources();
      const firstListenerEvents: IpcCallEvent[] = [];
      bridge.setIpcCallListener((event) => firstListenerEvents.push(event));
      let settle!: (value: unknown) => void;
      mockInvoke.mockReturnValue(new Promise((resolve) => (settle = resolve)));

      const call = ipcRenderer.invoke('settings:get');
      bridge.setIpcCallListener(listener);
      settle('value');
      await call;

      expect(firstListenerEvents.map(({ phase }) => phase)).toEqual(['start', 'end']);
      expect(events).toEqual([]);
    });

    it('reports the calls to the last listener only', async () => {
      const bridge = await loadWithIpcResources();
      const firstListener = vi.fn();
      bridge.setIpcCallListener(firstListener);
      bridge.setIpcCallListener(listener);

      await ipcRenderer.invoke('settings:get');

      expect(firstListener).not.toHaveBeenCalled();
      expect(events).toHaveLength(2);
    });
  });
});
