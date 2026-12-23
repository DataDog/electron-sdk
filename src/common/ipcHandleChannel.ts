import type { Duration, TimeStamp } from '@datadog/js-core/time';

export const IPC_HANDLE_CHANNEL = 'datadog:electron-sdk:ipc-handle';

/** A finished call to an instrumented IPC handler, published on {@link IPC_HANDLE_CHANNEL}. */
export interface IpcHandlerCall {
  channel: string;
  /** The message id its frame announced for the call, or a new one when it announced none. */
  messageId: string;
  startTime: TimeStamp;
  duration: Duration;
  isError: boolean;
}
