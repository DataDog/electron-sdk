# IPC Resources

A renderer that calls `ipcRenderer.invoke` waits for the main process handler to answer. The SDK can report each
handler call as a RUM resource of type `message`, so that a slow or failing handler shows up in the main process view.
With `electronPlugin()`, a Browser SDK plugin (see [Renderer side](#renderer-side)), the page's call is reported too,
in the page's view, with the same `resource.message.id`, so that a call can be followed from the page to its handler.

> ⚗️ Experimental: the environment variable, the plugin and the reported fields may change.

## Enabling

Set `DD_ELECTRON_EXPERIMENTAL_IPC_RESOURCES_ENABLED=true` in the main process environment before the instrument entry
loads, for example at launch:

```bash
DD_ELECTRON_EXPERIMENTAL_IPC_RESOURCES_ENABLED=true electron .
```

The instrument entry reads it once, when it loads. Setting it in the main entry's own code is too late with the SDK's
bundler plugins, which load the instrument entry first, and in an ES module, whose imports run first. A packaged app can
set it in a small entry script that the bundler doesn't build, then load its main bundle with `require()` or a dynamic
`import()`.

Once enabled, every handler is wrapped from the moment the instrument entry loads, even before `init()`: an error
created before a handler's first `await` has one more SDK frame in its stack. In the pages loaded after `init()` whose
host `allowedRendererHosts` allows, the SDK's preload also wraps `ipcRenderer.invoke`, and calls the original untouched
until the plugin starts reporting. Without the variable, the SDK wraps neither.

### Renderer side

To also report the renderer's calls, add `electronPlugin()` to the `plugins` of `datadogRum.init()` in each page, with
the Browser SDK 7.13 or later: with an earlier version, the plugin logs a warning and reports nothing. The plugin is an
npm import, so the renderer code needs a bundler:

```ts
import { datadogRum } from '@datadog/browser-rum';
import { electronPlugin } from '@datadog/electron-sdk/renderer';

datadogRum.init({
  applicationId: '<DATADOG_APPLICATION_ID>',
  clientToken: '<DATADOG_CLIENT_TOKEN>',
  plugins: [electronPlugin()],
});
```

## What is reported

Each call to a handler registered with `handle` or `handleOnce` on `ipcMain`, `webContents.ipc` or `webFrameMain.ipc`
gives a resource with the channel in `resource.url` and the handler's duration. Its `resource.message` has an `id`,
`role: 'destination'`, `api: 'handle'`, and `is_error` (`true` when the handler throws or rejects). The main process
doesn't report the handler's error: Electron catches it and passes it to the renderer.

With the plugin, each `ipcRenderer.invoke` of the page gives a resource with the channel in `resource.url`, the time
until the call settles, and a `resource.message` with the same `id` as its handler call's, `role: 'source'`,
`api: 'invoke'`, and `is_error` (`true` when the call rejects). Neither side collects arguments or return values.

- **Volume:** a channel that a renderer polls adds one resource per call, or two with the plugin.
- **Filtering:** `beforeSendRum` gets these resources with `source: 'main'` or `source: 'renderer'` in its second
  argument. Return `false` to drop a channel's calls, or rename the channel in `resource.url`.
- **Channel names:** Datadog derives the URL facets from `resource.url`: `main:failing-handler` gets `url_scheme: main`
  and `url_path_group: failing-handler`, without its prefix. Group calls by `@resource.url`, and keep identifiers out
  of channel names, since the path group keeps them as they are (`user:get:42` gives `get:42`).
- **Extra IPC message:** before each call the plugin reports, the SDK's preload sends the call's id on
  `datadog:ipc-call`, which listeners of every IPC message, such as `webContents.on('ipc-message')`, also receive.
- **Pending calls:** a call that never settles, such as one whose handler never answers, keeps in the page's memory a
  small Browser SDK entry for each later IPC call or manual resource of the page, until the page unloads.

## Not reported

- Handler calls that start before `init()` resolves.
- Messages sent with `send`, `sendSync` or `postMessage`, and `ServiceWorkerMain.ipc` handlers.
- The renderer side of a call when its page loaded before the main process `init()` resolved (until it reloads), when
  `allowedRendererHosts` doesn't allow its host, or when the call starts before the page's Browser SDK starts. Its
  handler call then gets a `resource.message.id` of its own, as when the page doesn't use the plugin.
- The renderer side of a call still pending when its page unloads.
