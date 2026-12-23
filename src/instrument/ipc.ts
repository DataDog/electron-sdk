import { isThenable } from '@datadog/browser-core';
import { clocksNow, elapsed, relativeNow } from '@datadog/js-core/time';
import { generateUUID, isIndexableObject } from '@datadog/js-core/util';
import * as DiagnosticsChannel from 'node:diagnostics_channel';
import {
  CONFIG_CHANNEL,
  IPC_CALL_CHANNEL,
  IPC_HANDLE_CHANNEL,
  toFrameKey,
  whenSettled,
  type IpcCallAnnouncement,
  type IpcHandlerCall,
} from '../common';
import { callMonitored, monitor } from '../domain/telemetry';

type Handler = (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown;

const ipcHandleChannel = DiagnosticsChannel.channel(IPC_HANDLE_CHANNEL);

/**
 * Times the handlers of IPC calls, and gives each call the message id its frame announced on {@link IPC_CALL_CHANNEL},
 * if any.
 * A call runs a single handler, the first found on the calling frame's `ipc`, its WebContents's `ipc` or `ipcMain`,
 * and `handle` is an own property of each of them, so each instance is patched.
 */
export function patchIpcHandlers(app: Electron.App, ipcMain: Electron.IpcMain): void {
  const announcements = new IpcCallAnnouncements(ipcMain);
  const patched = new WeakSet<Electron.IpcMain>();
  const patchHandle = (ipc: Electron.IpcMain): void => {
    if (patched.has(ipc)) {
      return;
    }
    patched.add(ipc);
    const originalHandle = ipc.handle.bind(ipc);
    ipc.handle = (channel: string, handler: unknown) => {
      if (typeof handler !== 'function') {
        // Left unwrapped, so that Electron still rejects it at registration.
        return originalHandle(channel, handler as Handler);
      }
      return originalHandle(channel, timeHandler(channel, handler as Handler, announcements));
    };
  };

  patchHandle(ipcMain);
  app.on(
    'web-contents-created',
    monitor((_event: Electron.Event, webContents: Electron.WebContents) => {
      patchHandle(webContents.ipc);
      // frame-created does not fire for the main frame of a window.open popup.
      patchHandle(webContents.mainFrame.ipc);
      webContents.on(
        'frame-created',
        monitor((_frameEvent: Electron.Event, { frame }: Electron.FrameCreatedDetails) => {
          // `frame` is null when read after the frame navigated or was destroyed.
          if (frame) {
            patchHandle(frame.ipc);
          }
        })
      );
    })
  );
}

/**
 * Keeps the last announcement of each renderer frame, so that the handler call it precedes gets the same message id as
 * the renderer's resource.
 */
class IpcCallAnnouncements {
  // Keyed by WebContents, so that the entries go away with their WebContents.
  private readonly byWebContents = new WeakMap<Electron.WebContents, Map<string, IpcCallAnnouncement>>();

  constructor(ipcMain: Electron.IpcMain) {
    ipcMain.on(
      IPC_CALL_CHANNEL,
      monitor((event: Electron.IpcMainEvent, announcement: unknown) => {
        if (isIpcCallAnnouncement(announcement)) {
          this.framesOf(event.sender).set(toFrameKey(event.processId, event.frameId), announcement);
        }
      })
    );
    // A page load starts with its preload's config request, and a frame can keep its id across page loads (Electron 39
    // and 40 do, 41 doesn't): what the frame's previous page announced is dropped then.
    ipcMain.on(
      CONFIG_CHANNEL,
      monitor((event: Electron.IpcMainEvent) => {
        this.byWebContents.get(event.sender)?.delete(toFrameKey(event.processId, event.frameId));
      })
    );
  }

  private framesOf(webContents: Electron.WebContents): Map<string, IpcCallAnnouncement> {
    let frames = this.byWebContents.get(webContents);
    if (!frames) {
      frames = new Map();
      this.byWebContents.set(webContents, frames);
    }
    return frames;
  }

  /**
   * Takes the calling frame's announcement, and returns its message id when it announced this channel. Electron runs
   * the handler as soon as it dispatches the invoke, which follows the announcement on the same pipe, so overlapping
   * calls on a channel each take their own.
   */
  takeMessageId(event: Electron.IpcMainInvokeEvent, channel: string): string | undefined {
    const frames = this.byWebContents.get(event.sender);
    const key = toFrameKey(event.processId, event.frameId);
    const announcement = frames?.get(key);
    // Taken whatever its channel: one that no wrapped handler answered (no handler registered) is gone after the
    // frame's next call.
    frames?.delete(key);
    return announcement?.channel === channel ? announcement.messageId : undefined;
  }
}

function isIpcCallAnnouncement(value: unknown): value is IpcCallAnnouncement {
  return isIndexableObject(value) && typeof value.messageId === 'string' && typeof value.channel === 'string';
}

// Calls the handler directly, so that an error created before its first `await` gains a single SDK frame.
function timeHandler(channel: string, handler: Handler, announcements: IpcCallAnnouncements): Handler {
  return (event, ...args) => {
    const announcedMessageId = callMonitored(() => announcements.takeMessageId(event, channel));
    if (!ipcHandleChannel.hasSubscribers) {
      return handler(event, ...args);
    }

    const messageId = announcedMessageId ?? generateUUID();
    const start = clocksNow();
    const publish = (isError: boolean) =>
      callMonitored(() => {
        const call: IpcHandlerCall = {
          channel,
          messageId,
          startTime: start.timeStamp,
          duration: elapsed(start.relative, relativeNow()),
          isError,
        };
        ipcHandleChannel.publish(call);
      });

    let result: unknown;
    try {
      result = handler(event, ...args);
    } catch (error) {
      publish(true);
      throw error;
    }

    if (isThenable(result)) {
      // Adopted as Electron does: `then` is called once, since a lazy thenable (e.g. a query builder) runs on each
      // `then` call, and the value is kept even when `then` returns nothing.
      return whenSettled(result, publish);
    }

    publish(false);
    return result;
  };
}
