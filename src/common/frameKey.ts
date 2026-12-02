/** Identifies a renderer frame among the live ones, from the ids Electron gives with its IPC messages and events. */
export function toFrameKey(processId: number, frameId: number): string {
  return `${processId}:${frameId}`;
}
