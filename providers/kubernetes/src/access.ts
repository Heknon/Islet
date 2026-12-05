import type { ProviderPermission } from "@islet/protocol";

/**
 * Everything the kubernetes provider may do, as data (next.md section 18): the probe checks each entry with an
 * access review (the connection test), the Terraform module and Helm chart in deploy/ are generated from it
 * (setup.ts), and the console's setup help and the docs list it. A setup can never grant less, or more, than
 * the provider uses.
 *
 * The namespaced entries are all resources a namespace admin holds (OpenShift's `admin` role on a project
 * covers them): the provider needs no CRDs and no cluster-scoped rights to run environments. VolumeSnapshots (a
 * CRD) are only for disk snapshots and disk fork: without them those are off and light ones work, which the
 * probe says. The cluster-scoped entries are reads the disk probe makes to tell why a disk cannot be copied;
 * without them it tries a test copy instead.
 */
export const PERMISSIONS = [
  { name: "pods", need: "required", scope: "namespace", group: "", resource: "pods", verbs: ["create", "get", "list", "patch", "delete"], why: "Each environment is a pod: created, watched, and deleted to pause it." },
  { name: "pods/exec", need: "required", scope: "namespace", group: "", resource: "pods", subresource: "exec", verbs: ["create", "get"], why: "Hands a warm pod its inputs and reads its bootstrap state. The exec runs over a WebSocket, which Kubernetes authorizes as get (create too, from 1.31 on some clusters)." },
  {
    name: "persistentvolumeclaims",
    need: "required",
    scope: "namespace",
    group: "",
    resource: "persistentvolumeclaims",
    verbs: ["create", "get", "list", "patch", "delete"],
    why: "An environment's data disk, kept while it is paused.",
  },
  { name: "secrets", need: "required", scope: "namespace", group: "", resource: "secrets", verbs: ["create", "get", "list", "patch", "update", "delete"], why: "An environment's inputs and credentials, never put in its pod spec." },
  { name: "services", need: "required", scope: "namespace", group: "", resource: "services", verbs: ["create", "get", "patch", "delete"], why: "The address the gateway reaches an environment's runtimes at." },
  { name: "networkpolicies", need: "required", scope: "namespace", group: "networking.k8s.io", resource: "networkpolicies", verbs: ["create", "get", "delete"], why: "Limits what each environment may reach (its network profile)." },
  { name: "events", need: "diagnostics", scope: "namespace", group: "", resource: "events", verbs: ["list"], why: "Explains why a pod did not start (an image pull, scheduling). Without it, failures are reported without their cause." },
  { name: "pods/log", need: "diagnostics", scope: "namespace", group: "", resource: "pods", subresource: "log", verbs: ["get"], why: "Shows a failed container's last lines." },
  {
    name: "volumesnapshots",
    need: "disks",
    scope: "namespace",
    group: "snapshot.storage.k8s.io",
    resource: "volumesnapshots",
    verbs: ["create", "get", "list", "delete"],
    why: "Disk snapshots and disk fork, where the cluster has the VolumeSnapshot API. Without it, light snapshots and light fork still work.",
  },
  {
    name: "storageclasses",
    need: "reads",
    scope: "cluster",
    group: "storage.k8s.io",
    resource: "storageclasses",
    verbs: ["get", "list"],
    why: "Lets the probe read the storage class and its driver. Without it, the probe tries a test clone instead, which can take a minute.",
  },
  { name: "csidrivers", need: "reads", scope: "cluster", group: "storage.k8s.io", resource: "csidrivers", verbs: ["get"], why: "Lets the probe tell whether the storage class's driver can clone disks (only CSI drivers can)." },
  { name: "volumesnapshotclasses", need: "reads", scope: "cluster", group: "snapshot.storage.k8s.io", resource: "volumesnapshotclasses", verbs: ["list"], why: "Lets the probe find the VolumeSnapshotClass for the storage class's driver." },
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** PERMISSIONS as the wire type (ProviderKindView.permissions). */
export const permissionViews = (): ProviderPermission[] => PERMISSIONS.map((p) => ({ ...p, verbs: [...p.verbs] }));

/** The resource as RBAC names it: `pods/exec` for a subresource. */
export const rbacResource = (p: Permission) => ("subresource" in p ? `${p.resource}/${p.subresource}` : p.resource);

/** What turns off without one of an optional group. */
export const WITHOUT: Record<Exclude<Permission["need"], "required">, string> = {
  diagnostics: "failures will be explained without them",
  disks: "disk snapshots and disk fork are off without them; light ones work",
  reads: "the probe tries a test copy instead",
};

const rule = (p: Permission) => `  - apiGroups: ["${p.group}"]\n    resources: ["${rbacResource(p)}"]\n    verbs: [${p.verbs.map((v) => `"${v}"`).join(", ")}]`;

/** A Role granting exactly the namespaced PERMISSIONS, for operators to apply (the console shows it too). */
export function roleYaml(namespace: string, name = "islet-provider"): string {
  const rules = PERMISSIONS.filter((p) => p.scope === "namespace").map(rule);
  return `apiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata:\n  name: ${name}\n  namespace: ${namespace}\nrules:\n${rules.join("\n")}\n`;
}

/** A ClusterRole granting exactly the cluster-scoped reads (optional: the probe works without them, more slowly). */
export function clusterRoleYaml(name: string): string {
  const rules = PERMISSIONS.filter((p) => p.scope === "cluster").map(rule);
  return `apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata:\n  name: ${name}\nrules:\n${rules.join("\n")}\n`;
}
