# Inputs mirror the chart's values (deploy/helm/islet/values.yaml); `values` passes anything else through.

variable "namespace" {
  description = "The namespace the control plane runs in."
  type        = string
  default     = "islet"
}

variable "create_namespace" {
  description = "Create the namespace here."
  type        = bool
  default     = true
}

variable "release_name" {
  description = "The Helm release name."
  type        = string
  default     = "islet"
}

variable "chart" {
  description = "The chart: an OCI reference such as oci://registry.example.com/islet/charts/islet, or a path. Empty: the chart next to this module (deploy/helm/islet), whose dependency the release builds (helm dependency update)."
  type        = string
  default     = ""
}

variable "chart_version" {
  description = "The chart version, for an OCI or repository chart. Empty for a path."
  type        = string
  default     = ""
}

variable "image_repository" {
  description = "The control-plane image repository, e.g. a mirror in an air-gapped registry."
  type        = string
  default     = "ghcr.io/heknon/islet"
}

variable "image_tag" {
  description = "The image tag. Empty: the chart's appVersion."
  type        = string
  default     = ""
}

variable "image_digest" {
  description = "sha256:… from the release manifest. Pins the image and wins over image_tag."
  type        = string
  default     = ""
  validation {
    condition     = var.image_digest == "" || can(regex("^sha256:[0-9a-f]{64}$", var.image_digest))
    error_message = "image_digest is sha256: followed by 64 hex characters."
  }
}

variable "replicas" {
  description = "Control-plane replicas. Two or more for rolling updates with no gap."
  type        = number
  default     = 2
}

variable "instance_name" {
  description = "A name for this instance, shown in the console and the CLI."
  type        = string
  default     = "islet"
}

variable "public_url" {
  description = "Where people, the CLI and agents reach the API and the console (https://…)."
  type        = string
}

variable "gateway_url" {
  description = "Where people reach environments (wss://…), on a host name other than public_url's."
  type        = string
}

variable "keys_secret" {
  description = "An existing Secret with encryption-key and gateway-secret. Empty: this module creates one from encryption_key and gateway_secret."
  type        = string
  default     = ""
}

variable "encryption_key" {
  description = "32 random bytes, base64 (openssl rand -base64 32). Used only when keys_secret is empty. It is kept in the Terraform state: protect the state, or create the Secret outside Terraform and set keys_secret."
  type        = string
  default     = ""
  sensitive   = true
}

variable "gateway_secret" {
  description = "At least 32 random characters (openssl rand -hex 32). Used only when keys_secret is empty; kept in the Terraform state."
  type        = string
  default     = ""
  sensitive   = true
}

variable "database_url" {
  description = "postgres://user:password@host:5432/islet. This module puts it in a Secret. Leave empty with database_secret or bundled_postgres."
  type        = string
  default     = ""
  sensitive   = true
}

variable "database_secret" {
  description = "An existing Secret holding the database URL under the key url (e.g. made by external-secrets)."
  type        = string
  default     = ""
}

variable "bundled_postgres" {
  description = "Run a single Postgres pod from the chart. For evaluation only: no backups, no failover. Needs postgres-password in the keys Secret."
  type        = bool
  default     = false
}

variable "postgres_password" {
  description = "The bundled Postgres password, stored in the keys Secret this module creates. Hex or URL-safe characters."
  type        = string
  default     = ""
  sensitive   = true
}

variable "bundled_minio" {
  description = "Run a single MinIO pod from the chart as the snapshot store (snapshots must stay { store = \"none\" }). No backups. Needs minio_root_user and minio_root_password."
  type        = bool
  default     = false
}

variable "minio_root_user" {
  description = "The bundled MinIO's root user, stored in the keys Secret this module creates."
  type        = string
  default     = "islet"
}

variable "minio_root_password" {
  description = "The bundled MinIO's root password (16 or more characters), stored in the keys Secret this module creates."
  type        = string
  default     = ""
  sensitive   = true
}

variable "auth_providers" {
  description = "broker.yaml's auth.providers (oidc, ldap, password). Secrets by name: clientSecretEnv naming a variable that secret_env sets."
  type        = any
  default     = []
}

variable "admins" {
  description = "Operator admins: user ids, or provider:subject."
  type        = list(string)
  default     = []
}

variable "secret_env" {
  description = "Environment variables from Secrets: [{ name, secretName, key }], e.g. the OIDC client secret."
  type        = list(object({ name = string, secretName = string, key = string }))
  default     = []
}

variable "snapshots" {
  description = "The chart's snapshots value: { store = \"none\" | \"s3\" | \"pvc\", s3 = {...}, pvc = {...} }."
  type        = any
  default     = { store = "none" }
}

variable "kubernetes_provider" {
  description = "Also run the in-cluster Kubernetes provider (broker custody), with the islet-kubernetes RBAC."
  type        = bool
  default     = false
}

variable "exchange_rates" {
  description = "cost.exchangeRates. The default (ecb) is the control plane's one outbound call; air-gapped installs set { source = \"fixed\", asOf = \"…\", perUsd = {…} } or { source = \"none\" }."
  type        = any
  default     = { source = "ecb" }
}

variable "values" {
  description = "More chart values as YAML documents, applied after this module's own (later wins)."
  type        = list(string)
  default     = []
}

variable "wait" {
  description = "Wait for the rollout to finish."
  type        = bool
  default     = true
}

variable "timeout" {
  description = "Seconds to wait for the rollout."
  type        = number
  default     = 600
}
