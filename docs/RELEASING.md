# Releasing packages to npm

How packages get from `main` to npm using Trusted Publishing, without a stored npm token.

Merging a pull request to `main` starts the release. A pull request requires Commitlint and Biome ([`.github/workflows/pr.yml`](../.github/workflows/pr.yml)) and [SQL verification](../.github/workflows/sql-verification.yml); the Release workflow ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) then runs the release checks on the commit that landed (`bun run check` split over runners, the consumer smoke, npm names and the [fleet](FLEETS.md) container) and publishes only if they pass. A failing release check, or a failing publish job, upserts a GitHub issue labelled `ci-failure` and `agent-reported` (one per check, and one per failing turbo task for Static and the shards): it opens one, comments on the one already open, or reopens the one it closed, and the issue closes itself when the check passes again ([`scripts/release/check-issues.ts`](../scripts/release/check-issues.ts)). Those issues head the `/resolve-issues` queue; nothing is published until the checks pass. Manual dispatch and a run every six hours retry an interrupted publish, running the checks again first ([`scripts/release/`](../scripts/release/lib.ts)):

- **Which packages:** every published service with a releasable Conventional Commit since its last `<name>@<version>` git tag — in its own directory or in any private helper it bundles — every service that has never been released, and every service that depends at runtime on one of those (workspace deps are pinned exactly).
- **Which version:** `feat!` / `BREAKING CHANGE` → major, `feat` → minor, `fix` / `perf` / `revert` / `refactor` / `build` / `docs` → patch, dependency-only → patch. `test` / `ci` / `chore` / `style` never release a package on their own. First releases start at `0.1.0`.
- **How:** freeze one release plan → build and publish prerequisites (currently the shared runtime, `@crvouga/mockingbird-runtime`, and SQLite) → build and publish the remaining services across up to eight parallel matrix shards → reconcile missing GitHub Releases and retired packages once. Each runner builds only its assigned packages and their build dependencies, replaying main's Turborepo cache from the GitHub Actions cache. Publishing runs `bun pm pack` → `npm publish --provenance` via npm Trusted Publishing (OIDC) → push the `<name>@<version>` tag → GitHub Release with that package's notes. `pack:check`, portability, and the consumer smoke already ran as release checks in the same run.

Versions live in tags, so `package.json` keeps `0.0.0-development` and nothing is committed back to `main` (same model as semantic-release). Every step is idempotent — re-running a failed release job finishes it.

npm can take minutes to list a version it accepted, so a shard publishes its packages back to back and waits for npm to serve each one in the background before tagging it; a dependent still waits for every pin it needs. A version npm accepted earlier but no tag records (a run cut off between publish and tag) is tagged by the next run. A version that was published and then removed from npm can never be published again: the plan skips it and releases the next patch, so it never needs a human.

The plan artifact records the commit, versions, and notes before any job pushes tags. Every shard uses that same snapshot rather than recalculating versions as other jobs finish. Packages another release depends on publish first, in dependency order; leaf shards have no dependencies on each other. A failed prerequisite does not stop independent packages: shards verify every dependency pin on npm before publishing. A failed shard does not cancel the others, and reconciliation runs even after a publish failure or when there are no new versions.

OIDC cannot create a package that does not exist on npm yet. A maintainer runs `bun run release:seed` once with an interactive npm login; it first-publishes missing packages from `origin/main`, attaches `ci.yml` as each package's Trusted Publisher (`npm trust github`), and reconciles deprecations. The seed spaces bulk trust changes at npm's recommended interval and fails with the exact packages it could not configure; rerunning resumes safely. CI never receives or falls back to a long-lived npm token. Until the seed runs, a never-published package fails the release (as do its dependents), while every independent package still releases. See [docs/SECRETS.md](SECRETS.md).

A new public package is caught before anything publishes: the **npm names** release check (`bun run release:npm-names`) fails while any public package is missing from npm, which holds the release and opens an issue. Run it on the branch before merging to avoid that. A maintainer then runs `bun run release:seed -- --reserve` and re-runs the Release workflow. It publishes a code-free placeholder (`0.0.0-reserved`, dist-tag `reserved`) for each missing name and attaches the Trusted Publisher, so CI publishes the real first release (`0.1.0`) through OIDC. Versions come from git tags, so the placeholder never changes the release plan.

```bash
bun run release:plan                   # what the next push to main would release
bun run release:publish -- --dry-run   # plan + pack every tarball, no side effects
bun run release:seed                   # reconcile npm with origin/main using your npm login
bun run release:seed -- --reserve      # from a PR branch: claim new packages' npm names + attach trust
bun run release:npm-names              # fail if any public package is not on npm yet (PR gate)
bun run release:seed -- --trust-only   # repair existing packages' publishers; no build or publish
bun run release:seed -- --trust-only --refresh-rejected # refresh publishers rejected by the latest Release
bun run health                         # unified release, deployment, and infrastructure health
bun run health -- trusted-publisher --interactive # inspect settings requiring npm approval
bun run secrets:doctor                 # npm / Trusted Publishing / live parity status
```

The seed builds only the published packages (reusing the primary checkout's turbo cache) and publishes them back to back. Waiting for npm to list each version, attaching its publisher and tagging it happen in the background, and npm's 2FA prompts still come one at a time. A dependent is tagged only after every dependency released in the same run is visible on npm. Every progress line shows the elapsed time (`[+42.0s]`). Set `RELEASE_DEBUG=1` to also trace each registry request, visibility poll, npm command and wait for the prompt lock.

Only an npm auth failure (`ENEEDAUTH`, 401, 403, 404) is reported as a Trusted Publisher rejection. For existing packages rejected with `ENEEDAUTH`, use
`bun run release:seed -- --trust-only --refresh-rejected`. It reads the latest completed
failed Release on `main` and recreates matching publisher settings for the packages that
run explicitly rejected, even when their saved fields already look correct. Other publisher
connections on those packages are preserved. This also requires `gh` access to the repo;
a running release must finish first, and a successful latest release refreshes no settings.

The command uses your interactive npm login, checks the selected packages, and
reads the settings back to verify the repository, `ci.yml`, empty environment, and permission
to publish. It runs in the current checkout without creating a worktree, building, publishing,
tagging, or deprecating packages. Then retry Release. A green run with nothing to release does
not verify OIDC access: locally published versions are skipped by CI.

Without `--refresh-rejected`, `--trust-only` checks every published service and repairs
only configurations whose saved fields do not match the release policy.

The seed deprecates npm packages this repo no longer publishes: the former helper packages (`@crvouga/mockingbird`, `-core`, `-service`, `-sqlite`, `-openapi*`, `-http-codec`, `-commands`, `-model`, `-canonicalize`, `-parity`, `-adapter-*`, `-openbao`), now bundled into the services, and the archived `@crvouga/postgres-mem` / `@crvouga/sqlite-mem`, which continue here as `@crvouga/mockingbird-service-postgres` / `-sqlite`. OIDC only authenticates publish operations, so CI logs deprecations for the next local seed instead of managing package settings.

Local replica of the pull-request gate and the release checks: `bun run check:full`.
