import type { ElectronApplication } from '@playwright/test';
import { test, expect, launchAppManually, createUserDataDir, cleanupUserDataDir } from '../lib/helpers';
import { isMainProcessEvent } from '../lib/intake';

test('emits a crash error event after a native crash', async ({ intake }) => {
  const userDataDir = await createUserDataDir();
  let activeApp: ElectronApplication | undefined;

  try {
    // Phase 1: Launch and crash
    const { electronApp: firstElectronApp, mainPage: firstMainPage } = await launchAppManually(intake, userDataDir);
    activeApp = firstElectronApp;
    await firstMainPage.flushTransport();
    const [{ body: mainContext }] = await intake.getEventsByType('execution_context', {
      predicate: isMainProcessEvent,
    });
    const sessionId = mainContext.session.id;

    const appClosed = firstElectronApp.waitForEvent('close');
    firstMainPage.crash();
    await appClosed;
    activeApp = undefined;
    intake.clear();

    // Phase 2: Relaunch and verify crash event
    const { electronApp: secondElectronApp, mainPage: secondMainPage } = await launchAppManually(intake, userDataDir);
    activeApp = secondElectronApp;
    await secondMainPage.flushTransport();
    // increase timeout to account for crash dump processing
    const errorEvents = await secondMainPage.whileFlushing(() =>
      intake.getEventsByType('error', { timeout: 15_000, predicate: (event) => event.body.error.is_crash === true })
    );
    expect(errorEvents).toHaveLength(1);

    const error = errorEvents[0].body;
    expect(error.session.id).toBe(sessionId);
    expect(error.error.is_crash).toBe(true);
    expect(error.error.source).toBe('source');
    expect(error.error.handling).toBe('unhandled');
    expect(error.error.category).toBe('Exception');
    expect(error.error.stack).toBeTruthy();
    expect(error.error.threads).toBeDefined();
    expect(error.error.binary_images).toBeDefined();
    expect(error.error.meta).toBeDefined();
  } finally {
    try {
      await activeApp?.close();
    } finally {
      await cleanupUserDataDir(userDataDir);
    }
  }
});

test('crash error event carries customer context and feature flags set before the crash', async ({ intake }) => {
  const userDataDir = await createUserDataDir();
  let activeApp: ElectronApplication | undefined;

  try {
    // Phase 1: Launch, set user/account context, then crash
    const { electronApp: firstElectronApp, mainPage: firstMainPage } = await launchAppManually(intake, userDataDir);
    activeApp = firstElectronApp;
    await firstMainPage.flushTransport();

    await firstMainPage.setUserInfo({ id: 'crash-user', name: 'Alice' });
    await firstMainPage.setAccountInfo({ id: 'crash-account', name: 'Acme Corp' });
    await firstMainPage.addFeatureFlagEvaluations({ new_search: true, checkout_variant: 'B' });
    await firstMainPage.flushTransport();

    const appClosed = firstElectronApp.waitForEvent('close');
    firstMainPage.crash();
    await appClosed;
    activeApp = undefined;
    intake.clear();

    // Phase 2: Relaunch and verify the crash event is enriched with the pre-crash context
    const { electronApp: secondElectronApp, mainPage: secondMainPage } = await launchAppManually(intake, userDataDir);
    activeApp = secondElectronApp;
    await secondMainPage.flushTransport();
    const errorEvents = await secondMainPage.whileFlushing(() =>
      intake.getEventsByType('error', { timeout: 15_000, predicate: (event) => event.body.error.is_crash === true })
    );
    const error = errorEvents[0].body;

    expect(error.error.is_crash).toBe(true);
    expect(error.usr).toMatchObject({ id: 'crash-user', name: 'Alice' });
    expect(error.account).toMatchObject({ id: 'crash-account', name: 'Acme Corp' });
    expect(error.feature_flags).toEqual({ new_search: true, checkout_variant: 'B' });

    await secondMainPage.generateManualError();
    await secondMainPage.flushTransport();
    const [currentError] = await intake.getEventsByType('error', { predicate: (event) => !event.body.error.is_crash });
    expect(currentError.body.feature_flags).toBeUndefined();
  } finally {
    try {
      await activeApp?.close();
    } finally {
      await cleanupUserDataDir(userDataDir);
    }
  }
});

interface ExecutionContext {
  id: string;
  type: 'main-process' | 'renderer-process';
}

test('crash error event carries the execution_context of the process that actually crashed, not the relaunched one', async ({
  intake,
}) => {
  const userDataDir = await createUserDataDir();
  let activeApp: ElectronApplication | undefined;

  try {
    // Phase 1: launch, capture its main-process execution_context id, then crash
    const { electronApp: firstElectronApp, mainPage: firstMainPage } = await launchAppManually(intake, userDataDir);
    activeApp = firstElectronApp;
    await firstMainPage.flushTransport();
    const firstMainEvent = (await intake.getEventsByType('execution_context')).find(
      (e) => (e.body.execution_context as ExecutionContext).type === 'main-process'
    );
    const firstMainExecutionContextId = (firstMainEvent!.body.execution_context as ExecutionContext).id;

    const appClosed = firstElectronApp.waitForEvent('close');
    firstMainPage.crash();
    await appClosed;
    activeApp = undefined;
    intake.clear();

    // Phase 2: relaunch (a new main-process execution context is generated) and verify the replayed
    // crash error still carries the FIRST run's execution_context, not the second run's
    const { electronApp: secondElectronApp, mainPage: secondMainPage } = await launchAppManually(intake, userDataDir);
    activeApp = secondElectronApp;
    await secondMainPage.flushTransport();

    const secondMainEvent = (await intake.getEventsByType('execution_context')).find(
      (e) => (e.body.execution_context as ExecutionContext).type === 'main-process'
    );
    expect((secondMainEvent!.body.execution_context as ExecutionContext).id).not.toBe(firstMainExecutionContextId);

    // increase timeout to account for crash dump processing
    const errorEvents = await secondMainPage.whileFlushing(() =>
      intake.getEventsByType('error', { timeout: 15_000, predicate: (event) => event.body.error.is_crash === true })
    );
    expect(errorEvents).toHaveLength(1);

    const error = errorEvents[0].body;
    const errorExecutionContext = (error as unknown as { execution_context?: ExecutionContext }).execution_context;
    expect(error.error.is_crash).toBe(true);
    expect(errorExecutionContext).toBeDefined();
    expect(errorExecutionContext!.type).toBe('main-process');
    expect(errorExecutionContext!.id).toBe(firstMainExecutionContextId);
  } finally {
    try {
      await activeApp?.close();
    } finally {
      await cleanupUserDataDir(userDataDir);
    }
  }
});
