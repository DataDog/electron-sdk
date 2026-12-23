# Datadog SDK for Electron

Collect and send Electron application data to Datadog.

The SDK runs in the main process, where it traces requests with `dd-trace-electron`, and receives the events of
renderer processes from the Datadog Browser SDK.

![Electron SDK architecture](https://raw.githubusercontent.com/DataDog/electron-sdk/main/docs/images/architecture.svg)

## Getting Started

See the [Datadog Electron Monitoring documentation][1] to set up the SDK in your application.

## Contributing

Pull requests are welcome. For more information, read the [Contributing Guide][2].

## License

[Apache License, v2.0][3]

[1]: https://docs.datadoghq.com/real_user_monitoring/application_monitoring/electron/
[2]: https://github.com/DataDog/electron-sdk/blob/main/CONTRIBUTING.md
[3]: https://github.com/DataDog/electron-sdk/blob/main/LICENSE
