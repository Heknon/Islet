# Upgrades

Upgrading Islet means replacing the `islet` binary (or image) the broker, the gateway and the providers run, and rebuilding the bundle environments mount. The database schema migrates itself when the new broker starts. On Kubernetes, `helm upgrade` replaces the replicas one at a time with no gap: [Kubernetes](kubernetes.md#upgrades).

Islet is pre-alpha. Read the release notes before each upgrade, since the `islet/1` protocol may still change before 1.0.

## Before you start

1. [Back up](backups.md) the database and check you have the encryption key.
2. Build the new release, or carry it across the air gap with `islet airgap mirror` and `islet airgap import`.

## Upgrade the broker

Stop the broker, replace the binary, and start it again with the same configuration:

```sh
islet server start --config /etc/islet/broker.yaml
```

At startup the broker applies any new schema migrations, each once, in its own transaction, under a Postgres advisory lock. Several replicas can start together: one applies the migrations and the others wait. Migrations only add; a released one is never edited.

The console and these docs are built into the binary, so they upgrade with it. An upgraded binary removes the console files of the version it replaced.

## Upgrade the bundle

Environments mount the bundle read-only at `/opt/islet`. Build the new one and point the providers at it, as a directory (`ISLET_DOCKER_BUNDLE_DIR` and the like) or an image tag (`bundleImage`):

```sh
bun packages/bundle/src/build.ts --image --tag registry.internal/islet-bundle:0.2.0
```

Give the new bundle a new directory or tag instead of overwriting the old one, so nothing changes under a running environment. Environments created after the change get the new bundle; keep the old one until the environments that use it are gone.

## Providers and the gateway

Built-in providers run as `islet provider serve <kind>`, so they upgrade with the binary. A provider you serve over HTTP, or a gateway you run on its own, needs the new binary too; restart them after the broker.

## Check the upgrade

```sh
islet --version
islet whoami
islet provider list
```

`GET /readyz` on the broker should report every check as `ok`.
