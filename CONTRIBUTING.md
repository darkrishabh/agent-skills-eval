# Contributing

Thanks for improving `agent-skills-eval`.

## Development

```sh
npm ci
npm test
```

Useful commands:

```sh
npm run build
npm run typecheck
npm pack --dry-run
```

## Pull Requests

Before opening a PR:

- Keep changes focused.
- Add or update tests for evaluator behavior, config parsing, CLI behavior, or artifact output.
- Run `npm test`.
- Include docs updates when public behavior changes.

## CodeQL setup for maintainers

The main ruleset requires CodeQL and the Node 18/20/22 CI checks. GitHub's
[default CodeQL setup](https://docs.github.com/en/code-security/concepts/code-scanning/setup-types)
does not scan pull requests from forks. The advanced workflow in
`.github/workflows/codeql.yml` supports ordinary `pull_request` events, including
forks, without checking untrusted code out in a `pull_request_target` job.

Advanced setup is active. The workflow runs without an opt-in variable so
required scans cannot silently skip on fork pull requests. Keep the CodeQL
rule enabled in the main ruleset, and keep the workflow enabled. To verify:

1. Run **CodeQL advanced** on main with `workflow_dispatch` and verify both
   language scans finish and upload their results.
2. Update older pull requests with the current main branch to pick up workflow
   changes and trigger their scans. Maintainers may need to approve workflows
   from first-time fork contributors.

A skipped **CodeQL advanced** job is not security-scan evidence. If a scan
fails or is missing, investigate and fix the workflow; do not remove the
required scan or use a bypass to merge.

## Release Process

Releases are published from GitHub releases through `.github/workflows/publish.yml`.

Maintainers should:

1. Update `CHANGELOG.md`.
2. Bump `package.json`.
3. Push to `main`.
4. Create a GitHub release tag.
5. Ensure `NPM_TOKEN` is configured in repository secrets.
