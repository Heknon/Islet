# Kubernetes

The Helm chart in `deploy/helm/islet` runs the Islet control plane on Kubernetes: one Deployment of the `islet` image, two or more replicas, pointed at your Postgres and your object store. Each replica serves the API, the console, these docs and the gateway, and runs the background jobs. Replicas share nothing but the database and one Secret with the keys, so any of them can take any request.

There is one workload, and no migration Job. The broker migrates the database itself when it starts, under a Postgres advisory lock (see [Upgrades](#upgrades)).

## What you need

- Kubernetes 1.30 or later, and Helm 3.8 or later (for charts from an OCI registry).
- Postgres 14 or later, reachable from the pods. The chart can run a single Postgres pod, and a single MinIO pod for snapshots, for an evaluation or a small install ([All-in-one install](#all-in-one-install)).
- An ingress controller or a Gateway API implementation that keeps WebSockets open, and two host names: one for the console and API (`publicUrl`), one for environments (`gatewayUrl`).
- For snapshots: an S3 bucket (AWS, MinIO, Ceph), or a ReadWriteMany volume.

## Secrets

The chart never generates a key. A key made by `helm install` would change on the next `helm template`, a GitOps sync or a reinstall, and every replica must have the same one. You create the Secrets once, and the chart refers to them by name.

```sh
kubectl create namespace islet
kubectl -n islet create secret generic islet-keys \
  --from-literal=encryption-key="$(openssl rand -base64 32)" \
  --from-literal=gateway-secret="$(openssl rand -hex 32)"
kubectl -n islet create secret generic islet-database \
  --from-literal=url='postgres://islet:PASSWORD@db.acme.example:5432/islet'
kubectl -n islet create secret generic islet-oidc --from-literal=client-secret='…'
```

| Secret | Keys | Read as |
| --- | --- | --- |
| `keys.existingSecret` | `encryption-key`, `gateway-secret`; `postgres-password` for the bundled Postgres; `minio-root-user` and `minio-root-password` for the bundled MinIO | `ISLET_ENCRYPTION_KEY`, `ISLET_GATEWAY_SECRET`; the MinIO pair also as `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` |
| `database.existingSecret` | `url` (`database.existingSecretKey`) | `ISLET_DATABASE_URL` |
| `secretEnv` entries | any | the variable each entry names, e.g. an OIDC `clientSecretEnv` |
| `snapshots.s3.existingSecret` | `access-key-id`, `secret-access-key` | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` |

Back up `encryption-key` apart from the database: without it, the secrets in a restored database cannot be read ([Backups](backups.md)). With external-secrets, an `ExternalSecret` that writes the same keys into `islet-keys` works the same way:

```yaml
apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata: { name: islet-keys, namespace: islet }
spec:
  secretStoreRef: { kind: ClusterSecretStore, name: vault }
  target: { name: islet-keys }
  data:
    - { secretKey: encryption-key, remoteRef: { key: islet/keys, property: encryption-key } }
    - { secretKey: gateway-secret, remoteRef: { key: islet/keys, property: gateway-secret } }
```

`database.url` in the values also works: the chart then puts the URL in a Secret of its own. Nothing secret ever goes into the ConfigMap that holds `broker.yaml`. The render fails on any key there named like a secret (a token, secret, password, key or credential), other than the `...Env` and `...File` settings that say where one is, on `database.url` under `config`, and on a URL with a password in it. Give such a value from a Secret with `secretEnv` instead: an OIDC client secret as `clientSecretEnv`, an LDAP bind password as `bindPasswordEnv`, and static API tokens as `ISLET_AUTH_TOKENS`, the `auth.tokens` map as JSON.

## Install

From a checkout:

```sh
helm dependency build deploy/helm/islet
helm install islet deploy/helm/islet -n islet -f values.yaml
```

From a registry, once a release has published the chart (the release manifest names it, as `islet/charts/islet`):

```sh
helm install islet oci://ghcr.io/heknon/charts/islet --version 0.1.0 -n islet -f values.yaml
```

`deploy/helm/islet/examples/production.yaml` is a complete values file: an external Postgres, S3 snapshots, OpenID Connect sign-in, an ingress-nginx Ingress with TLS, metrics. The smallest one:

```yaml
# values.yaml
publicUrl: https://islet.acme.example
gatewayUrl: wss://gw.acme.example
keys: { existingSecret: islet-keys }
database: { existingSecret: islet-database }
auth:
  providers:
    - { kind: oidc, id: company, issuer: https://login.acme.example, clientId: islet, clientSecretEnv: ISLET_OIDC_SECRET }
secretEnv:
  - { name: ISLET_OIDC_SECRET, secretName: islet-oidc, key: client-secret }
```

`helm install` refuses values that would not start: no `publicUrl` or `gatewayUrl`, no sign-in provider, zero or two database sources, a ReadWriteOnce snapshot volume with more than one replica, an unknown key anywhere (`values.schema.json`).

## All-in-one install

`deploy/helm/islet/examples/all-in-one.yaml` runs everything in the cluster: the bundled Postgres, the bundled MinIO for snapshots, and the in-cluster provider, so environments run as pods in `islet-environments`. It needs one Secret and one install:

```sh
kubectl create namespace islet
kubectl -n islet create secret generic islet-keys \
  --from-literal=encryption-key="$(openssl rand -base64 32)" \
  --from-literal=gateway-secret="$(openssl rand -hex 32)" \
  --from-literal=postgres-password="$(openssl rand -hex 24)" \
  --from-literal=minio-root-user=islet \
  --from-literal=minio-root-password="$(openssl rand -hex 24)" \
  --from-literal=admin-tokens="{\"$(openssl rand -hex 32)\": {\"user\": \"admin\", \"admin\": true}}"
helm dependency build deploy/helm/islet
helm install islet deploy/helm/islet -n islet -f deploy/helm/islet/examples/all-in-one.yaml \
  --set publicUrl=https://islet.acme.example --set gatewayUrl=wss://gw.acme.example
```

Sign in with the token from `admin-tokens` (`islet login https://islet.acme.example --token …`), then invite people from the console: the example turns on Islet's own password accounts. The example's `kubernetesProvider.brokerEgress` is k3s's pod CIDR, 10.42.0.0/16; set your cluster's. Each bundled service is one pod on one volume. They have no backups, no failover and no upgrades of their own; a node that goes takes Postgres with it until the volume comes back. Use the example to try Islet or for a team that can lose a day. For anything you keep:

- Postgres: [CloudNativePG](https://cloudnative-pg.io) in the cluster (replicas, failover, backups to object storage), or your cloud's managed Postgres. Give the chart its URL as `database.existingSecret` and turn `postgres.bundled` off.
- Snapshots: your cloud's S3, or the [MinIO operator](https://min.io/docs/minio/kubernetes/upstream/) for a distributed MinIO, as `snapshots.store: s3` with `snapshots.s3.existingSecret`. Turn `minio.bundled` off.

`examples/production.yaml` is the values file for that shape. Moving off the bundled Postgres later is a `pg_dump` and a restore into the new one ([Backups](backups.md)), with the same `encryption-key`.

## Values

| Value | Default | What it sets |
| --- | --- | --- |
| `replicaCount` | `2` | Replicas. Two or more for updates with no gap. |
| `image.repository`, `image.tag`, `image.digest` | `ghcr.io/heknon/islet`, the chart's version | The image. A digest wins over the tag. |
| `publicUrl`, `gatewayUrl`, `gatewayHostSuffix` | | [Addresses](configuration.md#addresses) |
| `auth.admins`, `auth.providers` | | [Sign-in](configuration.md#sign-in), as in `broker.yaml` |
| `agents.custody` | `agent-only` | Who runs providers: [agents](../agent.md), or the control plane too (`broker`, set for you by `kubernetesProvider.enabled`) |
| `agents.pollWaitSeconds` | `25` | How long an agent's poll is held open. Long polling only: the hosted profile's adaptive polling is off. |
| `snapshots.store` | `none` | `s3`, or `pvc` (a ReadWriteMany volume mounted by every replica) |
| `exchangeRates` | `{ source: ecb }` | Currency rates; `fixed` or `none` makes no request to the internet |
| `metrics.enabled`, `metrics.serviceMonitor.enabled` | off | `/metrics` on port 9464, and a Prometheus Operator ServiceMonitor |
| `policy`, `templates` | built-in | `policy.yaml` and the template files, inline |
| `config` | `{}` | Any other `broker.yaml` key, merged over what the chart renders |
| `shutdownGraceSeconds` | `20` | How long a replica finishes requests after SIGTERM |
| `preStopSleepSeconds` | `5` | How long a replica waits before SIGTERM, while endpoints update |
| `autoscaling.enabled` | off | A HorizontalPodAutoscaler on CPU |
| `podDisruptionBudget.maxUnavailable` | `1` | |
| `networkPolicy.enabled` | on | Ingress to the API and gateway ports only; `egress.restrict` limits egress too |
| `postgres.bundled.enabled` | off | A single Postgres pod, with a volume and no backups |
| `minio.bundled.enabled` | off | A single MinIO pod, with a volume, as the snapshot store; the bucket is made at start |
| `kubernetesProvider.enabled` | off | The in-cluster Kubernetes provider ([below](#agents-or-the-in-cluster-provider)) |

`values.yaml` documents every value. The control plane's own background work (reaping, recovery, the agent-call queue) runs in each replica, and each job is claimed by a row in Postgres, so a job runs once whatever the replica count.

## Exposing it

Shells, `islet run`, previews and event streams are long-lived connections: WebSockets on the gateway's host, server-sent events on the console's. A proxy that closes an idle connection after 60 seconds drops a quiet shell; the CLI then reconnects to the same shell, but set the timeouts higher.

- **Ingress** (`ingress.enabled`): one rule for `publicUrl`'s host to port 8080, one for `gatewayUrl`'s host (and `*.gatewayHostSuffix`) to port 8081. For ingress-nginx, set `nginx.ingress.kubernetes.io/proxy-read-timeout` and `proxy-send-timeout` to `"3600"`, as `examples/production.yaml` does.
- **Gateway API** (`httpRoute.enabled`): two HTTPRoutes on the same hosts. Leave `httpRoute.timeouts.request` unset or longer than a shell session, since some implementations apply it to WebSockets. Envoy Gateway, Istio and Cilium keep an upgraded connection open; check your implementation's idle timeout.
- **TLS** ends at the ingress. `trustedProxyHops: 1` (the default) trusts the one `X-Forwarded-For` hop the controller adds.

The broker refuses a `gatewayUrl` on the same host name as `publicUrl`: cookies ignore ports, so an app in an environment could be sent the console's session cookie.

## Agents or the in-cluster provider

With the defaults, the control plane holds no cloud credential and runs no provider: an [agent](../agent.md) runs them, where the credentials are, and connects out to the control plane. Its environments' shells go through the agent's gateway.

`kubernetesProvider.enabled: true` also runs the [Kubernetes provider](../providers/kubernetes.md) inside the control plane (`agents.custody: broker`), creating environments in a namespace of their own, `<release>-environments` (`kubernetes.namespace.name`), which the chart makes. The control plane's service account gets the provider's rights there and none in its own namespace, where its Secrets are. The release's own namespace is refused unless `kubernetesProvider.allowReleaseNamespace: true`. The chart then:

- installs the `islet-kubernetes` chart as a dependency, for its Role (and the ClusterRole for storage reads), and binds it to the release's service account; that chart makes no account or token of its own here;
- mounts the service account's token, which it does not otherwise;
- renders `kubernetes.yaml` with `bundleImage` and a gateway selector that lets the release's pods, and only them, reach environments;
- admits the environments' namespace to the API and gateway ports in its NetworkPolicy, whatever `networkPolicy.ingressFrom` says;
- points environments at the control plane's Service for the broker and the gateway.

Set `kubernetesProvider.brokerEgress` to your pod CIDR with ports 8080 and 8081, since NetworkPolicy matches IPs only. `kubernetesProvider.networkProfiles` sets each network profile's egress; the default `open` profile, which templates and the default policy ask for, allows any address, so narrow it to what your environments need. Shells to these environments go through the control plane's gateway, so any replica can carry one; the CLI reconnects through another if one goes.

## Upgrades

```sh
helm upgrade islet deploy/helm/islet -n islet -f values.yaml --set image.tag=0.2.0
```

The Deployment replaces one replica at a time and starts the new one first (`maxSurge: 1`, `maxUnavailable: 0`). The first new replica applies the release's migrations at startup, each once, in its own transaction, under a Postgres advisory lock; another replica starting at the same moment waits on the lock and finds them applied. The old replicas keep serving on the migrated schema, because migrations only add. A test (`apps/broker/src/broker/migration-guard.ts`) checks each statement against the forms that add (a new table, index, nullable or defaulted column, a backfill of a column the same migration adds) and refuses anything else, so a drop, rename, retype, new constraint or unique index on an existing table, or rewrite of rows older replicas read cannot ship by accident. A change that has to take something away ships in two releases: the first stops using it, the second removes it in a migration marked `-- islet:contracts <why>`, and that upgrade is the one to make with the old replicas gone (scale to one replica, or `strategy: Recreate`). So a pre-upgrade Job is not needed, and an upgrade never waits for one.

When Kubernetes stops a replica, it first sleeps `preStopSleepSeconds` (endpoints stop sending it new connections meanwhile), then sends SIGTERM. On SIGTERM the replica:

1. fails `/readyz` with `draining: true` and stops accepting connections;
2. answers held agent polls at once with no calls, so agents poll again through another replica;
3. ends event streams with `retry: 1000`, so browsers and the CLI reconnect at once;
4. closes gateway tunnels, so shells reconnect through another replica;
5. lets requests in flight finish, for up to `shutdownGraceSeconds`, then closes what is left.

`terminationGracePeriodSeconds` is the sum of the two settings plus 10 seconds.

Measured on k3s with two replicas and four clients sending requests in a loop, half of them reading from Postgres:

| Roll | Requests | 5xx | Failed connections |
| --- | --- | --- | --- |
| Drain off (`shutdownGraceSeconds: 0`, `preStopSleepSeconds: 0`), `kubectl rollout restart` | 496 | 0 | 1 (refused) |
| Drain on (the defaults), `helm upgrade` to an image with a new migration | 509 | 0 | 0 |

The test fails if the drained upgrade loses any request, 5xx or connection, and checks that the migration was applied once.

Read the release notes first, back up the database, then upgrade. [Upgrades](upgrades.md) covers the bundle environments mount.

## Backups

The database and the `islet-keys` Secret are all the state; the pods keep nothing. [Backups](backups.md) says how to back up Postgres and why the encryption key is kept apart. The bundled Postgres and MinIO have no backups. On a first install the control-plane pods wait for the bundled Postgres to accept connections, for up to `database.connectWaitSeconds` (60, set with `config`), before they exit and Kubernetes starts them again.

## Sizing and availability

- Two replicas survive one node or one pod going; three with `topologySpread` (on by default, across nodes and zones, `ScheduleAnyway`) survive a zone.
- Each replica requests `cpu: 250m, memory: 512Mi` and is limited to `memory: 1Gi` (`resources`). The bundled Postgres requests `100m, 256Mi` with a `512Mi` limit, the bundled MinIO `100m, 256Mi` with `1Gi` (`postgres.bundled.resources`, `minio.bundled.resources`); their volumes default to 8Gi and 20Gi.
- Each replica opens at most 28 Postgres connections: its API pool of `database.maxConnections` (10), up to 16 that hold advisory locks for jobs and migrations, and 2 for health probes. Size Postgres's `max_connections` for 28 per replica plus your other clients: the bundled Postgres keeps its default of 100, enough for three replicas. With more, lower `database.maxConnections` or put PgBouncer in session mode in front.
- With the provider in the cluster, each replica also runs `islet provider serve kubernetes` as a child process.

## Air-gapped install

Each release carries a manifest, `islet-release.yaml`, listing every artifact by sha256: the control-plane image (multi-platform), this chart as an OCI artifact, the environment bundle image the in-cluster provider mounts, the bundled Postgres and MinIO images, the CLI and agent binaries, and the third-party files environments use. On the connected side:

```sh
islet airgap mirror islet-release.yaml --out islet-0.1.0.tar
```

Carry the tar and a separate copy of the manifest across. Inside, push the images and the chart to your registry through the registry API (no Docker needed), and copy the binaries out:

```sh
ISLET_REGISTRY_USERNAME=islet ISLET_REGISTRY_PASSWORD=… \
  islet airgap import islet-0.1.0.tar --registry registry.internal/islet \
  --manifest islet-release.yaml --out ./islet-files
```

Each artifact lands at `<--registry>/<its name>`: `registry.internal/islet/islet/islet`, `…/islet/islet-bundle`, `…/islet/postgres`, `…/islet/minio` and the chart at `…/islet/charts/islet`, each with the digest it had outside. Install the chart from there with the images pinned by the manifest's digests:

```sh
helm install islet oci://registry.internal/islet/islet/charts/islet --version 0.1.0 -n islet \
  -f deploy/helm/islet/examples/air-gap.yaml --set image.digest=sha256:… \
  --set kubernetesProvider.bundleImage=registry.internal/islet/islet/islet-bundle:0.1.0@sha256:…
```

`examples/air-gap.yaml` turns the one request the broker makes to the internet on its own, the daily exchange-rate fetch, into fixed rates. Its commented block points the bundled Postgres and MinIO at your registry, for the [all-in-one install](#all-in-one-install) inside the gap. [Air-gapped installs](../air-gap.md) covers the rest: npm packages, environments on other providers, and verifying a bundle.

## Terraform

`deploy/terraform/islet` installs the chart with the `hashicorp/helm` provider and creates its Secrets with `hashicorp/kubernetes`, from the same inputs as the values (`public_url`, `gateway_url`, `auth_providers`, `snapshots`, `kubernetes_provider`, and `values` for anything else):

```hcl
module "islet" {
  source         = "./deploy/terraform/islet"
  public_url     = "https://islet.acme.example"
  gateway_url    = "wss://gw.acme.example"
  keys_secret    = "islet-keys"
  database_url   = var.database_url
  auth_providers = [{ kind = "oidc", id = "company", issuer = "https://login.acme.example", clientId = "islet", clientSecretEnv = "ISLET_OIDC_SECRET" }]
  secret_env     = [{ name = "ISLET_OIDC_SECRET", secretName = "islet-oidc", key = "client-secret" }]
}
```

`source` is the module's directory in a checkout as a relative path (`./…` or `../…`; Terraform copies an absolute path's directory alone, without the chart beside it), or a Git address (`git::https://github.com/heknon/islet.git//deploy/terraform/islet?ref=v0.1.0`). By default it installs the chart next to it, `deploy/helm/islet`, and builds that chart's dependency on the way (`helm dependency update`), so a fresh checkout needs no `helm dependency build` first; `chart` and `chart_version` install one from a registry instead. `bundled_postgres` and `bundled_minio` give the [all-in-one install](#all-in-one-install).

It makes no cloud resources: create the database, the bucket, DNS and certificates with your own modules and pass their outputs in.

Terraform keeps every value it writes into a Secret in its state, in plain text. With this module that is:

| Input | In the state as |
| --- | --- |
| `encryption_key`, `gateway_secret` | the keys Secret, when the module creates it (no `keys_secret`) |
| `postgres_password` | the keys Secret, with `bundled_postgres` |
| `minio_root_user`, `minio_root_password` | the keys Secret, with `bundled_minio` |
| `database_url` (with its password) | the database Secret, when given |

Keep the state where only the people who may read those keys can, encrypted (an S3 backend with KMS, Terraform Cloud), or keep them out of it: make the Secrets yourself or with external-secrets and pass `keys_secret` and `database_secret`, and the state holds only their names. The chart's values in the state carry no secret, since the chart refuses one in them.

## The image

`bun run build:image` builds the control-plane image without Docker: the `islet` binary compiled for linux-x64 and linux-arm64 on the distroless `cc-debian12:nonroot` base (pinned by digest), running as uid 65532 with no shell. The same sources, base and `SOURCE_DATE_EPOCH` give the same digest. It writes an OCI layout and tar to `deploy/image/dist`, which `k3s ctr images import` and `docker load` take; `--push <repository>` uploads it through the registry API. `bun run release:manifest --bundle-image <ref>` then writes the release manifest with the image, the chart, the environment bundle image (pushed beforehand), the bundled services' images and the binaries.

In CI, after the checks:

```yaml
# .github/workflows/release.yml
- run: bun run build:image --push ghcr.io/heknon/islet:${{ github.ref_name }}
  env:
    ISLET_REGISTRY_USERNAME: ${{ github.actor }}
    ISLET_REGISTRY_PASSWORD: ${{ secrets.GITHUB_TOKEN }}
- run: |
    bun packages/bundle/src/build.ts --image --tag ghcr.io/heknon/islet-bundle:${{ github.ref_name }}
    docker push ghcr.io/heknon/islet-bundle:${{ github.ref_name }}
- run: bun run release:manifest --push --bundle-image ghcr.io/heknon/islet-bundle:${{ github.ref_name }}
```

The pod runs with a read-only root file system, all capabilities dropped and the RuntimeDefault seccomp profile; `/tmp` and the data directory are emptyDirs.

## What is verified

`test/kubernetes.e2e.test.ts` runs the chart on k3s: with the bundled Postgres and with an external one, two replicas each, sign-in through an OpenID Connect provider, a real `islet agent` creating, shelling into, pausing and deleting an environment, the in-cluster provider in its own namespace (checked with `kubectl auth can-i`) with metrics on, a replica killed and one drained under an open shell, rolling updates under load, the all-in-one example (an environment, a snapshot to the bundled MinIO and a restore from it), and the same all-in-one install inside an air gap, every image from a registry filled by `islet airgap import`. `deploy/helm/islet/chart.test.ts` renders the chart and checks it against the Kubernetes schemas; `deploy/terraform/islet/module.test.ts` plans the module against a cluster, then applies it from a copy laid out as a fresh checkout (the bundled Postgres and MinIO and the in-cluster provider) and destroys it.
