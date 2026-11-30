# Hosting <!-- untested -->

```text
live/
  checkout/
  instance.yaml
```

The example entrypoints start `loop --instance live`. Persist its checkout, including `.git`, and its [instance record](runs.md#instanceyaml) under `AGENTGRAPH_DATA`. Configure the tracker repository and App credentials. The relay sends model requests to `GATEWAY_URL` with `GATEWAY_HEADERS`. The deployment recipes lack live-account verification. <!-- code: examples/deploy/engine/start.sh examples/deploy/cloudflare/engine.sh examples/deploy/gateway/forward.ts#forwardToGateway -->

| Recipe | Runtime and storage |
| --- | --- |
| [VPS](../examples/deploy/vps/compose.yaml) | Compose mounts the Docker socket and `/var/lib/agentgraph`. Set `DOCKER_GID` to the socket group. Keep mount paths the same on host and engine. |
| [Engine image](../examples/deploy/engine/Dockerfile) | The engine runs as uid 1000. The entrypoint for the local runner starts the gateway and egress services and builds the stock sandbox image if needed. |
| [Kubernetes](../examples/deploy/k8s/agentgraph.yaml) | One replica shares persistent data with a privileged Docker-in-Docker sidecar. |
| [AWS](../examples/deploy/aws) | EC2 user data installs Docker and prepares the VPS recipe. Provision its credentials before starting Compose. |
| [Modal runner](../examples/plugins/modal/modal.ts) | List the plugin and set `AGENTGRAPH_RUNNER=modal`, `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`. The sandbox uses one network policy for its lifetime and requires a public HTTPS model gateway. |

The VPS recipe exposes the webhook on `127.0.0.1:5188` and checks `/health`. Put `app.pem` and `webhook-secret` beside the Compose file. Route the App's HTTPS webhook URL to the listener. Docker socket access grants control over the host. [Webhook setup](github.md#webhooks). <!-- code: examples/deploy/vps/agentgraph.config.ts examples/deploy/vps/compose.yaml -->

## Cloudflare

Seed the R2 bucket `agentgraph-data` with `data.tar.gz` containing the layout above. The Worker routes requests between the engine container, model gateway and remote box. A fresh box restores checkout files and session homes and provisions the toolchain. [Provisioning script](../examples/deploy/cloudflare/up) and [runner limits](sandbox.md#runners). <!-- code: examples/deploy/cloudflare/worker.ts src/plugins/runners/remote.ts#makeBoxRunner -->

The engine writes an R2 checkpoint every five minutes and on SIGTERM or SIGINT. A crash can lose changes since the last checkpoint. A failed restore stops startup. The recipe serves the engine only. <!-- code: examples/deploy/cloudflare/engine.sh -->
