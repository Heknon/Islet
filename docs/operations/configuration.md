# Configuration

A team instance reads its settings from one YAML file, `broker.yaml`, and its rules from `policy.yaml`. This page walks through the sections of `broker.yaml` you set first. The repository's `examples/local` has a complete broker config, policy and templates to start from.

```sh
islet server start --config /etc/islet/broker.yaml
```

On Kubernetes, the Helm chart writes this file from its values and keeps the secrets in Secrets: [Kubernetes](kubernetes.md). Paths in the file are relative to the file. The broker refuses a file with an unknown key, so a typo fails at startup instead of being ignored.

## Addresses

```yaml
# broker.yaml
instanceName: acme
publicUrl: https://islet.acme.internal
gatewayUrl: wss://gw.acme.internal
gatewayHostSuffix: gw.acme.internal
listen: { host: 0.0.0.0, port: 8080 }
```

- `publicUrl` is where people and the CLI reach the broker, the console and these docs.
- `gatewayUrl` is where they reach environments. Put it on another host name than `publicUrl`: cookies ignore ports, so an app on the same host name could be sent the console's session cookie.
- `gatewayHostSuffix` routes `<envId>--<runtime>.<suffix>` to environments. T3 Code needs it, because it serves from the root of its origin. Point a wildcard DNS record and certificate at the gateway for it.
- `environmentBrokerUrl` is where environments reach the broker, when that differs from `publicUrl`.
- `trustedProxyHops` says how many reverse proxies in front of the broker to trust for the client's address.

## State and secrets

```yaml
# broker.yaml
dataDir: /var/lib/islet
database:
  url: postgres://islet@db.acme.internal:5432/islet
```

Postgres holds all of the broker's state. A starting broker that cannot reach it yet tries again, after 0.5, 1, 2, 4 and then every 8 seconds, for up to `database.connectWaitSeconds` (60; 0 fails at once); a wrong password or a missing database fails at once. Secrets at rest (credentials, cluster logins, provider tokens and the gateway's signing key) are encrypted with AES-256-GCM under the encryption key. Generate one and set it in the broker's environment, never in a file next to the config:

```sh
openssl rand -base64 32
```

| Variable | Overrides |
| --- | --- |
| `ISLET_ENCRYPTION_KEY` | `encryptionKey` |
| `ISLET_DATABASE_URL` | `database.url` |
| `ISLET_GATEWAY_SECRET` | `gatewaySecret` |
| `ISLET_AUTH_PROVIDERS` | `auth.providers`, as a JSON list |
| `ISLET_AUTH_TOKENS` | `auth.tokens`, as a JSON map |
| `ISLET_MODE` | `mode`: `self-hosted` (the default) or `cloud` |
| `ISLET_LOG_LEVEL` | The log level, `info` by default |

Without an encryption key the broker generates one into `dataDir`, which works for a single broker only. Every replica must share the same key; one with a different key fails at startup. [Backups](backups.md) explains why you keep a copy.

## Sign-in

```yaml
# broker.yaml
auth:
  admins: [ada]
  providers:
    - kind: oidc
      id: company
      label: Company SSO
      issuer: https://login.acme.example
      clientId: islet
      clientSecretEnv: ISLET_OIDC_SECRET
      cliClientId: islet-cli
    - kind: ldap
      id: directory
      url: ldaps://ldap.acme.internal
      bindDN: cn=islet,ou=services,dc=acme,dc=internal
      bindPasswordEnv: ISLET_LDAP_PASSWORD
      userSearchBase: ou=people,dc=acme,dc=internal
      adminGroup: cn=islet-admins,ou=groups,dc=acme,dc=internal
    - kind: password
```

You can combine OIDC, LDAP and Islet's own password accounts; the sign-in page offers them in this order. `cliClientId` names a public client for `islet login`'s device flow. `auth.tokens` adds static bearer tokens, for a bootstrap admin or CI, at least 16 characters each. `auth.admins` names operator admins; a person from an identity provider is named `provider:subject`.

## Providers

```yaml
# broker.yaml
providers:
  cluster:
    cli: ["islet", "provider", "serve", "kubernetes", "--config", "kubernetes.yaml"]
defaultProvider: cluster
userProviders:
  enabled: true
```

Each entry under `providers` is a provider the broker runs as a CLI (`cli`) or reaches over HTTP. The [provider guides](../providers/index.md) give each one's settings. `userProviders.enabled` lets people add their own clusters, AWS accounts and Hetzner projects.

### Agents

```yaml
# broker.yaml
agents:
  custody: agent-only        # provider credentials only on agents (the default in cloud mode)
  pollWaitSeconds: 25        # the longest a poll is held open
  pollIntervalMs: 1000       # how often a held poll looks at the queue
  offlineAfterSeconds: 90    # no poll for this long: the agent is offline, calls to it fail at once
  # pollIdleSeconds: 30      # adaptive polling (the hosted profile): idle polls answered at once
  # hotSeconds: 120          # with adaptive polling: how long polls are held after a call was queued
```

People run [agents](../agent.md) that hold their providers' credentials and connect out to the broker. With `custody: agent-only` the broker refuses providers in this file, provider credentials through the API and bucket keys, and keeps light snapshots only in agents' own stores (agent.yaml `snapshots`). The rest: `leaseSeconds` (120, how long an agent holds a call before it is queued again), `callTtlSeconds` (3600, how long background work's calls wait for an offline agent), `keepCallsHours` (24, how long finished calls and their encrypted payloads are kept), `enrollMinutes` (15, an enrollment token's default life), `backgroundWaitSeconds` (5, how long a background job waits for an answer before its next pass takes it) and `attachWindowSeconds` (600, how long a finished call's answer waits for a repeat; a create's answer nobody took by then made an environment the broker never recorded, which the `agent-calls` job deletes). A held poll costs one indexed query per `pollIntervalMs`, so an online agent keeps a database that scales to zero awake. `pollIdleSeconds` answers an idle agent's poll at once and has it come back after that many seconds; the hosted profile sets it and answers those polls from its bucket without the database ([Costs](hosted.md#costs)).

## Templates, policy and images

```yaml
# broker.yaml
templates: ./templates
defaultTemplate: default
policy: ./policy.yaml
images:
  - { ref: registry.acme.internal/dev/python:3.12, label: Python 3.12, defaultUser: dev }
bundleManifest: /opt/islet-bundle/manifest.json
```

`templates` is a directory of `<name>.json` devcontainer files. `policy` is the file that grants what specs ask for: images, egress, MCP servers, skills, secrets, sizes, snapshots and zones, all denied by default. `images` lists what the console offers when someone creates an environment. `bundleManifest` tells the broker which runtimes the bundle carries.

## The gateway

```yaml
# broker.yaml
gatewaySecret: "a-long-random-string-shared-with-the-gateway"
gateway:
  listen: { host: 0.0.0.0, port: 8081 }
```

With a `gateway` section, `islet server start` runs the gateway in the same process. `ISLET_GATEWAY_SECRET` in the environment overrides `gatewaySecret`, so the file can leave it out. To run it apart, leave the section out, start the broker with `--no-gateway`, and run `islet gateway start --config gateway.yaml` elsewhere with the same `gatewaySecret`.

## Snapshots

```yaml
# broker.yaml
snapshots:
  store: { kind: s3, endpoint: https://minio.acme.internal:9000, bucket: islet }
```

Without `snapshots`, they go to `<dataDir>/snapshots`. Policy turns snapshots on and sets their interval and retention.

## Forges

```yaml
# broker.yaml
forges:
  - host: gitlab.acme.internal
    kind: gitlab
    oauth: { clientId: "…", clientSecretEnv: ISLET_GITLAB_OAUTH_SECRET }
  - { host: github.com, kind: github }
```

People connect their GitLab and GitHub accounts once, and environments clone as them with fresh tokens on tmpfs. OAuth apps redirect to `<publicUrl>/v1/oauth/callback`; without `oauth`, people paste a personal access token.

## Shutdown

```yaml
# broker.yaml
shutdownGraceSeconds: 20
```

On SIGTERM the broker fails `/readyz`, stops taking connections, answers agents' held polls, ends event streams with a retry hint and closes gateway tunnels, so clients go to another replica at once. Requests in flight get up to `shutdownGraceSeconds` to finish; then the rest are closed. Give your process manager a stop timeout longer than this.

## Cost, audit and telemetry

- `cost.exchangeRates` picks where currency rates come from: [Pricing and currencies](../pricing.md).
- `audit.sinks` says where the audit trail goes; by default `<dataDir>/audit.jsonl`.
- `telemetry` sets the metrics listener and the pseudonym key: [Telemetry and privacy](telemetry.md).
