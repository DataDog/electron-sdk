/** Global name of the {@link ElectronBridge} the preload exposes to pages. */
export const ELECTRON_BRIDGE = 'DatadogElectronBridge';

/**
 * Sent by the preload on `IPC_CALL_CHANNEL` just before a renderer `invoke`, so that the main process gives the
 * handler call the message id of the renderer's resource.
 */
export interface IpcCallAnnouncement {
  messageId: string;
  channel: string;
}

/** A renderer `invoke`, as the preload reports it to the page. */
export type IpcCallEvent =
  | { phase: 'start'; messageId: string; channel: string }
  | { phase: 'end'; messageId: string; channel: string; isError: boolean };

export type IpcCallListener = (event: IpcCallEvent) => void;

/**
 * Exposed by the preload, when IPC resources are enabled, to the pages loaded after `init()` whose host
 * `allowedRendererHosts` allows. A page's bundle and the app's preload can come from different SDK versions, so it
 * only changes additively.
 */
export interface ElectronBridge {
  /** Reports each `invoke` of the page to `listener`, which replaces the previous one. */
  setIpcCallListener(listener: IpcCallListener): void;
}
