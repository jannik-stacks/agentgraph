# GitHub tracker

```sh
node bin/setup-app.ts --org acme
```

Run setup from a clone. Omit `--org` for a personal account. Open the printed URL, create the App and install it on the repositories to serve. Setup writes `app.env` under `~/.config/agentgraph/<slug>/`. Use `--name`, `--dir` and `--port` to change the name, credentials root and setup port. <!-- code: bin/setup-app.ts#setupApp -->

The App requests write access to contents, issues and pull requests. It requests read access to metadata, checks and statuses. [Run starts](workflows.md#run-starts) describes the events the tracker supplies. <!-- code: bin/setup-app.ts#makeGithubAppSetupManifest src/plugins/github.ts#githubTracker -->

## The key

```sh
npm run with-key -- <slug> loop --instance live --data ~/agentgraph-data
```

Set `AGENTGRAPH_APP_ENV` to the generated `app.env` in the instance environment. On macOS, the wrapper reads the App key from the login Keychain and provides it on file descriptor 3. Use `npm run keychain-import -- <slug>` to import an existing key. With a file key, supply `AGENTGRAPH_APP_ID` and `AGENTGRAPH_APP_KEY_FILE` directly or through `app.env`. <!-- code: bin/setup-app.ts#saveKeyInKeychain infra/github/with-key.sh infra/github/keychain-import.sh src/main.ts#readEngineEnv -->

## Webhooks

```sh
node bin/setup-app.ts --webhook-url https://example.com/github
```

```ts
github({ listen: { port: 5188, host: '0.0.0.0' } })
```

Set `listen` in the host config. The setup command prints `plugins.github.listen`, which the graph loader rejects. The [VPS config](../examples/deploy/vps/agentgraph.config.ts) uses the address above inside its container. The default listener address is loopback. Without a listener the tracker polls every `AGENTGRAPH_EVERY` minutes. A webhook requests an earlier API read. The tracker gets the events and their trust from that read. Webhook requests can advance a poll once per minute per instance. <!-- code: bin/setup-app.ts#setupApp src/plugin.ts#readPlugins src/plugins/github.ts#github src/plugins/poll.ts#pollEvery -->

Setup accepts HTTPS and rejects the public smee.io relay. It subscribes to issues, issue comments, pull requests, reviews, review comments and pushes. It saves the returned secret in `webhook-secret` and records `AGENTGRAPH_APP_WEBHOOK_SECRET_FILE` in `app.env`. The listener reads `AGENTGRAPH_APP_ID`, `AGENTGRAPH_APP_KEY` and `AGENTGRAPH_APP_WEBHOOK_SECRET`. A missing credential or a bind error stops startup. <!-- code: bin/setup-app.ts#setupApp bin/setup-app.ts#whyRefusedWebhookUrl src/plugins/github.ts#github -->

`POST /github` verifies the HMAC-SHA256 signature against the raw body. A valid delivery receives 202. The listener ignores its own App and repositories outside the loop. It sends 401 for a bad signature and 413 above 1 MiB. `GET /health` returns 200. The server limits connections to 32 and uses a ten-second request timeout. <!-- code: src/plugins/webhook.ts#startGithubWebhook -->

## Project boards

Set `AGENTGRAPH_PROJECT_TOKEN` or log in with `gh`. Column reads require `read:project` scope. Field writes require `project`. Use `gh auth refresh -s read:project` or `gh auth refresh -s project` to grant it. <!-- code: src/plugins/github.ts#readProjectToken src/plugins/github.ts#githubTracker -->

<a name="start-the-engine"></a>

## Engine startup

```sh
agi loop --instance live --data ~/agentgraph-data
agi show --instance live --data ~/agentgraph-data
```

Set `tracker: github`, the repository and checkout in the [instance record](runs.md#instanceyaml). Supply the App and model credentials in its env file. `show` reports other repositories the installation can reach. [Hosting recipes](hosting.md). <!-- code: src/settings.ts#InstanceFile src/plugins/github.ts#readInstallationReach -->
