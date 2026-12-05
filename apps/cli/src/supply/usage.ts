export const mirrorUsage = `usage: islet airgap mirror <islet-release.yaml> --out <bundle.tar> [options]

On the connected side of an air gap: fetch every artifact the release
manifest lists, by digest, check each one, and write one tar with the
manifest, an index of sha256 digests, and the artifacts.

  image          fetched from the registry API with every platform, every
                 manifest and blob checked (no Docker needed)
  oci-artifact   fetched from the registry API, every manifest and blob
                 checked
  npm            npm pack <name>@<version>; its sha256 must be the digest
  file           downloaded (https, http or file URL); its sha256 must be
                 the digest

  --out <file>   the bundle to write
  --plain-http   reach every registry in the manifest over plain HTTP (test
                 registries); localhost and 127.0.0.1 always are
  --json         print the bundle's index as JSON

A registry that asks for credentials gets them from Docker's config.json
(auths entries; credential helpers are not run).
`;

export const importUsage = `usage: islet airgap import <bundle.tar> [options]

Inside the air gap: check every artifact in a bundle from islet airgap mirror
against the digests in its manifest and, only when all of them match,
publish them. Any mismatch exits 1 with nothing imported.

  image          pushed to <registry>/<name>:<tag> over the registry API,
                 with the same digest (no Docker needed)
  oci-artifact   pushed to <registry>/<name>:<tag> over the registry API
  npm            npm publish to --npm-registry, or copied to --out
  file           copied to --out (default ./islet-import)

<tag> is the tag in the artifact's ref, else the release version.

  --registry <host[/prefix]>  where images and OCI artifacts go
  --npm-registry <url>        where npm packages go
  --out <dir>                 where files go (default ./islet-import)
  --manifest <trusted.yaml>   compare with a copy of the manifest carried
                              separately (recommended)
  --verify-only               check, and publish nothing
  --plain-http                reach --registry over plain HTTP; localhost and
                              127.0.0.1 always are
  --json                      print what was imported as JSON

--registry's host gets ISLET_REGISTRY_USERNAME and ISLET_REGISTRY_PASSWORD
when it asks for credentials (else Docker's config.json auths entry for it);
no other host is sent them, and nothing prints them.
`;
