# Generated from providers/kubernetes/src/access.ts by `bun run generate`. Do not edit: change the permission list instead.
locals {
  labels = {
    "app.kubernetes.io/managed-by" = "terraform"
    "app.kubernetes.io/name"       = "islet-kubernetes"
    "islet-managed"               = "true"
  }
  namespace = var.create_namespace ? kubernetes_namespace_v1.this[0].metadata[0].name : var.namespace
  reads     = "islet-${local.namespace}-${var.service_account}-reads"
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

  # pods: Each environment is a pod: created, watched, and deleted to pause it.
  rule {
    api_groups = [""]
    resources  = ["pods"]
    verbs      = ["create", "get", "list", "patch", "delete"]
  }

  # pods/exec: Hands a warm pod its inputs and reads its bootstrap state. The exec runs over a WebSocket, which Kubernetes authorizes as get (create too, from 1.31 on some clusters).
  rule {
    api_groups = [""]
    resources  = ["pods/exec"]
    verbs      = ["create", "get"]
  }

  # persistentvolumeclaims: An environment's data disk, kept while it is paused.
  rule {
    api_groups = [""]
    resources  = ["persistentvolumeclaims"]
    verbs      = ["create", "get", "list", "patch", "delete"]
  }

  # secrets: An environment's inputs and credentials, never put in its pod spec.
  rule {
    api_groups = [""]
    resources  = ["secrets"]
    verbs      = ["create", "get", "list", "patch", "update", "delete"]
  }

  # services: The address the gateway reaches an environment's runtimes at.
  rule {
    api_groups = [""]
    resources  = ["services"]
    verbs      = ["create", "get", "patch", "delete"]
  }

  # networkpolicies: Limits what each environment may reach (its network profile).
  rule {
    api_groups = ["networking.k8s.io"]
    resources  = ["networkpolicies"]
    verbs      = ["create", "get", "delete"]
  }

  # events: Explains why a pod did not start (an image pull, scheduling). Without it, failures are reported without their cause.
  dynamic "rule" {
    for_each = var.diagnostics ? [1] : []
    content {
      api_groups = [""]
      resources  = ["events"]
      verbs      = ["list"]
    }
  }

  # pods/log: Shows a failed container's last lines.
  dynamic "rule" {
    for_each = var.diagnostics ? [1] : []
    content {
      api_groups = [""]
      resources  = ["pods/log"]
      verbs      = ["get"]
    }
  }

  # volumesnapshots: Disk snapshots and disk fork, where the cluster has the VolumeSnapshot API. Without it, light snapshots and light fork still work.
  dynamic "rule" {
    for_each = var.disks ? [1] : []
    content {
      api_groups = ["snapshot.storage.k8s.io"]
      resources  = ["volumesnapshots"]
      verbs      = ["create", "get", "list", "delete"]
    }
  }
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

  # storageclasses: Lets the probe read the storage class and its driver. Without it, the probe tries a test clone instead, which can take a minute.
  rule {
    api_groups = ["storage.k8s.io"]
    resources  = ["storageclasses"]
    verbs      = ["get", "list"]
  }

  # csidrivers: Lets the probe tell whether the storage class's driver can clone disks (only CSI drivers can).
  rule {
    api_groups = ["storage.k8s.io"]
    resources  = ["csidrivers"]
    verbs      = ["get"]
  }

  # volumesnapshotclasses: Lets the probe find the VolumeSnapshotClass for the storage class's driver.
  rule {
    api_groups = ["snapshot.storage.k8s.io"]
    resources  = ["volumesnapshotclasses"]
    verbs      = ["list"]
  }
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
    name      = "${var.service_account}-token"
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
