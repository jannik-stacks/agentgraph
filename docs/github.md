# GitHub tracker

```sh
node src/plugins/github/setup-app.ts --org acme
```

Run setup from a clone. Omit `--org` for a personal account. Open the printed URL, create the App and install it on the repositories to serve. Setup writes `app.env` under `~/.config/agentgraph/<slug>/`. Use `--name`, `--dir` and `--port` to change the name, credentials root and setup port. <!-- code: src/plugins/github/setup-app.ts#setupApp -->

The App requests write access to contents, issues and pull requests. It requests read access to metadata, checks and statuses. [Run starts](workflows.md#run-starts) describes the events the tracker supplies. <!-- code: src/plugins/github/setup-app.ts#makeGithubAppSetupManifest src/plugins/github.ts#makeGithub -->

## The key

```sh
npm run with-key -- <slug> loop --instance live --data ~/agentgraph-data
```

Set `AGENTGRAPH_APP_ENV` to the generated `app.env` in the instance env file or in the shell. An in-process tracker uses the instance value first. Instances sharing a webhook listener use the same App and signing secret. A container runs with its own `container.environment` and needs access to its App file. On macOS, the wrapper reads the App key from the login Keychain and provides it on file descriptor 3. Use `npm run keychain-import -- <slug>` to import an existing key. With a file key, supply `AGENTGRAPH_APP_ID` and `AGENTGRAPH_APP_KEY_FILE` directly or through `app.env`. <!-- code: src/plugins/github/setup-app.ts#saveKeyInKeychain infra/github/with-key.sh infra/github/keychain-import.sh src/plugins/github.ts#readOwnEnv -->

## Webhooks

```sh
node src/plugins/github/setup-app.ts --webhook-url https://example.com/github
```

```ts
github({ listen: { port: 5188, host: '0.0.0.0' } });
```

Set `listen` in the host config. The setup command prints `plugins.github.listen`, which the graph loader rejects. The [VPS config](../examples/deploy/vps/agentgraph.config.ts) uses the address above inside its container. The default listener address is loopback. Without a listener the tracker polls every `AGENTGRAPH_EVERY` minutes. A webhook requests an earlier API read. The tracker gets the events and their trust from that read. Webhook requests can advance a poll once per minute per instance. Every events read, from the poll or a full scan, holds back an issue's events while its newest trusted event is younger than `debounce`, 30 seconds unless `github({ debounce: '2 minutes' })` sets another duration. A pull request the tracker opened counts with its issue. The tracker keeps held events in its plugin folder and returns them once the issue is quiet. <!-- code: src/plugins/github/setup-app.ts#setupApp src/plugin.ts#readPlugins src/plugins/github.ts#github src/plugins/poll.ts#pickReadyEvents src/plugins/poll.ts#pollEvery -->

Setup accepts HTTPS and rejects the public smee.io relay. It subscribes to issues, issue comments, pull requests, reviews, review comments and pushes. It saves the returned secret in `webhook-secret` and records `AGENTGRAPH_APP_WEBHOOK_SECRET_FILE` in `app.env`. The listener runs in the plugin's process. It opens on the first non-empty `instances.changed` and closes on `[]`. It reads `AGENTGRAPH_APP_ID`, `AGENTGRAPH_APP_KEY` and `AGENTGRAPH_APP_WEBHOOK_SECRET`. A missing credential or a bind error fails the hook, and the engine logs it. <!-- code: src/plugins/github/setup-app.ts#setupApp src/plugins/github/setup-app.ts#whyRefusedWebhookUrl src/plugins/github.ts#github -->

`POST /github` verifies the HMAC-SHA256 signature against the raw body. A valid delivery receives 202. The listener ignores its own App and repositories outside the loop. It sends 401 for a bad signature and 413 above 1 MiB. `GET /health` returns 200. The server limits connections to 32 and uses a ten-second request timeout. <!-- code: src/plugins/webhook.ts#startGithubWebhook -->

## Run records

Status updates look up the run's branch directly and read issue and pull summaries while a run works or waits for a person. Questions and ended runs still read their histories. A run waiting for review with a linked pull request gets `agent:needs-review`, or the configured name for `needs-review`. <!-- code: src/plugins/status.ts#readIssueWithPull src/plugins/status.ts#findIssueStatus src/plugins/github.ts#makeGithub -->

Startup label discovery allows 30 seconds for each search page and each issue history, with four histories read at once. Completed histories stay cached if another history fails. Empty or malformed successful GET responses retry once; writes are not replayed on a malformed response. <!-- code: src/plugins/github.ts#makeGithub src/plugins/github.ts#requester -->

The status block at the top of an issue body holds the run checkpoints of that issue in a hidden comment, also when the header text shows on its pull request. The tracker seals them with an HMAC keyed by the App key over the repository id, the issue number and the checkpoints. On instance start the plugin reads the open issues and gives the engine back only checkpoints whose seal matches and whose subject is the issue they were found on, so an edited body or a block copied to another issue or repository restores nothing. When the issue carries the `agent:done` or `agent:stopped` label, only ended checkpoints come back. A header write without checkpoints keeps the stored block, so a pull request that hosts its own run keeps its checkpoints when it shows another run's header. The label check uses the default status names; with custom `status` names it does not apply. When both the label and the last header write of a run failed, an older block can still resume that run. After a key rotation the old checkpoints do not match and are ignored. A body edit that GitHub refuses with 422 skips that one update; a 403 stops further header writes to that issue. <!-- code: src/plugins/github.ts#makeGithub -->

## Project boards

Set `AGENTGRAPH_PROJECT_TOKEN` or log in with `gh`. Column reads require `read:project` scope. Field writes require `project`. Use `gh auth refresh -s read:project` or `gh auth refresh -s project` to grant it. <!-- code: src/plugins/github.ts#readProjectToken src/plugins/github.ts#makeGithub -->

## Working from a fork

```sh
AGENTGRAPH_REPO=acme/mono AGENTGRAPH_FORK=me/mono agi loop --instance live
```

To work on a repository the App is not installed on, install an App on your fork only, point `AGENTGRAPH_APP_ENV` at that App's id and key, and set `AGENTGRAPH_FORK` to the fork as `owner/name` in the instance env file. `AGENTGRAPH_REPO` stays the upstream repository. The engine reads issues, comments and pull requests upstream with your user token: `AGENTGRAPH_PROJECT_TOKEN` from the instance env file, else `gh auth token`. Set the token in each instance whose account differs from the `gh` login. A classic token needs `public_repo` scope, or `repo` for a private upstream. Without a webhook from upstream, the tracker polls. <!-- code: src/plugins/github.ts#github src/plugins/github.ts#readProjectToken -->

Upstream is read only: issues, comments, pull requests and the base branch are read, and nothing is written there. The fork gets every write, as the App's installation on the fork: the App pushes `agentgraph/` branches to it and each pull request opens there as a draft. References to upstream issues in the pull request's title and body (`#7`, `acme/mono#7`, issue and pull request links) become code spans such as `` `acme/mono#7` ``, so GitHub adds no cross-reference upstream. You open the upstream pull request from the fork's branch by hand. A request that would write upstream fails before it is sent. Checkouts fetch base branches and tags from upstream and `agentgraph/` branches from the fork with that user token, so it must also read the fork. GitHub limits a fine-grained token to one resource owner and does not support contributing to a public repository where the user is not a member. For a third-party public upstream, a dedicated contributor's classic token with `public_repo` scope can cover both repositories, subject to the upstream's token policy. Check the [GitHub token limitations](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) and the actor's access before starting. `agi show` checks the App installation on the fork. <!-- code: src/plugins/github.ts#makeGithub src/plugins/git.ts#openMirror -->

Run records, traces and checkpoints remain in the instance's local data directory. Fork mode does not publish them to the fork, does not write checkpoint headers upstream, and does not read checkpoints from upstream. Preserve the local data directory for a restart. <!-- code: src/plugins/github.ts#makeGithub -->

Upstream gets no writes. Comments, questions, reactions, labels and project fields are not sent, and the trace says so. A question still waits: read it in `agi show` or the studio and answer with a comment upstream. Merges and new issues are refused. Status labels and status headers are not written. <!-- code: src/plugins/github.ts#makeGithub -->

Your own comments are trusted when `AGENTGRAPH_TRUST` is unset or lists you, without a permission check upstream. Anyone else still needs write access upstream. A person whose permission your token may not read stays untrusted. Commits on the fork's branches are never trusted events, since their author is only an email. Leave `stacks` off: a stacked pull request needs its base branch upstream. <!-- code: src/plugins/github.ts#makeGithub -->

<a name="start-the-engine"></a>

## Engine startup

```sh
agi loop --instance live --data ~/agentgraph-data
agi show --instance live --data ~/agentgraph-data
```

Set the repository and checkout in the [instance record](runs.md#instanceyaml). Supply the App and model credentials in its env file. `show` reports other repositories the installation can reach. [Hosting recipes](hosting.md). <!-- code: src/settings.ts#InstanceFile src/plugins/github.ts#readInstallationReach -->
