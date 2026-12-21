/** Builds the isolated pnpm variant using the existing integration SDK tarball. */
import { preparePnpmIntegration } from './lib/pnpmIntegration.ts';
import { runMain } from './lib/executionUtils.ts';

runMain(preparePnpmIntegration);
