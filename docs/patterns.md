# Development tools

```sh
npm run check:docs
node bin/refs.mjs --coverage
node bin/refs.mjs --diff main
```

A hidden code reference ties a claim to a source declaration. The docs check validates references and command names. Coverage checks user-facing names. The diff lists pages to review when their code changes. The docs tests check links, headings, code blocks, the plugin example and the run fields. <!-- code: bin/refs.mjs bin/commands.mjs tests/docs.test.ts -->

## Names

Use the verbs and naming rules in [STYLE.md](../STYLE.md#naming). Find references and preview a rename with the TypeScript language service. Positions count lines and columns from one. <!-- code: bin/style.mjs#verbs bin/lsp.ts -->

```sh
node bin/lsp.ts refs <file>:<line>:<col>
node bin/lsp.ts symbol <name>
node bin/lsp.ts rename <file>:<line>:<col> <newName> --dry
node bin/lsp.ts rename-symbol <name> <newName> --dry
```

## Checks

Install the commit hooks with `npm run hooks`. Run `npm run check:static` before a commit and `npm run check` once per branch before merge. The static check runs the example checks through `sh bin/precommit.sh`. <!-- code: package.json bin/precommit.sh bin/check.sh -->

In tests, `hostSandbox` supplies a checkout and `replaySession` supplies recorded harness events. Browser tests report a skip with a reason when Chrome or Chromium is unavailable. Studio renders the Markdown markers `<!-- unfinished -->` and `<!-- untested -->` as status pills. <!-- code: src/sandbox.ts#Sandbox src/session.ts#Session tests/doubles/sandbox.ts#hostSandbox tests/doubles/session.ts#replaySession tests/studio-controls.e2e.test.ts#startBrowser studio/src/Markdown.tsx#remarkStatus studio/src/Markdown.tsx#rehypeStatus -->

## Primitives map

The global Claude skill `primitives-map` reads this repo's `primitives.yaml` sidecars.
It generates and checks `primitives/primitives.json` and serves the viewer.
Run the [global commands](../AGENTS.md#primitives-map) after changing sidecars or mapped files.
