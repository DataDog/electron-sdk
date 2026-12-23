# Development Guide

Development workflow, build configuration, and dependencies.

## Getting Started

After cloning, run the one-time setup script:

```sh
yarn repo:init
```

This initializes the git submodule, installs playground and e2e app dependencies, and builds the SDK.

## Development Workflow

### Manual Checks

Run tools with `yarn <command>` or from `node_modules/.bin`, never `npx`. Run appropriate tests based on your changes:

- **Format & tint**: `yarn lint-staged` - Format and lint only staged files
- **Type check**: `yarn typecheck` - Verify TypeScript types
- **Build**: `yarn build` - Verify the SDK builds correctly
- **Unit tests**: `yarn test:unit` - For SDK code changes
- **E2E tests**: `yarn test:e2e:init && yarn test:e2e` - For integration testing

### Git Hooks

The project uses [husky](https://typicode.github.io/husky/) and [lint-staged](https://github.com/lint-staged/lint-staged) for git hooks:

- **pre-commit**: Runs `yarn lint-staged` to format and lint only staged files

Git hooks are installed automatically when running `yarn install` via the `prepare` script.

## Build System

### Dual Output (Rollup)

The SDK builds both CommonJS and ES modules for maximum compatibility:

- **CJS**: `dist/index.cjs` - For Node.js and Electron main process
- **ESM**: `dist/index.mjs` - For modern bundlers
- **Types**: `dist/index.d.ts` - Single TypeScript definition file

### Build-Time Constants

`@rollup/plugin-replace` injects constants at build time. They are declared in `src/globals.d.ts` and replaced with actual values during the Rollup build.

- **`__SDK_VERSION__`** — SDK version from `package.json`, used in telemetry events and RUM `ddtags`.

For unit tests, these constants are defined via Vitest's `define` option in `vitest.config.mjs`.

## Commit messages and Pull Request titles

Messages should be concise but explanatory. We are using a convention inspired by [gitmoji][1], to
label our Commit messages and Pull Request titles. The changelog is generated from them: user-facing emojis get their
own release notes section, internal ones are listed under Internal.

### User-facing changes

- 💥 **Breaking change** - Breaking API changes
- ✨ **New feature** - New public API, behavior, event, property
- 🐛 **Bug fix** - Fix bugs, regressions, crashes
- ⚡️ **Performance** - Improve performance, reduce bundle size
- 📝 **Documentation** - User-facing documentation
- 🔒 **Security** - Fix security issues

### Internal changes

- ⚗️ **Experimental** - New feature behind a feature flag, not announced yet
- 👷 **Build/CI** - Dependencies, tooling, deployment, CI config
- ♻️ **Refactor** - Code restructuring, architectural changes
- 🎨 **Code structure** - Improve code structure, formatting
- ✅ **Tests** - Add/fix/improve tests
- 🔧 **Configuration** - Config files, project setup
- 🔥 **Removal** - Remove code, features, deprecated items
- 👌 **Code review** - Address code review feedback
- 🚨 **Linting** - Add/fix linter rules
- 🧹 **Cleanup** - Minor cleanup, housekeeping
- 🔊 **Logging** - Add/modify debug logs, telemetry

## Dependency Management

### Adding Dependencies

When adding a new dependency, you must update `LICENSE-3rdparty.csv`.

`LICENSE-3rdparty.csv` tracks four categories of dependencies:

| Component   | Scope                                                                  |
| ----------- | ---------------------------------------------------------------------- |
| `npm-prod`  | NPM production deps (`dependencies` in any `package.json`)             |
| `npm-dev`   | NPM dev deps (`devDependencies` in any `package.json`)                 |
| `rust-prod` | Rust crates compiled into the distributed WASM binary (non-dev deps)   |
| `rust-dev`  | Rust crates used only during minidump-processor development (dev-deps) |

**Section order** (must be respected):

1. `npm-prod`
2. `rust-prod`
3. `npm-dev`
4. `rust-dev`

**Rules for all:**

1. Format: `Component,Origin,License,Copyright`
2. Do not include version numbers — list package name only
3. Maintain alphabetical order by package name within each component group
4. Fetch license info from the crate/package repository

**Validation:** Run `node scripts/check-licenses.ts` to verify both NPM and Rust entries are in sync.

### Bundled vs runtime dependencies

This SDK is fully bundled: Rollup inlines all packages not listed in `external` (`rollup.config.mjs`).
Currently `external` contains only `['electron']`.

- **`devDependencies`**: use for packages inlined by Rollup — consumers don't need to install them (e.g. `@datadog/browser-core`).
- **`dependencies` + add to `external`**: only for packages that must remain a shared singleton at runtime (e.g. `electron`).

### License Information Sources

- NPM: check package repository's LICENSE or `package.json`
- Rust crates: check `Cargo.toml` license field or repo LICENSE file; `cargo metadata` reports the license field for registered crates

### GitHub Actions

GitHub Actions must be pinned to a **full commit SHA** (DataDog enterprise policy). Use the version tag as a comment for readability:

```yaml
uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
```

To find the SHA for a given version, check the action's GitHub releases page or run:

```bash
git ls-remote --tags https://github.com/actions/checkout | grep 'v4\.'
```

### Updating Dependencies

Git dependencies must be listed in `.yarnrc.yml` under `approvedGitRepositories` so lockfile maintenance can fetch them.

Always use latest stable versions for new dependencies. Check with:

```bash
npm view <package>@latest version
```

### Node versions

Code runs on different Node versions depending on where it runs, so each setting follows its own reference. Each
Electron release bundles a Node version, listed on [releases.electronjs.org](https://releases.electronjs.org).

| Setting                                                         | Follows                                                                         | Today |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----- |
| Dev and CI Node (`volta.node`, `Dockerfile`, Windows CI script) | Node major bundled in the pinned `electron` (root dev dependency), latest patch | 24    |
| Root `@types/node` (SDK sources)                                | Node bundled in the oldest supported Electron (peer range)                      | 22.20 |
| `@types/node` in `playground/` and integration apps             | Node bundled in that app's `electron` version                                   | 24    |

- **Dev and CI Node** runs the tooling, the unit tests and the release workflow (`publish.yml` reads `volta.node`):
  staying on Electron's Node major keeps unit tests close to production, while the latest patch keeps security fixes
  that Electron's bundled Node may not have yet. Matching Electron's exact patch would not add API safety, which the
  root `@types/node` provides. Use an LTS release: odd majors only get a few months of support, and tools such as
  `node-gyp` exclude them.
- **Root `@types/node`** decides which Node APIs the SDK sources can use. The SDK runs on every supported Electron, so
  the types match the oldest one: a newer version would let TypeScript accept APIs missing for some customers.
- **Apps' `@types/node`** decides which Node APIs an app can use, and each app runs on one Electron version.

**When to bump the major version:**

- Dev and CI Node: when the pinned `electron` bundles a new Node major, or when the current major nears its end of
  life.
- Root `@types/node`: when the `electron` peer range drops the oldest supported version.
- Apps' `@types/node`: when the app's `electron` bundles a new Node major.

Renovate only proposes versions within these limits (`allowedVersions` in `renovate.json`): bumping a major means
updating this table and the matching `allowedVersions` together.

**Updating the dev and CI Node:** Renovate opens a dedicated "node runtime" PR that bumps `volta.node`, the `Dockerfile`
and `ci/windows/install-tools.ps1`. The `Dockerfile` builds from the internal mirror
(`registry.ddbuild.io/images/mirror/node`) because CI runners cannot pull from Docker Hub. `check-node-version` checks
that `volta.node`, the `Dockerfile`, the Windows script and the CI image match. Two steps stay manual on that branch:

1. `check-node-version` fails until the CI image matches: run the manual `build-container-image` GitLab job, then set
   `CI_IMAGE` in `.gitlab-ci.yml` to the image it built.
2. Set `$expectedHash` in `ci/windows/install-tools.ps1` to the `node-v<version>-win-x64.zip` checksum from
   `https://nodejs.org/dist/v<version>/SHASUMS256.txt`. Windows jobs only run in the compatibility pipeline, after
   merge, so a wrong hash would only show up there.

## RUM Events Schema Management

Types auto-generated from [rum-events-format](https://github.com/DataDog/rum-events-format) submodule → `src/domain/rum/types/` (committed):

- `rendererRumEvent.types.ts` (`RumEvent`) from the browser schema, for renderer-originated events.
- `mainRumEvent.types.ts` (`MainRumEvent`) from the electron schema, for main-process-originated events.

```bash
yarn json-schemas:sync      # Update submodule + regenerate types
yarn json-schemas:generate  # Regenerate types only
```

**Fork dependency**: Uses `bcaudan/json-schema-to-typescript#bcaudan/add-readonly-support` (v11.0.1) for `readonly` modifier support. Built lazily when generating types (not during `yarn install`) to avoid CI rate limiting.

⚠️ Never edit `rendererRumEvent.types.ts` or `mainRumEvent.types.ts` manually — they're regenerated from the schemas above. Other files in `src/domain/rum/types/` (e.g. `rawRumData.types.ts`, the raw payload shapes main-process collectors build) are hand-maintained and must be updated manually when a collector's payload changes.

## Releasing

### Prerequisites

- [`gh` CLI](https://cli.github.com/) installed and authenticated (`gh auth login`)
- `$EDITOR` environment variable set (e.g. `export EDITOR=vim` in your shell profile)
- npm Trusted Publisher configured on npmjs.com
- Maintain permission on the GitHub repository (required to push tags)

### Release flow

#### 1. Prepare the release (run locally)

```sh
yarn release
```

The script will:

1. Validate prerequisites (`$EDITOR`, `gh` auth, clean working tree)
2. Sync with main and install latest deps
3. Prompt you to choose a version bump (patch / minor / major / custom)
4. Generate a changelog draft and open it in `$EDITOR` for review
5. Create a `release/vX.Y.Z` branch, commit, push, and create an annotated tag `vX.Y.Z`
6. Open a GitHub PR

**Dry-run mode** (validates all checks and previews changelog without git changes):

```sh
yarn release --dry-run
```

#### 2. Review and merge the PR

- Review the generated changelog in the PR
- Edit `CHANGELOG.md` if needed (push commits directly to the release branch)

> **⚠️ Warning:** The release tag is created **before** the PR is merged. If you push fixup commits to the release branch, you **must** move the tag to the latest commit before merging — otherwise those commits will be excluded from the published release:
>
> ```sh
> git tag -a -f vX.Y.Z -m "vX.Y.Z"
> git push -f origin vX.Y.Z
> ```

Merge the PR when ready.

#### 3. Trigger the publish workflow

A Slack message in `#rum-electron-sdk-ops` is sent when the tag is pushed in step 1. It includes a link to the GitHub Actions publish workflow and reminds you to review and merge the PR first.

Open the workflow link, click **Run workflow**, and select the tag `vX.Y.Z` in the ref dropdown.

> **Dry-run option:** Enable the `dry_run` toggle to run the full pipeline (build, validate, extract changelog) without publishing to npm or creating a GitHub release. Useful to validate the pipeline before the real publish.

[1]: https://gitmoji.carloscuesta.me/
