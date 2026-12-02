import { SKIPPED } from '@datadog/js-core/assembly';
import { ELECTRON_BRIDGE, type ElectronBridge, type IpcCallListener } from '../common';
import type { RawRumMessageResource } from '../domain/rum/types';
import { display } from '../tools/display';

declare const window: Record<string, unknown>;

/** The part of the Browser SDK's `RumPublicApi` the plugin uses. */
interface ElectronPluginPublicApi {
  version: string;
  startResource(url: string, options: { resourceKey: string }): void;
  stopResource(url: string, options: { resourceKey: string }): void;
}

/** A Browser SDK plugin, to add to the `plugins` of `datadogRum.init()`. */
interface ElectronPlugin {
  name: string;
  onInit(options: {
    publicApi: ElectronPluginPublicApi;
    /**
     * Absent before Browser SDK 7.13. Typed loosely, so that the plugin fits the `RumPlugin` type of each Browser SDK
     * from 7.13: their event types differ, and those before 7.19 have no `message` resource type.
     */
    registerAssembleEventHook?: (callback: never) => unknown;
  }): void;
  onRumStart(): void;
}

interface SourceMessageAttributes {
  type: 'resource';
  resource: Pick<RawRumMessageResource['resource'], 'type' | 'message'>;
}

type RegisterAssembleEventHook = (
  callback: (params: { eventType: string }) => SourceMessageAttributes | SKIPPED
) => unknown;

/**
 * Reports each `ipcRenderer.invoke` of the page as a RUM resource of type `message`, with the same
 * `resource.message.id` as the main process handler call it triggers. Needs
 * `DD_ELECTRON_EXPERIMENTAL_IPC_RESOURCES_ENABLED=true` in the main process, a page loaded after the main process
 * `init()` whose host `allowedRendererHosts` allows, and the Browser SDK 7.13 or later. Otherwise it reports nothing,
 * and warns with an older Browser SDK.
 *
 * @experimental This API is in preview and may change in future releases.
 * @see https://github.com/DataDog/electron-sdk/blob/main/docs/IPC_RESOURCES.md
 * @example
 * ```ts
 * import { datadogRum } from '@datadog/browser-rum';
 * import { electronPlugin } from '@datadog/electron-sdk/renderer';
 *
 * datadogRum.init({
 *   applicationId: '<DATADOG_APPLICATION_ID>',
 *   clientToken: '<DATADOG_CLIENT_TOKEN>',
 *   plugins: [electronPlugin()],
 * });
 * ```
 */
export function electronPlugin(): ElectronPlugin {
  let startReporting: (() => void) | undefined;

  return {
    name: 'electron',
    onInit({ publicApi, registerAssembleEventHook }) {
      // Absent outside Electron, and in the pages the preload doesn't expose it to (see src/preload/bridge.ts).
      const bridge = window[ELECTRON_BRIDGE] as ElectronBridge | undefined;
      if (!bridge) {
        return;
      }
      if (!registerAssembleEventHook) {
        display.warn(
          `electronPlugin() needs the Browser SDK 7.13 or later, and this page runs ${publicApi.version}: its ` +
            '`ipcRenderer.invoke` calls are not reported.'
        );
        return;
      }

      let stoppingCallAttributes: SourceMessageAttributes | undefined;
      // A manual resource is assembled while `stopResource` runs, so only the call being stopped gets the attributes.
      (registerAssembleEventHook as RegisterAssembleEventHook)(({ eventType }) =>
        eventType === 'resource' && stoppingCallAttributes ? stoppingCallAttributes : SKIPPED
      );

      const reportCall: IpcCallListener = (event) => {
        // A key per call: a manual resource is keyed by its URL by default, starting a key again drops what it
        // tracks, and calls on a channel overlap. A phase that a newer preload adds is ignored.
        switch (event.phase) {
          case 'start':
            publicApi.startResource(event.channel, { resourceKey: event.messageId });
            break;
          case 'end':
            stoppingCallAttributes = {
              type: 'resource',
              resource: {
                type: 'message',
                message: { id: event.messageId, role: 'source', api: 'invoke', is_error: event.isError },
              },
            };
            publicApi.stopResource(event.channel, { resourceKey: event.messageId });
            stoppingCallAttributes = undefined;
            break;
        }
      };
      // Set once RUM starts: before, the Browser SDK buffers `stopResource` and assembles the resource after the
      // plugin's call returns, when the hook no longer sees its attributes.
      startReporting = () => bridge.setIpcCallListener(reportCall);
    },
    onRumStart() {
      startReporting?.();
    },
  };
}
