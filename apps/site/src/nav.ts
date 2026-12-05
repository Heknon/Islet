import { BRAND } from "./site-config.ts";

/**
 * The docs' table of contents: every published page, in reading order. A source is a path under docs/; `api/`
 * pages are generated from docs/api/openapi.json (api.ts). A page in docs/ that is not listed here is not
 * published (docs/design is for the people building Islet), and the build fails on a listed page that is
 * missing, so the two cannot drift apart.
 */
export interface NavSection {
  title: string;
  pages: readonly string[];
}

export const NAV: readonly NavSection[] = [
  { title: "Start", pages: ["index.md", "getting-started.md", "concepts.md"] },
  { title: "Use", pages: ["agent.md", "ci.md", "sdks.md", "webhooks.md", "pricing.md"] },
  {
    title: "Providers",
    pages: ["providers/index.md", "providers/docker.md", "providers/ssh.md", "providers/kubernetes.md", "providers/aws.md", "providers/aws-permissions.md", "providers/hetzner.md"],
  },
  {
    title: `Run ${BRAND}`,
    pages: ["operations/configuration.md", "operations/kubernetes.md", "operations/hosted.md", "operations/telemetry.md", "operations/backups.md", "operations/upgrades.md", "air-gap.md", "zone-plugins.md"],
  },
  { title: "Reference", pages: ["reference/cli.md", "api/index"] },
];

/** Short names for the sidebar where a page's own title is long. */
export const NAV_LABELS: Readonly<Record<string, string>> = {
  "index.md": "Overview",
  "providers/index.md": "Choosing a provider",
  "providers/aws-permissions.md": "AWS permissions",
  "reference/cli.md": "CLI",
  "api/index": "API",
};
