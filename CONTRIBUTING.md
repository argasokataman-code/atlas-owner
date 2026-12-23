# Contributing

Read [AGENTS.md](AGENTS.md) first.
It lists the hard rules: zero deps, CLI-first, and PROTOCOL sync.

## 1. Run the checks

```bash
npm run ci
```

That runs the CLI smoke test, the documentation gates, the index check, the rules check, and the 66-mutation gate selftest.
CI (Continuous Integration) runs the same commands on Node 18, 20, 22, and 24.

## 2. Changing behavior

- Update `skill/SKILL.md`, `README.md`, and both PROTOCOL templates together.
- Bump the version in `package.json` (`npm version patch --no-git-tag-version`) and add a `CHANGELOG.md` entry.
- Sync the three copies of `atlas.mjs` after editing: repo, skill copy, and npm global.
- Restart opencode after plugin or MCP changes so the runtime loads the new code.

## 3. Reporting bugs

Use the issue templates and include `atlas --version`, `node --version`, and the exact command with its output.
