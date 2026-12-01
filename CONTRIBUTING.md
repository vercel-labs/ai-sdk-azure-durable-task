# Contributing

Contributions and suggestions are welcome in
[vercel-labs/ai-sdk-azure-durable-task](https://github.com/vercel-labs/ai-sdk-azure-durable-task).
Keep discussions respectful and focused on the project.
Do not report vulnerabilities in public issues or pull requests; see
[security reporting](README.md#security).

## Prerequisites

- Node.js **>=22.15.0** and npm; Node 22 and 24 are the CI targets.
- Docker for the DTS Emulator and optional PostgreSQL/Redis integration lanes.
- `npm ci` installs from the default public npm registry; no registry
  configuration is required.

## Development and validation

From the repository root:

```powershell
npm ci
npm run build
npm run typecheck
npm test
npm run check:package
npm run examples
npm audit
npm run qualify:artifact -- --ai-version=6.0.303
npm run qualify:artifact -- --ai-version=7.0.172
```

For live gRPC integration, start the emulator and run the explicit lane:

```powershell
docker run --rm -d --name ai-sdk-azure-durable-task-emulator -e DTS_USE_DYNAMIC_TASK_HUBS=true -p 127.0.0.1:18080:8080 mcr.microsoft.com/dts/dts-emulator:latest
$env:DTS_EMULATOR = "127.0.0.1:18080"
$env:DTS_TASKHUB = "vercel-ai"
npm run test:emulator
npm run examples:emulator
docker stop ai-sdk-azure-durable-task-emulator
```

Wait for the emulator to listen before running tests. Optional PostgreSQL/Redis
lanes require `DATABASE_URL` and `REDIS_URL`; never commit credentials. See
[development](docs/development.md) and [the hosting guide](docs/user-guide.md#reliable-streaming-and-nextjs-usechat).
Offline skips do not qualify an unavailable integration or hosted deployment.

For real Azure Managed DTS qualification, set `DTS_ENDPOINT` to the scheduler's
actual HTTPS endpoint and `DTS_TASKHUB` to an authorized hub, then run
`npm run test:dts`. Both builders use `DefaultAzureCredential`; a locally
signed-in developer can choose `DTS_CREDENTIAL=azure-cli`. The explicit lane
fails without hosted configuration and never falls back to the emulator.
See [hosted DTS](docs/Hosted-DTS.md) for complete coverage, RBAC and restricted
validation evidence.

After dependency updates, run `npm install` and commit the resulting
`package-lock.json`. `npm run check:package` validates the lockfile license
metadata, exact dependency pins and absence of app/driver dependencies, together with the import boundaries and the
tarball allowlist. `npm ci` installs the locked versions from the public registry.

## Pull request checklist

- Explain the change and link a related issue.
- Add or update tests and relevant documentation; preserve deterministic replay
  and public import boundaries.
- Record the exact validation commands and their results, including skips.
- Update [CHANGELOG.md](CHANGELOG.md) for user-visible changes.
- Describe breaking changes, retained-run compatibility and migration steps.
- Follow any contribution checks configured by the repository maintainers.
