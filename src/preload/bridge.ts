import { contextBridge, ipcRenderer } from 'electron';
import { generateUUID } from '@datadog/js-core/util';
import {
  BRIDGE_CHANNEL,
  CONFIG_CHANNEL,
  ELECTRON_BRIDGE,
  IPC_CALL_CHANNEL,
  isAllowedRendererOrigin,
  whenSettled,
  type BridgeConfig,
  type ElectronBridge,
  type IpcCallAnnouncement,
  type IpcCallListener,
} from '../common';

declare const window: Record<string, unknown>;
declare const location: { origin: string; href: string };

// Guard against double-execution when the preload is registered more than once on the same session.
// window persists across multiple executions of the same preload within a single frame context.
const DD_BRIDGE_INIT = '__dd_bridge_initialized';

if (!window[DD_BRIDGE_INIT]) {
  window[DD_BRIDGE_INIT] = true;

  const config = ipcRenderer.sendSync(CONFIG_CHANNEL) as BridgeConfig | null;

  // A page loaded before init() publishes the bridge options gets no config: what it collects before this launch's
  // consent and session are recorded can be judged by the previous launch's. It sends nothing until it reloads, but
  // still gets `DatadogEventBridge` for every host ('' covers file://), so that its Browser SDK does not run
  // standalone, uploading with its own client token outside the tracking consent.
  const { defaultPrivacyLevel, allowedRendererHosts, capabilities } = config ?? {
    defaultPrivacyLevel: 'mask',
    allowedRendererHosts: ['*', ''],
    capabilities: [],
  };

  const bridge = {
    getCapabilities(): string {
      return JSON.stringify(capabilities);
    },
    getPrivacyLevel(): string {
      return defaultPrivacyLevel;
    },
    getAllowedWebViewHosts(): string {
      return JSON.stringify(allowedRendererHosts);
    },
    send(msg: string): void {
      if (config) {
        ipcRenderer.send(BRIDGE_CHANNEL, msg);
      }
    },
  };

  exposeInMainWorld('DatadogEventBridge', bridge);

  // A window can load any page, and `DatadogElectronBridge` reports the app's IPC channels: it is only exposed to the
  // allowed hosts, and only when the main process pairs the calls.
  if (config?.ipcResourcesEnabled && isAllowedRendererOrigin(location.origin, location.href, allowedRendererHosts)) {
    exposeInMainWorld(ELECTRON_BRIDGE, instrumentInvoke());
  }
}

function exposeInMainWorld(key: string, api: object): void {
  window[key] = api;

  try {
    contextBridge.exposeInMainWorld(key, api);
  } catch {
    // It throws when contextIsolation is disabled: the preload then shares the page's window, set above.
  }
}

/**
 * Reports the page's `invoke` calls to the listener, and announces each one to the main process, which gives the
 * handler call the same message id. Without a listener, calls go through untouched.
 */
function instrumentInvoke(): ElectronBridge {
  let listener: IpcCallListener | undefined;
  // The app's preload runs after this one and shares `ipcRenderer`, so it gets the wrapper, which doesn't use `this`:
  // an unbound `ipcRenderer.invoke`, as apps expose it through contextBridge, is reported too.
  const invoke = ipcRenderer.invoke.bind(ipcRenderer);
  // Read now too, so that a wrapper the app's preload puts on `send` neither blocks nor sees the announcements.
  const send = ipcRenderer.send.bind(ipcRenderer);

  ipcRenderer.invoke = (channel: string, ...args: unknown[]) => {
    // Kept for the end of the call: a listener that replaces it gets no end of a call it didn't see start.
    const notify = listener;
    if (!notify || typeof channel !== 'string') {
      return invoke(channel, ...args);
    }

    const messageId = generateUUID();
    try {
      notify({ phase: 'start', messageId, channel });
      const announcement: IpcCallAnnouncement = { messageId, channel };
      send(IPC_CALL_CHANNEL, announcement);
    } catch {
      // The call goes through unreported, and unannounced, so that its handler call gets a message id of its own.
      return invoke(channel, ...args);
    }

    return whenSettled(invoke(channel, ...args), (isError) => {
      try {
        notify({ phase: 'end', messageId, channel, isError });
      } catch {
        // A listener failure never changes the app's result.
      }
    });
  };

  return {
    setIpcCallListener(newListener) {
      listener = newListener;
    },
  };
}
