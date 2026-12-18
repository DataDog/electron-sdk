# Electron compatibility tests

Run the maintained E2E and integration apps against the Electron versions in `config.json`.
The suite supports Linux, macOS, and Windows. Each run packages the current SDK checkout and prepares isolated
apps under `generated/<target>/`, leaving the source templates and their lockfiles unchanged.

```sh
yarn install --immutable
yarn test:compatibility:init electron-41
yarn test:compatibility electron-41
# On Linux without a display:
xvfb-run -a yarn test:compatibility electron-41
```

Preparation downloads and verifies Electron, installs each app, and packages the integration apps.
Integration apps are discovered from the directories under `e2e/integration/apps/`.
Tests check the actual Electron version at launch. Each integration app runs in development and
packaged modes, including a `plugin-copy` packaged variant where the bundler plugin copies runtime dependencies.
Preparation sets `DD_ELECTRON_COPY_RUNTIME_DEPENDENCIES` to `true` or `false` for each variant;
when unset, fixture builds use packager-owned copying. The test runner passes only
`DD_ELECTRON_COMPATIBILITY_TARGET`, from which fixtures derive their paths and expected version.
The existing `test:e2e` and `test:integration` commands still use their regular fixtures.

Every target also runs `electron-builder-vite-pnpm-plugin-copy`: the shared Vite app built with
`copyRuntimeDependencies: true` in an isolated pnpm installation with `hoist: false`. Preparation
installs the target's Electron version and SDK tarball. Its dependency store and launched output
are outside the checkout, so the repository's dependencies cannot mask missing runtime packages.

Pass normal Playwright options to select tests without preparing another target:

```sh
yarn test:compatibility electron-41 --project=e2e
yarn test:compatibility electron-41 --project=forge-vite-packaged --grep 'view event'
yarn test:compatibility electron-41 --project=electron-builder-vite-pnpm-plugin-copy
```

## CI

Compatibility tests run automatically after the regular checks pass on every push to the default branch
(`main`), including PR merges. Feature-branch pushes keep the regular checks without the compatibility matrix.

To run compatibility tests separately, start a web or scheduled pipeline with `COMPATIBILITY_TESTS=true`.
This skips the regular checks and generates Linux, macOS, and Windows jobs for every configured target.
The matrix covers stable Electron releases and a pinned prerelease, excluding nightlies.
Every compatibility job must pass.

Optional comma-separated filters limit the matrix:

- `DD_ELECTRON_COMPATIBILITY_ENVIRONMENTS=linux,macos,windows`
- `DD_ELECTRON_COMPATIBILITY_TARGETS=electron-41`

Generate the child pipeline locally with `yarn test:compatibility:ci:generate`.
Electron targets are defined in `config.json`; runner tags, images, and platform-specific jobs are
defined together in `scripts/lib/compatibilityCi.ts`.
The complete matrix contains 21 jobs: seven Electron targets on three platforms.
Linux uses the existing CI image with Xvfb. macOS uses the Sequoia ARM64 runner and a job-local npm
cache to avoid permissions on the runner's shared cache. Logs, Playwright results and target metadata
are uploaded even on failure. Shell pipelines use `pipefail` so logging cannot hide a failed command.

Windows jobs build and run a container on the shared `windows-v2:2022` runner. See the
[Windows guide](../../ci/windows/README.md) for local commands, dependencies, and diagnostics.
