import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as DiagnosticsChannel from 'node:diagnostics_channel';
import { CONFIG_CHANNEL, IPC_CALL_CHANNEL, IPC_HANDLE_CHANNEL, type IpcHandlerCall } from '../common';
import { patchIpcHandlers } from './ipc';

vi.mock('../domain/telemetry', () => ({
  monitor: (fn: unknown) => fn,
  callMonitored: (fn: () => unknown) => fn(),
}));

type Handler = (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown;

const UUID_REGEX = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

type FrameEvent = Electron.IpcMainInvokeEvent & Electron.IpcMainEvent;

const defaultSender = {};

// The renderer frame that sends the messages, as Electron identifies it on each event.
function frameEvent({ sender = defaultSender, frameId = 1, processId = 4 } = {}): FrameEvent {
  return { sender, processId, frameId } as unknown as FrameEvent;
}

const invokeEvent = frameEvent();

interface FakeIpc {
  handle: (channel: string, handler: unknown) => void;
  on: (channel: string, listener: (...args: unknown[]) => void) => void;
  invoke: (channel: string, ...args: unknown[]) => unknown;
  invokeFrom: (event: Electron.IpcMainInvokeEvent, channel: string, ...args: unknown[]) => unknown;
  /** Delivers a message the renderer sent on `channel`, as Electron calls the `on` listeners. */
  receive: (event: Electron.IpcMainEvent, channel: string, ...args: unknown[]) => void;
}

// Registers like Electron's `IpcMainImpl.handle`, errors included:
// https://github.com/electron/electron/blob/v41.1.0/lib/browser/ipc-main-impl.ts
function createFakeIpc(): FakeIpc {
  const handlers = new Map<string, Handler>();
  const emitter = new EventEmitter();
  const invokeFrom: FakeIpc['invokeFrom'] = (event, channel, ...args) => handlers.get(channel)!(event, ...args);
  return {
    handle: vi.fn((channel: string, handler: unknown) => {
      if (handlers.has(channel)) {
        throw new Error(`Attempted to register a second handler for '${channel}'`);
      }
      if (typeof handler !== 'function') {
        throw new TypeError(`Expected handler to be a function, but found type '${typeof handler}'`);
      }
      handlers.set(channel, handler as Handler);
    }),
    on: (channel, listener) => emitter.on(channel, listener),
    invoke: (channel, ...args) => invokeFrom(invokeEvent, channel, ...args),
    invokeFrom,
    receive: (event, channel, ...args) => emitter.emit(channel, event, ...args),
  };
}

function createFakeWebContents() {
  return Object.assign(new EventEmitter(), { ipc: createFakeIpc(), mainFrame: { ipc: createFakeIpc() } });
}

type FakeWebContents = ReturnType<typeof createFakeWebContents>;

describe('patchIpcHandlers', () => {
  let app: EventEmitter;
  let ipcMain: FakeIpc;
  let messages: IpcHandlerCall[];
  const onMessage = (message: unknown) => messages.push(message as IpcHandlerCall);

  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000, toFake: ['Date', 'performance', 'setTimeout'] });
    app = new EventEmitter();
    ipcMain = createFakeIpc();
    messages = [];
    DiagnosticsChannel.channel(IPC_HANDLE_CHANNEL).subscribe(onMessage);
    patchIpcHandlers(app as unknown as Electron.App, ipcMain as unknown as Electron.IpcMain);
  });

  afterEach(() => {
    DiagnosticsChannel.channel(IPC_HANDLE_CHANNEL).unsubscribe(onMessage);
    vi.useRealTimers();
  });

  function createWebContents() {
    const webContents = createFakeWebContents();
    app.emit('web-contents-created', {}, webContents);
    return webContents;
  }

  it('publishes a handler call with its channel, start time and duration once it settles', async () => {
    ipcMain.handle('settings:get', async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return 'value';
    });

    const result = ipcMain.invoke('settings:get') as Promise<unknown>;
    expect(messages).toEqual([]);
    await vi.advanceTimersByTimeAsync(50);

    await expect(result).resolves.toBe('value');
    expect(messages).toEqual([
      {
        channel: 'settings:get',
        messageId: expect.stringMatching(UUID_REGEX) as unknown,
        startTime: 1_000,
        duration: 50,
        isError: false,
      },
    ]);
  });

  it('times overlapping calls on the same channel separately', async () => {
    ipcMain.handle(
      'settings:get',
      (_event: Electron.IpcMainInvokeEvent, delay: number) => new Promise((resolve) => setTimeout(resolve, delay))
    );

    const slowCall = ipcMain.invoke('settings:get', 50);
    await vi.advanceTimersByTimeAsync(5);
    const fastCall = ipcMain.invoke('settings:get', 10);
    await vi.advanceTimersByTimeAsync(45);
    await Promise.all([slowCall, fastCall]);

    expect(messages.map(({ startTime, duration }) => ({ startTime, duration }))).toEqual([
      { startTime: 1_005, duration: 10 },
      { startTime: 1_000, duration: 50 },
    ]);
  });

  it('returns a synchronous result as is', () => {
    const value = {};
    ipcMain.handle('settings:get', () => value);

    expect(ipcMain.invoke('settings:get')).toBe(value);
    expect(messages).toEqual([expect.objectContaining({ isError: false })]);
  });

  it.each([
    { target: 'webContents.ipc', getIpc: (webContents: FakeWebContents) => webContents.ipc },
    { target: 'webContents.mainFrame.ipc', getIpc: (webContents: FakeWebContents) => webContents.mainFrame.ipc },
    {
      target: 'a created frame ipc',
      getIpc: (webContents: FakeWebContents) => {
        const frame = { ipc: createFakeIpc() };
        webContents.emit('frame-created', {}, { frame });
        return frame.ipc;
      },
    },
  ])('publishes a call to a handler registered on $target', ({ getIpc }) => {
    const ipc = getIpc(createWebContents());
    ipc.handle('settings:get', () => 'value');

    expect(ipc.invoke('settings:get')).toBe('value');
    expect(messages).toEqual([expect.objectContaining({ channel: 'settings:get' })]);
  });

  it('patches a frame once when it is reported again', () => {
    const webContents = createWebContents();
    webContents.emit('frame-created', {}, { frame: webContents.mainFrame });
    webContents.mainFrame.ipc.handle('settings:get', () => 'value');

    webContents.mainFrame.ipc.invoke('settings:get');

    expect(messages).toHaveLength(1);
  });

  it('ignores a created frame that is already gone', () => {
    const webContents = createWebContents();

    expect(() => webContents.emit('frame-created', {}, { frame: null })).not.toThrow();
  });

  it('rethrows a synchronous error as is and flags the call', () => {
    const error = new Error('boom');
    ipcMain.handle('settings:get', () => {
      throw error;
    });

    expect(() => ipcMain.invoke('settings:get')).toThrow(error);
    expect(messages).toEqual([expect.objectContaining({ isError: true })]);
  });

  it.each([
    { description: 'while the SDK subscribes', subscribed: true },
    { description: 'while nothing subscribes', subscribed: false },
  ])('adds a single frame to an error created before the first await of the handler $description', ({ subscribed }) => {
    if (!subscribed) {
      DiagnosticsChannel.channel(IPC_HANDLE_CHANNEL).unsubscribe(onMessage);
    }
    let stack = '';
    ipcMain.handle('settings:get', () => {
      stack = new Error('boom').stack ?? '';
    });

    ipcMain.invoke('settings:get');

    // Below the handler's frame: the wrapper's, then the fake dispatcher's.
    const [, , wrapperFrame, dispatcherFrame] = stack.split('\n');
    expect(wrapperFrame).toMatch(/[\\/]instrument[\\/]ipc\.ts:/);
    expect(dispatcherFrame).toMatch(/[\\/]instrument[\\/]ipc\.spec\.ts:/);
  });

  it('rejects with the handler error and flags the call', async () => {
    const error = new Error('boom');
    ipcMain.handle('settings:get', () => Promise.reject(error));

    await expect(ipcMain.invoke('settings:get')).rejects.toBe(error);
    expect(messages).toEqual([expect.objectContaining({ isError: true })]);
  });

  it('publishes a thenable result once it settles, calling its then once and keeping its value', async () => {
    const then = vi.fn((onFulfilled: (value: string) => void) => {
      setTimeout(() => onFulfilled('value'), 50);
    });
    ipcMain.handle('settings:get', () => ({ then }));

    const result = ipcMain.invoke('settings:get') as Promise<unknown>;
    await vi.advanceTimersByTimeAsync(49);
    expect(messages).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toBe('value');
    expect(then).toHaveBeenCalledTimes(1);
    expect(messages).toEqual([expect.objectContaining({ duration: 50, isError: false })]);
  });

  it('calls the handler untouched while nothing subscribes', () => {
    DiagnosticsChannel.channel(IPC_HANDLE_CHANNEL).unsubscribe(onMessage);
    const promise = Promise.resolve('value');
    ipcMain.handle('settings:get', () => promise);

    expect(ipcMain.invoke('settings:get')).toBe(promise);
    expect(messages).toEqual([]);
  });

  it('publishes the calls of a handler registered before the SDK subscribes', () => {
    DiagnosticsChannel.channel(IPC_HANDLE_CHANNEL).unsubscribe(onMessage);
    ipcMain.handle('settings:get', () => 'value');
    DiagnosticsChannel.channel(IPC_HANDLE_CHANNEL).subscribe(onMessage);

    ipcMain.invoke('settings:get');

    expect(messages).toHaveLength(1);
  });

  it.each([
    { description: 'while the SDK subscribes', subscribed: true },
    { description: 'while nothing subscribes', subscribed: false },
  ])('passes the handler its event and arguments $description', ({ subscribed }) => {
    if (!subscribed) {
      DiagnosticsChannel.channel(IPC_HANDLE_CHANNEL).unsubscribe(onMessage);
    }
    const handler = vi.fn();
    ipcMain.handle('settings:get', handler);

    ipcMain.invoke('settings:get', 'theme', 1);

    expect(handler).toHaveBeenCalledWith(invokeEvent, 'theme', 1);
    expect(handler.mock.calls[0][0]).toBe(invokeEvent);
  });

  it.each([
    {
      description: 'a handler that is not a function',
      register: (ipc: FakeIpc) => ipc.handle('settings:get', 'not a function'),
      error: "Expected handler to be a function, but found type 'string'",
    },
    {
      description: 'a second handler for a channel',
      register: (ipc: FakeIpc) => {
        ipc.handle('settings:get', () => 'value');
        ipc.handle('settings:get', () => 'value');
      },
      error: "Attempted to register a second handler for 'settings:get'",
    },
  ])('keeps the error Electron raises for $description', ({ register, error }) => {
    expect(() => register(ipcMain)).toThrow(error);
  });

  describe('pairing with the renderer', () => {
    const ANNOUNCED_ID = '6b0ad0b3-8a52-4c8e-9d1a-0f3c2a7e5b41';
    const OTHER_ID = '0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f';

    function announce(event: Electron.IpcMainEvent, announcement: unknown) {
      ipcMain.receive(event, IPC_CALL_CHANNEL, announcement);
    }

    beforeEach(() => {
      ipcMain.handle('settings:get', () => 'value');
      ipcMain.handle('settings:set', () => 'value');
    });

    it('publishes the message id its frame announced last for the call', () => {
      announce(frameEvent(), { messageId: OTHER_ID, channel: 'settings:get' });
      announce(frameEvent(), { messageId: ANNOUNCED_ID, channel: 'settings:get' });

      ipcMain.invokeFrom(frameEvent(), 'settings:get');

      expect(messages).toEqual([expect.objectContaining({ messageId: ANNOUNCED_ID })]);
    });

    it('gives each unannounced call a message id of its own', () => {
      ipcMain.invokeFrom(frameEvent(), 'settings:get');
      ipcMain.invokeFrom(frameEvent(), 'settings:get');

      expect(messages[0].messageId).not.toBe(messages[1].messageId);
    });

    it.each([
      { description: 'its frame announced another channel', announcedChannel: 'settings:set', callEvent: frameEvent() },
      {
        description: 'another frame of the WebContents announced it',
        announcedChannel: 'settings:get',
        callEvent: frameEvent({ frameId: 2 }),
      },
      {
        description: 'a frame of another renderer process announced it',
        announcedChannel: 'settings:get',
        callEvent: frameEvent({ processId: 5 }),
      },
      {
        description: 'the same frame key of another WebContents announced it',
        announcedChannel: 'settings:get',
        callEvent: frameEvent({ sender: {} }),
      },
    ])('gives the call a message id of its own when $description', ({ announcedChannel, callEvent }) => {
      announce(frameEvent(), { messageId: ANNOUNCED_ID, channel: announcedChannel });

      ipcMain.invokeFrom(callEvent, 'settings:get');

      expect(messages[0].messageId).toMatch(UUID_REGEX);
      expect(messages[0].messageId).not.toBe(ANNOUNCED_ID);
    });

    it.each([
      { description: 'that is not an object', announcement: null },
      { description: 'whose message id is not a string', announcement: { messageId: 42, channel: 'settings:get' } },
      { description: 'whose channel is not a string', announcement: { messageId: OTHER_ID, channel: 42 } },
    ])('ignores an announcement $description', ({ announcement }) => {
      announce(frameEvent(), { messageId: ANNOUNCED_ID, channel: 'settings:get' });
      announce(frameEvent(), announcement);

      ipcMain.invokeFrom(frameEvent(), 'settings:get');

      expect(messages[0].messageId).toBe(ANNOUNCED_ID);
    });

    it.each([
      { description: 'the announced channel', firstChannel: 'settings:get' },
      { description: 'another channel', firstChannel: 'settings:set' },
    ])('takes an announcement with the next call of its frame, on $description', ({ firstChannel }) => {
      announce(frameEvent(), { messageId: ANNOUNCED_ID, channel: 'settings:get' });

      ipcMain.invokeFrom(frameEvent(), firstChannel);
      ipcMain.invokeFrom(frameEvent(), 'settings:get');

      expect(messages[1].messageId).not.toBe(ANNOUNCED_ID);
    });

    it('drops what its frame announced when the frame loads a new page', () => {
      announce(frameEvent(), { messageId: ANNOUNCED_ID, channel: 'settings:get' });

      ipcMain.receive(frameEvent(), CONFIG_CHANNEL);
      ipcMain.invokeFrom(frameEvent(), 'settings:get');

      expect(messages[0].messageId).not.toBe(ANNOUNCED_ID);
    });

    it('takes the announcement of a call that is not reported, while nothing subscribes', () => {
      DiagnosticsChannel.channel(IPC_HANDLE_CHANNEL).unsubscribe(onMessage);
      announce(frameEvent(), { messageId: ANNOUNCED_ID, channel: 'settings:get' });
      ipcMain.invokeFrom(frameEvent(), 'settings:get');
      DiagnosticsChannel.channel(IPC_HANDLE_CHANNEL).subscribe(onMessage);

      ipcMain.invokeFrom(frameEvent(), 'settings:get');

      expect(messages[0].messageId).not.toBe(ANNOUNCED_ID);
    });

    it('pairs overlapping calls on a channel with their own announcements', async () => {
      const webContents = createWebContents();
      webContents.ipc.handle(
        'settings:get',
        (_event: Electron.IpcMainInvokeEvent, delay: number) => new Promise((resolve) => setTimeout(resolve, delay))
      );
      const event = frameEvent({ sender: webContents });

      announce(event, { messageId: ANNOUNCED_ID, channel: 'settings:get' });
      const slowCall = webContents.ipc.invokeFrom(event, 'settings:get', 50);
      announce(event, { messageId: OTHER_ID, channel: 'settings:get' });
      const fastCall = webContents.ipc.invokeFrom(event, 'settings:get', 10);
      await vi.advanceTimersByTimeAsync(50);
      await Promise.all([slowCall, fastCall]);

      expect(messages.map(({ messageId, duration }) => ({ messageId, duration }))).toEqual([
        { messageId: OTHER_ID, duration: 10 },
        { messageId: ANNOUNCED_ID, duration: 50 },
      ]);
    });
  });
});
