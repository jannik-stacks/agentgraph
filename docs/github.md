# Running on GitHub

The GitHub App polls through the plugin's `watch`, every `AGENTGRAPH_EVERY` minutes. A [webhook](#webhooks) makes it read sooner. See [Workflows](workflows.md#what-starts-a-run) for triggers and [trust](workflows.md#trust-and-scope). <!-- code: src/plugins/defaults.ts#defaults src/run/sync.ts#syncIssue -->

## Create the App

From an agentgraph checkout:

```sh
node bin/setup-app.ts
node bin/setup-app.ts --org acme
```

Open the printed URL, create the App, then install it on your repositories. Credentials go in `~/.config/agentgraph/<slug>/app.env`. Use `--name` to override the App name, `--dir` the credentials folder and `--port` the setup port. <!-- code: bin/setup-app.ts#setupApp -->

The App requests write access to contents, pull requests and issues, and read access to metadata, checks and statuses. It requests no workflows or administration access. <!-- code: bin/setup-app.ts#makeGithubAppSetupManifest -->

## The key

Setup stores the private key in the macOS login Keychain or a private `key.pem` beside `app.env`. The wrapper passes Keychain keys through `/dev/fd/3`:

```sh
npm run with-key -- <slug> loop --instance live --data ~/agentgraph-data
npm run keychain-import -- <slug>
```

`keychain-import` moves `key.pem` into the Keychain. On other hosts, set `AGENTGRAPH_APP_ID` and `AGENTGRAPH_APP_KEY_FILE`, or point `AGENTGRAPH_APP_ENV` at `app.env`. <!-- code: bin/setup-app.ts#saveKeyInKeychain src/main.ts#readEngineEnv -->

## Webhooks

A webhook only tells the plugin to read now. The plugin never builds an event from a delivery: every event, and its trust, comes from the same API read as the poll. Reads of one instance stay at least 60 seconds apart, so a burst of deliveries costs one read.
<!-- code: src/plugins/github.ts#github src/plugins/poll.ts#pollEvery -->

Create the App with a webhook URL you control:

```sh
node bin/setup-app.ts --webhook-url https://<host>/github
```

Setup subscribes the App to `issues`, `issue_comment`, `pull_request`, `pull_request_review`, `pull_request_review_comment` and `push`, saves the secret GitHub generates as a 0600 `webhook-secret` file beside `app.env` and adds `AGENTGRAPH_APP_WEBHOOK_SECRET_FILE` to `app.env`. It refuses a URL that is not https, and refuses smee.io, which relays deliveries to anyone who knows the channel URL. For a laptop, run a tunnel you own, such as `ssh -R` to your own host, to `http://127.0.0.1:5188/github`.
<!-- code: bin/setup-app.ts#setupApp bin/setup-app.ts#whyRefusedWebhookUrl -->

Then turn the listener on in the host settings, in `instance.yaml` or a host graph's `settings.yaml`:

```yaml
plugins:
  github:
    listen: { port: 5188 }
```

`listen` is host only; a repo graph cannot set it. The listener binds `127.0.0.1` unless `listen.host` is set, for example `0.0.0.0` inside a container. It needs `AGENTGRAPH_APP_ID`, `AGENTGRAPH_APP_KEY` and `AGENTGRAPH_APP_WEBHOOK_SECRET`; a missing one or a port that cannot bind fails the loop start. Without `listen` the plugin only polls.
<!-- code: src/plugins/github.ts#github -->

The listener answers `POST /github` and `GET /health` and 404 to anything else. It answers 413 to a body above 1 MiB, 401 unless `X-Hub-Signature-256` is the HMAC-SHA256 of the raw body with the secret, and 202 to a signed delivery. A delivery for a repo the loop does not serve, or sent by the App itself, reads nothing. It holds at most 32 connections and closes a request that takes longer than 10 seconds. Nothing from a delivery is stored or logged.
<!-- code: src/plugins/webhook.ts#startGithubWebhook -->

## Project boards

[Column triggers](workflows.md#project-boards) need a user token with `read:project`. The engine reads `AGENTGRAPH_PROJECT_TOKEN`, then falls back to `gh auth token`.

```sh
gh auth refresh -s read:project
```

[Board writes](plugins.md#status-hooks) need `project` scope instead. <!-- code: src/plugins/github.ts#readProjectToken -->

## Start the engine

Configure a [named instance](local.md#named-instances-and-settings) with a checkout, graph and `tracker: github`. Put App and [model settings](sandbox.md#models) in its env file. <!-- code: src/instance.ts#readInstance src/instance.ts#ensureGraph -->

```sh
agi loop --instance live --data ~/agentgraph-data
agi show --instance live --data ~/agentgraph-data
```

`show` warns when the App reaches other repositories. See [Hosting](hosting.md) for deployment. <!-- code: src/plugins/github.ts#readInstallationReach -->
