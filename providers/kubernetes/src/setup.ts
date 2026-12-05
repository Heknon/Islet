import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PERMISSIONS, rbacResource, type Permission } from "./access.ts";

/**
 * The setup artifacts for a Kubernetes or OpenShift backend (next.md section 18), generated from PERMISSIONS:
 * the Terraform module `islet-kubernetes` and the Helm chart of the same name, in deploy/. Both create the
 * same objects with the same values: a service account, a Role with exactly the namespaced permissions, an
 * optional ClusterRole with the probe's cluster-wide reads, a long-lived token for it, and optionally the
 * namespace and a VolumeSnapshotClass.
 *
 * `bun run generate` writes them; setup.test.ts fails (and so `bun run check`) when the files on disk differ
 * from what this renders, so a setup can never grant less, or more, than the provider uses.
 */

const SOURCE = "providers/kubernetes/src/access.ts";
const NOTICE = `Generated from ${SOURCE} by \`bun run generate\`. Do not edit: change the permission list instead.`;
const VERSION = "0.1.0";

/** The optional groups, by their switch: each turns off what WITHOUT says. */
const GROUPS = {
  diagnostics: "events and pods/log: lets Islet explain why an environment failed to start.",
  disks: "volumesnapshots: disk snapshots and disk fork where the cluster has the VolumeSnapshot API.",
  reads: "storageclasses, csidrivers and volumesnapshotclasses (a ClusterRole): lets the probe tell why a disk cannot be copied, without a test copy.",
} as const;

const quote = (values: readonly string[]) => values.map((v) => `"${v}"`).join(", ");
const namespaced = PERMISSIONS.filter((p) => p.scope === "namespace");
const clusterWide = PERMISSIONS.filter((p) => p.scope === "cluster");

// ---- Helm ----

function helmRule(p: Permission, indent = ""): string {
  return `${indent}  # ${p.name}: ${p.why}\n${indent}  - apiGroups: [${quote([p.group])}]\n${indent}    resources: [${quote([rbacResource(p)])}]\n${indent}    verbs: [${quote(p.verbs)}]`;
}

function helmRules(list: readonly Permission[]): string {
  return list
    .map((p) => (p.need === "required" || p.need === "reads" ? helmRule(p) : `  {{- if .Values.permissions.${p.need} }}\n${helmRule(p)}\n  {{- end }}`))
    .join("\n");
}

const LABELS = `  labels:\n    app.kubernetes.io/managed-by: {{ .Release.Service }}\n    app.kubernetes.io/name: islet-kubernetes\n    islet-managed: "true"`;

function helmChart(): Record<string, string> {
  const files: Record<string, string> = {};
  files["Chart.yaml"] = `# ${NOTICE}
apiVersion: v2
name: islet-kubernetes
description: A service account with exactly the access Islet's kubernetes provider needs in one namespace.
type: application
version: ${VERSION}
appVersion: "${VERSION}"
`;
  files["values.yaml"] = `# ${NOTICE}

namespace:
  # The namespace environments run in. Empty: the release's namespace. A template, so a parent chart can name it
  # after its release ("{{ .Release.Name }}-environments").
  name: ""
  # Create it here (or use helm install --create-namespace).
  create: false

serviceAccount:
  # The identity Islet signs in as. The Role and its binding take this name too.
  name: islet
  # Make the account, its RoleBindings and token. Off when a parent chart binds the Role to an account of its own.
  create: true

# Optional permissions. The required ones are always granted.
permissions:
  # ${GROUPS.diagnostics}
  diagnostics: true
  # ${GROUPS.disks}
  disks: true
  # ${GROUPS.reads}
  reads: true

token:
  # A long-lived token Secret for the service account, to give Islet.
  create: true

volumeSnapshotClass:
  # A VolumeSnapshotClass for a CSI driver, for disk snapshots. Needs the external-snapshotter CRDs.
  create: false
  name: islet
  driver: ""
  deletionPolicy: Delete
`;
  files["templates/_helpers.tpl"] = `{{/* ${NOTICE} */}}
{{- define "islet.namespace" -}}
{{- default .Release.Namespace (tpl .Values.namespace.name .) -}}
{{- end -}}
`;
  files["templates/namespace.yaml"] = `{{- if .Values.namespace.create }}
apiVersion: v1
kind: Namespace
metadata:
  name: {{ include "islet.namespace" . }}
${LABELS}
{{- end }}
`;
  files["templates/serviceaccount.yaml"] = `{{- if .Values.serviceAccount.create }}
apiVersion: v1
kind: ServiceAccount
metadata:
  name: {{ .Values.serviceAccount.name }}
  namespace: {{ include "islet.namespace" . }}
${LABELS}
{{- end }}
`;
  files["templates/role.yaml"] = `# ${NOTICE}
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: {{ .Values.serviceAccount.name }}
  namespace: {{ include "islet.namespace" . }}
${LABELS}
rules:
${helmRules(namespaced)}
{{- if .Values.serviceAccount.create }}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: {{ .Values.serviceAccount.name }}
  namespace: {{ include "islet.namespace" . }}
${LABELS}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: {{ .Values.serviceAccount.name }}
subjects:
  - kind: ServiceAccount
    name: {{ .Values.serviceAccount.name }}
    namespace: {{ include "islet.namespace" . }}
{{- end }}
`;
  files["templates/clusterrole.yaml"] = `# ${NOTICE}
{{- if .Values.permissions.reads }}
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: islet-{{ include "islet.namespace" . }}-{{ .Values.serviceAccount.name }}-reads
${LABELS}
rules:
${helmRules(clusterWide)}
{{- if .Values.serviceAccount.create }}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: islet-{{ include "islet.namespace" . }}-{{ .Values.serviceAccount.name }}-reads
${LABELS}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: islet-{{ include "islet.namespace" . }}-{{ .Values.serviceAccount.name }}-reads
subjects:
  - kind: ServiceAccount
    name: {{ .Values.serviceAccount.name }}
    namespace: {{ include "islet.namespace" . }}
{{- end }}
{{- end }}
`;
  files["templates/token.yaml"] = `{{- if and .Values.serviceAccount.create .Values.token.create }}
apiVersion: v1
kind: Secret
type: kubernetes.io/service-account-token
metadata:
  name: {{ .Values.serviceAccount.name }}-token
  namespace: {{ include "islet.namespace" . }}
  annotations:
    kubernetes.io/service-account.name: {{ .Values.serviceAccount.name }}
${LABELS}
{{- end }}
`;
  files["templates/volumesnapshotclass.yaml"] = `{{- if .Values.volumeSnapshotClass.create }}
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshotClass
metadata:
  name: {{ .Values.volumeSnapshotClass.name }}
${LABELS}
driver: {{ required "volumeSnapshotClass.driver names the CSI driver" .Values.volumeSnapshotClass.driver }}
deletionPolicy: {{ .Values.volumeSnapshotClass.deletionPolicy }}
{{- end }}
`;
  files["templates/NOTES.txt"] = `Islet's identity is ready in namespace {{ include "islet.namespace" . }}.
{{- if .Values.token.create }}

Its token, to paste into Islet (Providers, Add provider, Service account token):

  kubectl get secret {{ .Values.serviceAccount.name }}-token -n {{ include "islet.namespace" . }} -o jsonpath='{.data.token}' | base64 -d
{{- end }}

Then: islet provider add kubernetes --set namespace={{ include "islet.namespace" . }}
`;
  return Object.fromEntries(Object.entries(files).map(([name, text]) => [`deploy/helm/islet-kubernetes/${name}`, text]));
}

// ---- Terraform ----

function tfRule(p: Permission, indent: string): string {
  return [
    `${indent}# ${p.name}: ${p.why}`,
    `${indent}rule {`,
    `${indent}  api_groups = [${quote([p.group])}]`,
    `${indent}  resources  = [${quote([rbacResource(p)])}]`,
    `${indent}  verbs      = [${quote(p.verbs)}]`,
    `${indent}}`,
  ].join("\n");
}

function tfRules(list: readonly Permission[]): string {
  return list
    .map((p) => {
      if (p.need === "required" || p.need === "reads") return tfRule(p, "  ");
      return [
        `  # ${p.name}: ${p.why}`,
        `  dynamic "rule" {`,
        `    for_each = var.${p.need} ? [1] : []`,
        `    content {`,
        `      api_groups = [${quote([p.group])}]`,
        `      resources  = [${quote([rbacResource(p)])}]`,
        `      verbs      = [${quote(p.verbs)}]`,
        `    }`,
        `  }`,
      ].join("\n");
    })
    .join("\n\n");
}

function terraformModule(): Record<string, string> {
  const files: Record<string, string> = {};
  files["versions.tf"] = `# ${NOTICE}
terraform {
  required_version = ">= 1.5"
  required_providers {
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = ">= 2.23"
    }
  }
}
`;
  files["variables.tf"] = `# ${NOTICE}
variable "namespace" {
  description = "The namespace environments run in."
  type        = string
}

variable "create_namespace" {
  description = "Create the namespace here."
  type        = bool
  default     = false
}

variable "service_account" {
  description = "The identity Islet signs in as. The Role and its binding take this name too."
  type        = string
  default     = "islet"
}

variable "diagnostics" {
  description = "${GROUPS.diagnostics}"
  type        = bool
  default     = true
}

variable "disks" {
  description = "${GROUPS.disks}"
  type        = bool
  default     = true
}

variable "reads" {
  description = "${GROUPS.reads}"
  type        = bool
  default     = true
}

variable "create_token" {
  description = "A long-lived token Secret for the service account, to give Islet."
  type        = bool
  default     = true
}

variable "volume_snapshot_class" {
  description = "A VolumeSnapshotClass for a CSI driver, for disk snapshots. Needs the external-snapshotter CRDs."
  type = object({
    name            = string
    driver          = string
    deletion_policy = optional(string, "Delete")
  })
  default = null
}
`;
  files["main.tf"] = `# ${NOTICE}
locals {
  labels = {
    "app.kubernetes.io/managed-by" = "terraform"
    "app.kubernetes.io/name"       = "islet-kubernetes"
    "islet-managed"               = "true"
  }
  namespace = var.create_namespace ? kubernetes_namespace_v1.this[0].metadata[0].name : var.namespace
  reads     = "islet-\${local.namespace}-\${var.service_account}-reads"
}

resource "kubernetes_namespace_v1" "this" {
  count = var.create_namespace ? 1 : 0
  metadata {
    name   = var.namespace
    labels = local.labels
  }
}

resource "kubernetes_service_account_v1" "islet" {
  metadata {
    name      = var.service_account
    namespace = local.namespace
    labels    = local.labels
  }
}

resource "kubernetes_role_v1" "islet" {
  metadata {
    name      = var.service_account
    namespace = local.namespace
    labels    = local.labels
  }

${tfRules(namespaced)}
}

resource "kubernetes_role_binding_v1" "islet" {
  metadata {
    name      = var.service_account
    namespace = local.namespace
    labels    = local.labels
  }
  role_ref {
    api_group = "rbac.authorization.k8s.io"
    kind      = "Role"
    name      = kubernetes_role_v1.islet.metadata[0].name
  }
  subject {
    kind      = "ServiceAccount"
    name      = kubernetes_service_account_v1.islet.metadata[0].name
    namespace = local.namespace
  }
}

resource "kubernetes_cluster_role_v1" "reads" {
  count = var.reads ? 1 : 0
  metadata {
    name   = local.reads
    labels = local.labels
  }

${tfRules(clusterWide)}
}

resource "kubernetes_cluster_role_binding_v1" "reads" {
  count = var.reads ? 1 : 0
  metadata {
    name   = local.reads
    labels = local.labels
  }
  role_ref {
    api_group = "rbac.authorization.k8s.io"
    kind      = "ClusterRole"
    name      = kubernetes_cluster_role_v1.reads[0].metadata[0].name
  }
  subject {
    kind      = "ServiceAccount"
    name      = kubernetes_service_account_v1.islet.metadata[0].name
    namespace = local.namespace
  }
}

resource "kubernetes_secret_v1" "token" {
  count = var.create_token ? 1 : 0
  metadata {
    name      = "\${var.service_account}-token"
    namespace = local.namespace
    labels    = local.labels
    annotations = {
      "kubernetes.io/service-account.name" = kubernetes_service_account_v1.islet.metadata[0].name
    }
  }
  type                           = "kubernetes.io/service-account-token"
  wait_for_service_account_token = true
}

resource "kubernetes_manifest" "volume_snapshot_class" {
  count = var.volume_snapshot_class == null ? 0 : 1
  manifest = {
    apiVersion     = "snapshot.storage.k8s.io/v1"
    kind           = "VolumeSnapshotClass"
    metadata       = { name = var.volume_snapshot_class.name, labels = local.labels }
    driver         = var.volume_snapshot_class.driver
    deletionPolicy = var.volume_snapshot_class.deletion_policy
  }
}
`;
  files["outputs.tf"] = `# ${NOTICE}
# Exactly what a islet_provider resource of kind kubernetes needs, with the cluster's API server.

output "namespace" {
  description = "The namespace environments run in."
  value       = local.namespace
}

output "service_account" {
  description = "The identity Islet signs in as."
  value       = kubernetes_service_account_v1.islet.metadata[0].name
}

output "token" {
  description = "The service account's token (auth.token)."
  value       = var.create_token ? kubernetes_secret_v1.token[0].data["token"] : null
  sensitive   = true
}

output "ca_certificate" {
  description = "The cluster's CA certificate (caCertificate)."
  value       = var.create_token ? kubernetes_secret_v1.token[0].data["ca.crt"] : null
}
`;
  return Object.fromEntries(Object.entries(files).map(([name, text]) => [`deploy/terraform/islet-kubernetes/${name}`, text]));
}

/** Every generated file, by its path from the repository root. */
export function setupFiles(): Record<string, string> {
  return { ...helmChart(), ...terraformModule() };
}

/** The repository root, from this file. */
export const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

/** The directories setupFiles generates whole: every file in them is generated. */
export const SETUP_DIRS = ["deploy/helm/islet-kubernetes", "deploy/terraform/islet-kubernetes"];

/** Files under SETUP_DIRS that setupFiles does not render: a hand-added template would grant what the list does not. */
export function extraSetupFiles(root = REPO_ROOT): string[] {
  const generated = new Set(Object.keys(setupFiles()));
  const walk = (dir: string): string[] => {
    let entries;
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      return [];
    }
    return entries.flatMap((entry) => (entry.isDirectory() ? walk(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]));
  };
  return SETUP_DIRS.flatMap(walk)
    .filter((path) => !generated.has(path))
    .sort();
}

/** The generated files whose text on disk differs from what setupFiles renders (missing ones included), and any file there that is not generated. */
export function staleSetupFiles(root = REPO_ROOT): string[] {
  const stale = Object.entries(setupFiles())
    .filter(([path, text]) => {
      try {
        return readFileSync(join(root, path), "utf8") !== text;
      } catch {
        return true;
      }
    })
    .map(([path]) => path);
  return [...stale, ...extraSetupFiles(root)];
}

if (import.meta.main) {
  for (const path of extraSetupFiles()) rmSync(join(REPO_ROOT, path));
  for (const [path, text] of Object.entries(setupFiles())) {
    mkdirSync(dirname(join(REPO_ROOT, path)), { recursive: true });
    writeFileSync(join(REPO_ROOT, path), text);
  }
  console.log(`wrote ${Object.keys(setupFiles()).length} files under deploy/`);
}
