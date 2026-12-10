# Sandbox and models

## The sandbox

| Path on the local runner | Access during a session |
| --- | --- |
| `/work` | Checkout. A session with read-only tools gets a read-only mount. |
| `/scratch`, `/tmp` | Private writable disk for the checkout, and 1 GiB of temporary memory charged to the command. |
| `/home/agent` | Saved harness home. |
| `/input` | Read-only issue text, updates, attached files and requested traces. |
| `/output` | Writable output for this session. The engine keeps regular files under the run and drops output above 64 MiB. |
| `/cache` | Package downloads and installed toolchains when the cache is enabled. |
| `/graph` | Read-only graph for setup and scripts that receive `AGENTGRAPH_DIR`. |

The git plugin manages the mirror, checkouts and saved work, the tracker publishes, and the runner executes commands. Local command containers use the host user's non-root ID, a read-only root, no Linux capabilities and a 512-process limit. Sessions get model credentials and bearers for selected tools. Step limits apply to sessions, scripts and checks. An aside uses its target step's limits. <!-- code: src/sandbox.ts#sandboxPaths src/plugins/runners/docker.ts#dockerArgs src/run/execute.ts#openSession src/run/aside.ts#runAside src/plugins/git.ts#makeGitCalls -->

### Runners

| Plugin | Execution |
| --- | --- |
| `local()` | Prepares Docker networks and the stock image. Runs each command in a temporary container and uses host mounts for input and output. |
| `box()` | Sends commands over HTTP to `AGENTGRAPH_SANDBOX_URL`. Synchronizes checkout files and harness homes. The box shares writable `/input` across sessions in that checkout. |

Select a runner with `--runner` or `AGENTGRAPH_RUNNER`. Graph checks and loops reject a box graph that requests a custom image or a memory or CPU limit. The box leaves `/output` on the remote host and cannot reach the tool endpoint. So its prompt lists the selected tools, and the agent ends its reply with a fenced `tools` block holding a JSON array of `{ "tool", "input" }` calls. When the session ends, the box runner makes those calls on the endpoint in order. A refused call goes back to the agent with the try's other problems. A run step's script prints the same block. A runner offers this with `replay` on its checkout. <!-- code: src/plugins/runners/replay.ts#makeBlockReplay src/runner.ts#Replay --> [Runner plugins](plugins.md#runners). <!-- code: src/plugins/runners.ts#local src/plugins/runners.ts#box src/plugins/runners/remote.ts#whyBoxRefused src/plugins/runners/remote.ts#makeBoxRunner src/services.ts#whyRunnerRefuses -->

## Workspace owners

An explicitly configured workspace opener chooses the shared workspace path, with or without a subject. Loading the Git
plugin alongside that opener does not select Git preparation. A source supplies its description and admission policy;
the opener supplies the selected input and retained work. Selecting the built-in folder opener can use existing settings:

```yaml
plugins:
  workspace: {}
```

Without an explicit opener, source-bound workflows retain the default Git preparation. Source-free workflows keep their
generic workspace even when Git is loaded. A generic start records its selected opener before preparation. A saved workspace reopens through its original owner. A missing or changed
owner refuses execution, and an existing Git checkout cannot silently switch to another preparation path. Multiple
eligible openers fail loading; one owner must provide both open and close. A restart binds its child to the same opener
before acknowledging acceptance, including when a source supplies the task. The child opens fresh work and preserves the
parent folder. Accepted text, attachments and workflow contents stay pinned.
<!-- code: src/plugin.ts#readPlugins src/run/steps.ts#runSteps src/sandbox.ts#makeSandbox src/run/restart.ts#runStoredRestart src/run/start.ts#startRecordRun -->

Sandbox command admission requires a private live workspace receipt separately from the saved session input. A path or serialized copy does not pass that check. Factory-backed runner requests carry the same live authority rather than resolving a workspace by its path. Closing the workspace revokes its receipt; reopening the path within that sandbox refuses older callers. <!-- code: src/sandbox.ts#makeSandbox src/session.ts#Session src/run/execute.ts#runSession src/plugins/runners/serve.ts#runRunnerCall -->

Commands carry a session key and number every output frame, including the exit. The selected runner also handles `command.replay`, which reads frames after a saved offset without starting a command. Factory-backed runners retain all frames in a private temporary disk log until the workspace closes. Replay masks known credentials; detaching a reader does not stop the primary command or release its credentials. Workspace close stops active commands, waits for their cleanup and removes retained output. Studio reaches that original receipt through the engine's read-only output connection. Reconnecting to a remote process after an engine restart is not provided by this boundary. <!-- code: src/requests.ts#RunCommand src/requests.ts#ReplayCommand src/plugins/runners/serve.ts#runRunnerCommand src/plugins/runners/serve.ts#readRunnerOutput src/output.ts#startRunOutput -->

The current receipt contains the owner and a host path. Recovery requires that owner and retained folder; portable
handoff to another runner is not proved. The owning plugin keeps any input or revision receipt private. Git base, branch
and stack policy still needs extraction from the driver. Source write drafts remain refused on the generic workspace path
until its settlement path supports them.
<!-- code: src/record.ts#RunRecord src/plugins/drafts.ts#makeDraftTool src/plugins/outcomes.ts#makeOutcomeTools -->

## The network

| Graph setting | Local Docker network | Reach |
| --- | --- | --- |
| `network: egress` | `agentgraph-sandbox` | Model proxy, optional Ollama relay, HTTPS allowlist and selected host tools |
| `network: models` | `agentgraph-models` | Model proxy and selected host tools |

Sessions and per-checkout setup use the graph's network. Shell steps and script checks run without network access. A shell step with tools reaches only its tool relay. Environment builds use the Docker bridge. Failed setup retries once and then parks the run on an engine error. <!-- code: src/plugins/runners/docker.ts#dockerArgs src/plugins/runners/env.ts#createSandboxSetup src/run/checkout.ts#runSetup src/run/steps.ts#runSteps -->

The [base HTTPS allowlist](../infra/local/egress/allowlist) includes GitHub downloads, npm and model login endpoints. Extend the local proxy with one host expression per line in `egress/allowlist` under the data root. Reload the proxy after editing. The Compose stack calls it `agentgraph-egress-1`. The engine calls it `agentgraph-egress`. The box uses the base list. <!-- code: infra/local/egress/start.sh src/plugins/runners/docker.ts#ensureDockerHost examples/deploy/cloudflare/worker.ts -->

```sh
docker exec agentgraph-egress-1 sh /etc/tinyproxy/start.sh reload
```

## Environments

The local runner caches ignored dependency directories. It starts from the base commit's manifests and lockfiles, and tries the full tree if setup needs more files. Checkouts write to private overlays. Setup that reads `AGENTGRAPH_DIR` runs in each checkout. A workflow made entirely of read-only agent steps skips setup and environment preparation. Its checks must work with the image alone. <!-- code: src/plugins/runners/env.ts#readSandboxSetup src/plugins/runners/docker.ts#makeDockerRunner src/run/steps.ts#runSteps -->

`AGENTGRAPH_STATE` defaults to `~/.cache/agentgraph`. It holds build locks and owner heartbeats. Hosts that share Docker volumes need access to the same state. <!-- code: src/owner.ts#readStateDir src/owner.ts#waitForLock -->

### Toolchains

The `/cache` volume depends on the repository, image ID and toolchain commands. Trusted builds write under a lock. Untrusted builds and builds that overlap an active checkout use private layers. A toolchain install error fails the build. `AGENTGRAPH_CACHE_VOLUME` sets the volume prefix. An empty value disables these caches and environments. <!-- code: src/plugins/runners/env.ts#readSandboxSetup src/plugins/runners/env.ts#createSandboxSetup src/plugins/runners/docker.ts#makeDockerRunner src/services.ts#readSettings -->

### Disk

```sh
node bin/env.ts list [--root <dir>]...
node bin/env.ts collect [--cap 60g] [--root <dir>]... [--dry-run]
node bin/env.ts pin <name> <glob>... [--days 14]
node bin/env.ts unpin <name>
node bin/env.ts sweep
```

Collection removes the least recently used caches first. It protects pins, live holds and layers that retained environments need. `AGENTGRAPH_ENV_CAP` defaults to 60g and `AGENTGRAPH_ENV_HOLD_HOURS` to two hours. Sweep removes the tool relays, tool networks and volumes that dead processes left behind. <!-- code: bin/env.ts src/plugins/runners/disk.ts#removeStaleCaches src/plugins/runners/env.ts#removeOrphans -->

When free space falls below `AGENTGRAPH_MIN_FREE_GB` (default 40), local collection uses references from the instance or case and protects the current image. If space stays low, work continues with a warning. `AGENTGRAPH_DISK_LOW=block` waits for space. A minimum of zero disables the check. When the free space probe in the image fails, the check logs it and uses the host's free space, or treats space as low under `block`. <!-- code: src/plugins/runners/disk.ts#ensureFreeDisk -->

## A graph's own image

```sh
docker build -t agentgraph-sandbox:node22 infra/local/sandbox/node22
infra/local/sandbox/smoke.sh agentgraph-sandbox:node22
```

Set `image: agentgraph-sandbox:node22` in the graph. An instance image or `AGENTGRAPH_IMAGE` can override it. The local runner pins the selected image ID per checkout. It builds a missing stock image. Install custom images on the host with the required harnesses and `agi`. Their entrypoints must run supplied commands. For headless Chromium build the [browser image](../infra/local/sandbox/browser/Dockerfile) with the target repository's Playwright version. <!-- code: src/plugins/runners/docker.ts#readImage src/plugins/runners/docker.ts#ensureImage -->

## Harnesses

```ts
harnesses: [opencode(), claude(), pi(), makeCodexHarness()],
providers: makeProviders(),
```

Add harnesses and providers to these lists in `agentgraph.config.ts`. A harness builds a command, parses output and classifies tools. Set `cumulative: true` when its usage includes earlier calls in a resumed session. A session with only read tools gets a read-only checkout. `AGENTGRAPH_HARNESS` overrides agent choices. The default is the selected provider's first harness or the first configured harness. <!-- code: agentgraph.config.ts src/harnesses.ts#Harness src/harnesses.ts#harnessSession src/folder.ts#loadGraph -->

| Harness | Tool settings and aside sessions |
| --- | --- |
| `opencode` | Accepts patterns such as `bash(git diff*)`. Uses `--session <id> --fork` for an aside. |
| `pi` | Takes tool names. Rejects patterns. Uses `--fork <id>`. |
| `claude` | Validates tool patterns and disables commit and pull request attribution. Uses `--resume <id> --fork-session`. |
| `codex` | Requires `edit`, `write` and `bash` together for write access. Uses `exec resume <id>`. The container provides its sandbox. |

Saved harness homes live under `homes/`. Sessions can find them after an instance moves. Use `node bin/pins.mjs` to list image pins or `node bin/pins.mjs --set OPENCODE_VERSION=1.20.0` to set an exact version. A source change rebuilds the stock image. Rebuild derived images separately. <!-- code: harnesses/opencode.ts#opencode harnesses/pi.ts#pi harnesses/claude.ts#claude harnesses/codex.ts#makeCodexHarness src/harnesses.ts#harnessSession src/plugins/runners/docker.ts#ensureImage bin/pins.mjs -->

## Models

### Providers

| Provider | Harnesses | Login or credentials |
| --- | --- | --- |
| `claude` | Claude Code | Runs `claude setup-token`, tests the pasted token and saves it in the macOS Keychain or `~/.config/agentgraph/claude-token`. Also accepts `CLAUDE_CODE_OAUTH_TOKEN`. |
| `chatgpt` | Codex, opencode, pi | Runs `codex login` with a dedicated home at `~/.config/agentgraph/codex`. |
| `anthropic` | Claude Code | Reads `ANTHROPIC_API_KEY`. |
| `litellm` | All four shipped harnesses | Reads `AGENTGRAPH_PROXY_KEYS`. The default model mapping is `*=smart`. See the [local proxy setup](../infra/local/README.md). |

A provider declares its harnesses and readiness test. It can supply settings, login and recovery instructions. Login recovery uses the provider recorded at the login failure. Select one with `AGENTGRAPH_PROVIDER` or a [CLI flag](cli.md#provider-selection). <!-- code: harnesses/providers.ts#makeProviders src/harnesses.ts#Provider bin/status.ts#findLoginProvider -->

The ChatGPT provider refreshes credentials on the host. Session code can read the access token. The refresh token stays on the host. With LiteLLM, the session receives a proxy key and the gateway holds the subscription login. <!-- code: harnesses/providers.ts#chatgpt src/harnesses.ts#harnessSession -->

### Settings

| Variable | Input |
| --- | --- |
| `AGENTGRAPH_MODELS` | `alias=model` pairs. A named model uses its mapping if present. `*` supplies a model to agents without one. |
| `AGENTGRAPH_PROXY_URL` | One URL or `harness=url` pairs. An empty URL selects the harness's direct authentication. |
| `AGENTGRAPH_PROXY_KEYS` | `agent=key` pairs. `*` covers other agents. With a URL and no matching key, the harness gets `none`. |
| `AGENTGRAPH_SESSION_ENV` | Names to pass to sessions. Allowed names are `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `AGENTGRAPH_CHATGPT_AUTH` and `OPENCODE_AUTH_CONTENT`. |
| `AGENTGRAPH_PRICES` | Overrides the price table in `infra/local/prices.json.gz`. Aliases come from `infra/local/aliases.json`. |

The harness receives its proxy key through its environment, such as `AGENTGRAPH_LLM_API_KEY` or `ANTHROPIC_AUTH_TOKEN`. Cost uses list prices, including for subscriptions. The reported model takes precedence. Missing prices mark usage `unpriced`. Displayed totals omit those costs and append `+`. <!-- code: src/harnesses.ts#priced src/harnesses.ts#harnessSession src/services.ts#passed src/prices.ts#readPrices src/trace.ts#formatSpend -->

## Secrets on the host

`AGENTGRAPH_PROXY_KEYS`, model credentials listed in `AGENTGRAPH_SESSION_ENV` and plugin-declared environment names accept a `_FILE` source, as do the GitHub plugin's own App settings. Host subprocesses receive selected system, TLS and Docker settings. Bench holds keys in memory. <!-- code: src/main.ts#readEngineEnv src/read.ts#readPluginEnv src/git.ts#makeHostEnv bin/bench.ts#readBenchKeys -->

Selected tools use authenticated Streamable HTTP. `AGENTGRAPH_TOOL_SECRET` holds the session bearer. File uploads use it with `AGENTGRAPH_TOOL_URL`. The local runner opens a relay for the session and closes it afterwards. The engine redacts known credentials and common secret patterns before it stores session output. <!-- code: src/tools.ts#startTools infra/local/sandbox/file.ts#runFile src/plugins/runners/docker.ts#makeDockerRunner src/context.ts#formatRedactedText -->

Studio's dev server allows files under `studio/`, `src/`, `bench/` and the root `node_modules/`. It denies environment files, keys, certificates, npm credentials and Git internals. Run `node bin/leak-probe.ts` to locate secret copies without printing values. It exits 1 for a finding or 3 for an incomplete scan. `PROBE_PATHS`, `PROBE_STUDIO` and `PROBE_CANARY` configure it. <!-- code: studio/vite.config.ts#allow studio/vite.config.ts#deny bin/leak-probe.ts -->
