import type { RumInitConfiguration } from '@datadog/browser-rum';

declare global {
  interface Window {
    e2eConfig?: {
      rumBrowserSdk: RumInitConfiguration;
      electronPluginEnabled: boolean;
    };
    electronAPI: {
      generateTelemetryErrors: (count: number) => Promise<void>;
      stopSession: () => Promise<void>;
      getSessionId: () => Promise<string | undefined>;
      generateUncaughtException: () => Promise<void>;
      generateUnhandledRejection: () => Promise<void>;
      generateManualError: (startTime?: number, context?: Record<string, string>) => Promise<void>;
      crash: () => Promise<void>;
      ping: () => Promise<string>;
      openBridgeFileWindow: () => Promise<void>;
      openBridgeFileWindowNoIsolation: () => Promise<void>;
      openBridgeHttpWindow: () => Promise<void>;
      openBridgeAppProtocolWindow: () => Promise<void>;
    };
  }
}

export {};
