# The Islet control plane on Kubernetes: the deploy/helm/islet chart through the helm provider, plus the Secrets it
# reads. Cloud resources (a managed Postgres, a bucket, DNS, certificates) are out of scope: create them with your
# own modules and pass their outputs in. docs/operations/kubernetes.md#terraform.

locals {
  # path.module: a relative default would resolve against the root module's directory, not this one.
  chart           = var.chart != "" ? var.chart : "${path.module}/../../helm/islet"
  local_chart     = !startswith(local.chart, "oci://") && var.chart_version == ""
  create_keys     = var.keys_secret == ""
  keys_secret     = local.create_keys ? "${var.release_name}-keys" : var.keys_secret
  create_database = var.database_url != ""
  database_secret = local.create_database ? "${var.release_name}-database-url" : var.database_secret

  values = {
    replicaCount       = var.replicas
    instanceName       = var.instance_name
    publicUrl          = var.public_url
    gatewayUrl         = var.gateway_url
    image              = { repository = var.image_repository, tag = var.image_tag, digest = var.image_digest }
    keys               = { existingSecret = local.keys_secret }
    database           = { existingSecret = local.database_secret }
    postgres           = { bundled = { enabled = var.bundled_postgres } }
    minio              = { bundled = { enabled = var.bundled_minio } }
    auth               = { admins = var.admins, providers = var.auth_providers }
    secretEnv          = var.secret_env
    snapshots          = var.snapshots
    exchangeRates      = var.exchange_rates
    kubernetesProvider = { enabled = var.kubernetes_provider }
  }
}

resource "kubernetes_namespace_v1" "islet" {
  count = var.create_namespace ? 1 : 0
  metadata {
    name = var.namespace
  }
}

resource "kubernetes_secret_v1" "keys" {
  count = local.create_keys ? 1 : 0
  metadata {
    name      = local.keys_secret
    namespace = var.namespace
  }
  data = merge(
    { "encryption-key" = var.encryption_key, "gateway-secret" = var.gateway_secret },
    var.bundled_postgres ? { "postgres-password" = var.postgres_password } : {},
    var.bundled_minio ? { "minio-root-user" = var.minio_root_user, "minio-root-password" = var.minio_root_password } : {},
  )
  depends_on = [kubernetes_namespace_v1.islet]

  lifecycle {
    precondition {
      condition     = length(var.encryption_key) >= 44 && length(var.gateway_secret) >= 32
      error_message = "Set keys_secret, or encryption_key (openssl rand -base64 32) and gateway_secret (openssl rand -hex 32)."
    }
    precondition {
      condition     = !var.bundled_postgres || length(var.postgres_password) >= 16
      error_message = "bundled_postgres needs postgres_password (16 or more URL-safe characters)."
    }
    precondition {
      condition     = !var.bundled_minio || (length(var.minio_root_password) >= 16 && length(var.minio_root_user) >= 3)
      error_message = "bundled_minio needs minio_root_password (16 or more characters) and minio_root_user (3 or more)."
    }
  }
}

resource "kubernetes_secret_v1" "database" {
  count = local.create_database ? 1 : 0
  metadata {
    name      = local.database_secret
    namespace = var.namespace
  }
  data       = { url = var.database_url }
  depends_on = [kubernetes_namespace_v1.islet]
}

resource "helm_release" "islet" {
  name      = var.release_name
  namespace = var.namespace
  chart     = local.chart
  version   = var.chart_version == "" ? null : var.chart_version
  # A path chart's islet-kubernetes dependency is a file:// one: build it into charts/, as helm dependency build would.
  dependency_update = local.local_chart
  wait              = var.wait
  timeout           = var.timeout

  # With bundled Postgres the chart builds the URL itself; otherwise it reads database_secret.
  values = concat([yamlencode(var.bundled_postgres ? merge(local.values, { database = { existingSecret = "" } }) : local.values)], var.values)

  depends_on = [kubernetes_namespace_v1.islet, kubernetes_secret_v1.keys, kubernetes_secret_v1.database]

  lifecycle {
    precondition {
      condition     = length([for on in [var.database_url != "", var.database_secret != "", var.bundled_postgres] : on if on]) == 1
      error_message = "Set exactly one of database_url, database_secret or bundled_postgres."
    }
  }
}
