# Contributing

Issues and pull requests are welcome.

1. Use Node 24+ on Linux. Install with `npm ci --legacy-peer-deps`.
2. Before opening a PR run `npm run typecheck && npm run build && npm test`. The default suite is offline and never calls a real provider.
3. Keep changes focused and add a regression test for behaviour changes. UI strings are Turkish; keep new strings consistent with the existing dictionaries.
4. Do not commit secrets, provider session data, local databases, screenshots of private projects or machine-specific paths.
5. Security-relevant changes (sandbox, scope rules, panel auth) need tests that show the guard still fails closed; see [docs/provider-sandbox.md](docs/provider-sandbox.md) and [docs/safe-scope-patterns.md](docs/safe-scope-patterns.md).

Report vulnerabilities privately through GitHub's "Report a vulnerability" feature on the repository rather than in a public issue.
