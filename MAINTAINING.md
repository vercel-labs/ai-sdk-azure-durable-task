# Maintaining

Notes for maintainers of `ai-sdk-azure-durable-task`. Development setup,
validation commands and the pull request checklist are in
[CONTRIBUTING.md](CONTRIBUTING.md).

## How releases happen

Releases are automated with [semantic-release](https://semantic-release.org).
Nobody bumps a version, creates a tag or runs `npm publish`: merging a pull
request into `main` is the release process.

Every push to `main` starts the
[Release workflow](.github/workflows/release.yml):

1. The `CI` job runs the same jobs as a pull request
   ([ci.yml](.github/workflows/ci.yml)).
2. Only if all of them pass, the `Release` job builds the package and runs
   semantic-release, which:
   1. finds the last release from the `v<version>` git tags and analyzes the
      commits since then;
   2. stops with `There are no relevant changes, so no new version is
      released.` if none of them calls for a release;
   3. otherwise pushes the tag for the next version, publishes the package to
      npm with a provenance attestation, and creates a
      [GitHub release](https://github.com/vercel-labs/ai-sdk-azure-durable-task/releases)
      with notes generated from the commits;
   4. comments on the pull requests and issues included in the release.

## Pull request titles decide the version

Squash merging is the only merge method enabled in the repository settings,
and the squash commit subject defaults to the pull request title.
semantic-release reads that subject according to the
[Angular commit message convention](https://github.com/angular/angular.js/blob/master/DEVELOPERS.md#-git-commit-guidelines):
`<type>(<optional scope>): <summary>`.

| Squash commit | Release |
| --- | --- |
| `fix: ...` or `perf: ...` | Patch |
| `feat: ...` | Minor |
| Any type with a `BREAKING CHANGE: ...` footer | Major |
| Anything else, such as `docs:`, `test:`, `ci:`, `chore:` or `refactor:` | None |

Check the commit message in the merge dialog before merging:

- A subject that does not follow the convention fails nothing. The commit is
  ignored: it triggers no release and is missing from the release notes,
  although its changes ship with the next release.
- Mark a breaking change with a footer line that starts with
  `BREAKING CHANGE: `, followed by what changed and how to migrate. Add it to
  the commit message in the merge dialog. A `!` after the type, as in
  `feat!: ...`, is not recognized and makes semantic-release ignore the commit.
- The commit message defaults to the messages of the pull request's commits.
  A `BREAKING CHANGE:` line in any of them triggers a major release, so delete
  it if the change is not breaking.

## Versions and release notes

- Git tags are the record of what was released. Never delete or move the tag
  of a published version: semantic-release would publish that version again.
- Without any release tag, semantic-release starts at `1.0.0`.
- `version` in `package.json` is not updated in the repository;
  semantic-release sets it only in the published tarball.
  `npm dist-tag ls ai-sdk-azure-durable-task` shows what is published.
- Release notes live in the GitHub releases. The release does not push
  commits, so [CHANGELOG.md](CHANGELOG.md) only changes through pull requests.

## npm publishing and provenance

The workflow publishes through
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers). No npm
token is stored in GitHub: the `Release` job has the `id-token: write`
permission, and npm exchanges the job's OIDC token for a short-lived publish
credential. npm also records a
[provenance attestation](https://docs.npmjs.com/generating-provenance-statements)
that links the published tarball to the commit and workflow run that built it.
`NPM_CONFIG_PROVENANCE: true` in the workflow makes a publish fail if npm
cannot generate that attestation.

npm needs a trusted publisher in the package settings on npmjs.com
(Settings, then Trusted publishing) with these values:

| Field | Value |
| --- | --- |
| Publisher | GitHub Actions |
| Organization or user | `vercel-labs` |
| Repository | `ai-sdk-azure-durable-task` |
| Workflow filename | `release.yml` |
| Environment name | Leave empty |
| Allowed actions | `npm publish` |

- npm does not validate these values when they are saved. A mistake shows up
  as an authentication error in the `Release` job.
- Trusted publishers are configured in the settings of an existing package, so
  the first version of the package has to be published by a maintainer with
  npm access. A new trusted publisher expires unless it publishes successfully
  within two days.
- Renaming `release.yml` or moving the release into another workflow requires
  a new trusted publisher.

## The `preview` dist-tag

Releases from `main` go to the `preview` dist-tag instead of `latest`. For
automated releases the dist-tag is the `channel` in
[.releaserc.json](.releaserc.json): semantic-release passes it to
`npm publish` explicitly and falls back to `latest` without it.
`publishConfig.tag` in `package.json` only covers a manual `npm publish`.
Changing the dist-tag, for example at General Availability, means changing
both, plus the `publishConfig` assertions in `scripts/check-package.ts` and
`scripts/qualify-artifact.ts`.

## When a release fails

- semantic-release opens or updates an issue titled "The automated release is
  failing" that lists the errors. Fix the cause, then re-run the failed job or
  merge the fix. The next successful release closes the issue.
- If the job failed after the tag was pushed but before the package reached
  npm, semantic-release treats that version as released. Delete the tag
  (`git push origin --delete v<version>`) and the GitHub release, if one was
  created, then re-run the job or let the next merge into `main` publish it.
- To undo a bad release, merge a fix or a revert as a `fix:` pull request,
  which publishes a new patch version, and
  [deprecate](https://docs.npmjs.com/cli/commands/npm-deprecate) the bad
  version if needed.

## Updating semantic-release

`release.yml` pins an exact semantic-release version in the
`npx semantic-release@<version>` command, so updates are deliberate. Before
changing it, check the
[release notes](https://github.com/semantic-release/semantic-release/releases)
for breaking changes and the required Node.js version. The job runs on the
latest Node.js LTS.
