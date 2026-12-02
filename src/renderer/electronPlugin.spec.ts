/// <reference lib="dom" />

/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ElectronBridge, IpcCallEvent, IpcCallListener } from '../common';
import { display } from '../tools/display';
import { electronPlugin } from './electronPlugin';

vi.mock('../tools/display', () => ({
  display: { warn: vi.fn() },
}));

type AssembleEventHook = (params: { eventType: string }) => unknown;

const MESSAGE_ID = '6b0ad0b3-8a52-4c8e-9d1a-0f3c2a7e5b41';
const OTHER_MESSAGE_ID = '0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f';

describe('electronPlugin', () => {
  let hook: AssembleEventHook | undefined;
  let listener: IpcCallListener | undefined;
  let assembled: unknown[];
  const bridge: ElectronBridge = {
    setIpcCallListener: (newListener) => {
      listener = newListener;
    },
  };
  const registerAssembleEventHook = (newHook: AssembleEventHook) => {
    hook = newHook;
  };

  // Assembles each manual resource while `stopResource` runs, as the Browser SDK does.
  const publicApi = {
    version: '7.17.1',
    startResource: vi.fn(),
    stopResource: vi.fn(() => {
      assembled.push(hook!({ eventType: 'resource' }));
    }),
  };

  beforeEach(() => {
    hook = undefined;
    listener = undefined;
    assembled = [];
    vi.clearAllMocks();
    (window as unknown as Record<string, unknown>).DatadogElectronBridge = bridge;
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).DatadogElectronBridge;
  });

  function start({ withAssembleHook = true } = {}) {
    const plugin = electronPlugin();
    plugin.onInit({ publicApi, registerAssembleEventHook: withAssembleHook ? registerAssembleEventHook : undefined });
    plugin.onRumStart();
  }

  function sourceMessage(id: string, isError: boolean) {
    return {
      type: 'resource',
      resource: { type: 'message', message: { id, role: 'source', api: 'invoke', is_error: isError } },
    };
  }

  it('is named electron in the configuration telemetry of the Browser SDK', () => {
    expect(electronPlugin().name).toBe('electron');
  });

  it('reports an invoke as a manual resource, keyed by its message id', () => {
    start();

    listener!({ phase: 'start', messageId: MESSAGE_ID, channel: 'settings:get' });
    expect(publicApi.startResource).toHaveBeenCalledWith('settings:get', { resourceKey: MESSAGE_ID });

    listener!({ phase: 'end', messageId: MESSAGE_ID, channel: 'settings:get', isError: false });
    expect(publicApi.stopResource).toHaveBeenCalledWith('settings:get', { resourceKey: MESSAGE_ID });
  });

  it('sets the message fields of each overlapping call on the resource assembled when it stops', () => {
    start();

    listener!({ phase: 'start', messageId: MESSAGE_ID, channel: 'settings:get' });
    listener!({ phase: 'start', messageId: OTHER_MESSAGE_ID, channel: 'settings:get' });
    listener!({ phase: 'end', messageId: MESSAGE_ID, channel: 'settings:get', isError: true });
    listener!({ phase: 'end', messageId: OTHER_MESSAGE_ID, channel: 'settings:get', isError: false });

    expect(publicApi.stopResource.mock.calls).toEqual([
      ['settings:get', { resourceKey: MESSAGE_ID }],
      ['settings:get', { resourceKey: OTHER_MESSAGE_ID }],
    ]);
    expect(assembled).toEqual([sourceMessage(MESSAGE_ID, true), sourceMessage(OTHER_MESSAGE_ID, false)]);
  });

  it('ignores an event phase it does not know, from a newer preload', () => {
    start();

    listener!({ phase: 'start', messageId: MESSAGE_ID, channel: 'settings:get' });
    listener!({ phase: 'progress', messageId: MESSAGE_ID, channel: 'settings:get' } as unknown as IpcCallEvent);

    expect(publicApi.stopResource).not.toHaveBeenCalled();
  });

  it('leaves the other events assembled while a call stops untouched', () => {
    start();
    publicApi.stopResource.mockImplementationOnce(() => {
      assembled.push(hook!({ eventType: 'view' }));
    });

    listener!({ phase: 'start', messageId: MESSAGE_ID, channel: 'settings:get' });
    listener!({ phase: 'end', messageId: MESSAGE_ID, channel: 'settings:get', isError: false });

    expect(assembled).toEqual(['SKIPPED']);
  });

  it('leaves the resources assembled after a call stops untouched', () => {
    start();

    listener!({ phase: 'start', messageId: MESSAGE_ID, channel: 'settings:get' });
    listener!({ phase: 'end', messageId: MESSAGE_ID, channel: 'settings:get', isError: false });

    expect(hook!({ eventType: 'resource' })).toBe('SKIPPED');
  });

  it('starts reporting once RUM starts', () => {
    const plugin = electronPlugin();
    plugin.onInit({ publicApi, registerAssembleEventHook });
    expect(listener).toBeUndefined();

    plugin.onRumStart();

    expect(listener).toBeDefined();
  });

  it('does nothing without DatadogElectronBridge', () => {
    delete (window as unknown as Record<string, unknown>).DatadogElectronBridge;

    start();

    expect(hook).toBeUndefined();
  });

  it('does not warn without DatadogElectronBridge, even with an older Browser SDK', () => {
    delete (window as unknown as Record<string, unknown>).DatadogElectronBridge;

    start({ withAssembleHook: false });

    expect(display.warn).not.toHaveBeenCalled();
  });

  it('warns, and reports nothing, with a Browser SDK that has no assemble hook', () => {
    const plugin = electronPlugin();

    plugin.onInit({ publicApi: { ...publicApi, version: '7.12.0' } });
    plugin.onRumStart();

    expect(display.warn).toHaveBeenCalledWith(
      expect.stringContaining('needs the Browser SDK 7.13 or later, and this page runs 7.12.0')
    );
    expect(listener).toBeUndefined();
  });
});
