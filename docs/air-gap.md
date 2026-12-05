# Air-gapped installs

Islet runs inside networks with no route to the internet. At runtime it pulls no `latest` tag and checks for no updates. The one request it makes on its own by default, for the European Central Bank's exchange rates, is turned off with one setting, shown below. These docs are served by the broker itself, so they are there too.

Getting Islet in is a two-step transfer: on a connected machine you fetch and verify every artifact of a release into one file, carry that file across, and inside you verify every artifact again before anything is published.

## The release manifest

A release manifest lists every artifact a release needs, each pinned by SHA-256 digest: images, OCI artifacts, npm packages and plain files. Each release's manifest starts with Islet's own artifacts: the control-plane image (amd64 and arm64), the Helm chart as an OCI artifact, the environment bundle image, the images of the chart's bundled Postgres and MinIO, and the `islet` CLI and agent binaries. The third-party files environments use follow, as listed in `examples/release/islet-release.yaml`:

```yaml
apiVersion: islet/1
kind: Release
version: 0.1.0
artifacts:
  - name: islet/islet
    kind: image
    ref: ghcr.io/heknon/islet:0.1.0@sha256:9a9f9c9e6a314d5ffebaa48c247c05562481b6403aeb104ff1197ff2210080f4
    digest: sha256:9a9f9c9e6a314d5ffebaa48c247c05562481b6403aeb104ff1197ff2210080f4
  - name: islet/charts/islet
    kind: oci-artifact
    ref: ghcr.io/heknon/charts/islet:0.1.0@sha256:0f59d2ac681951b5051ea53fa177ff3b781b06aa39a9cfb21a78c74ba81567f6
    digest: sha256:0f59d2ac681951b5051ea53fa177ff3b781b06aa39a9cfb21a78c74ba81567f6
  - name: islet/islet-bundle
    kind: image
    ref: ghcr.io/heknon/islet-bundle:0.1.0@sha256:d2d72f3e7c9cb325e431cd05bda7e929ac94c4ea99888b6a05ea3b28defb4aa0
    digest: sha256:d2d72f3e7c9cb325e431cd05bda7e929ac94c4ea99888b6a05ea3b28defb4aa0
  - name: islet/postgres
    kind: image
    ref: mirror.gcr.io/library/postgres:16.6@sha256:557fea37a744d5f4c8faab304b0a90858b53ab119735a88c131fd19dab802f36
    digest: sha256:557fea37a744d5f4c8faab304b0a90858b53ab119735a88c131fd19dab802f36
  - name: islet/minio
    kind: image
    ref: mirror.gcr.io/bitnamilegacy/minio:2024.11.7@sha256:81cd091fb9f14b2e9e9bfa6dbc2bf2d46fdd5eafa6c5e7c9213baf4256ff13d6
    digest: sha256:81cd091fb9f14b2e9e9bfa6dbc2bf2d46fdd5eafa6c5e7c9213baf4256ff13d6
  - name: islet-linux-x64
    kind: file
    ref: https://github.com/heknon/islet/releases/download/v0.1.0/islet-linux-x64
    digest: sha256:d8a5b4e7b9ab7cd1f8d458210122b749fbe44f69cd60d66884a31977b96194f2
  - name: gh_2.105.0_linux_amd64.tar.gz
    kind: file
    ref: https://github.com/cli/cli/releases/download/v2.105.0/gh_2.105.0_linux_amd64.tar.gz
    digest: sha256:79e7ab5db738c48777b696e374f8b428f0647debfb424f44d2f426370407fe2f
```

`bun run release:manifest --bundle-image <ref>` writes it from a build (`deploy/release/manifest.ts`): the image from `bun run build:image`, the chart packed so the same sources give the same digest, the bundle image at the digest its registry has, the Postgres and MinIO images as the chart's `values.yaml` pins them, and the binaries' digests. The chart's digest above is this checkout's, and the Postgres and MinIO ones are what its `values.yaml` pins (a test checks all three). The image and the binary carry these docs inside them, so theirs are from a build of the commit before the one that wrote these lines, and the bundle image's from one local build. Take every digest from the manifest of the release you install.

Carry a copy of the manifest across separately, by a channel you trust, so the inside can check the bundle against it and not only against the manifest inside the bundle.

## On the connected side

```sh
islet airgap mirror islet-release.yaml --out islet-0.1.0.tar
```

`islet airgap mirror` fetches each artifact by its digest and checks it: images and OCI artifacts from the registry API, with every platform, manifest and blob checked; npm packages with `npm pack`; files by download. Neither side needs Docker. It writes one tar with the manifest, an index of digests and the artifacts. Any mismatch stops it. A registry that asks for credentials gets them from Docker's `config.json` (its `auths` entries; credential helpers are not run).

## Inside the air gap

Check the bundle first without publishing anything:

```sh
islet airgap import islet-0.1.0.tar --manifest trusted/islet-release.yaml --verify-only
```

Then publish to your internal registries:

```sh
islet airgap import islet-0.1.0.tar --manifest trusted/islet-release.yaml --registry registry.internal/islet --npm-registry https://npm.internal/ --out /srv/islet-files
```

Images and OCI artifacts go to `--registry` through the registry API, with the digests they had outside (an image keeps its multi-platform index), npm packages to `--npm-registry`, and files to `--out`. Every digest is checked before anything is pushed; one mismatch exits 1 with nothing imported. A bundle made by an older `islet airgap mirror`, with images saved by Docker, imports the same way.

When the registry asks for credentials, set them for that one host:

```sh
ISLET_REGISTRY_USERNAME=islet ISLET_REGISTRY_PASSWORD=… islet airgap import islet-0.1.0.tar --registry registry.internal/islet --manifest trusted/islet-release.yaml
```

They go to `--registry`'s host and nowhere else, and are never printed or logged; without them, a `config.json` entry for that host is used.

## Run Islet inside

On Kubernetes, install the chart from your registry with the image pinned by its digest: [Kubernetes](operations/kubernetes.md#air-gapped-install) has the commands, and `deploy/helm/islet/examples/air-gap.yaml` the values. Elsewhere, run the `islet` binary from `--out`.

Point the broker and its providers at the internal copies:

- the bundle image or directory, from your registry or `--out`;
- base images on an internal registry, allowed in `policy.yaml` under `images`;
- an Artifactory instance for packages, set once under `artifactory` in `policy.yaml`, so `pip`, `npm`, `apt` and the other package managers in environments use only its approved repositories;
- your corporate CA under `ca` in `policy.yaml`, which environments add to their trust stores.

One setting in `broker.yaml` needs a value of its own without the internet: the exchange rates. By default the broker fetches the European Central Bank's daily reference rates (`source: ecb`) from `www.ecb.europa.eu`, at most once a day. Set fixed rates instead:

```yaml
# broker.yaml
cost:
  exchangeRates:
    source: fixed
    asOf: "2026-11-28"
    perUsd: { EUR: 0.94 }
```

Or set `source: none`, and amounts in other currencies, such as Hetzner's euros, stay unpriced. Left at `ecb` inside an air gap, the broker keeps trying, logs one warning and leaves those amounts unpriced. Cost estimates fall back to the bundled sample prices, which need no network.

## The Kubernetes provider in restricted clusters

The Kubernetes provider needs no CRDs, no operator and no cluster-scoped rights, and runs under OpenShift's restricted SCC and Pod Security `restricted`. See [Kubernetes and OpenShift](providers/kubernetes.md).
