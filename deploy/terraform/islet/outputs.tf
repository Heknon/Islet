output "namespace" {
  description = "The namespace the control plane runs in."
  value       = var.namespace
}

output "release" {
  description = "The Helm release name."
  value       = helm_release.islet.name
}

output "keys_secret" {
  description = "The Secret holding encryption-key and gateway-secret. Back it up apart from the database."
  value       = local.keys_secret
}

output "service" {
  description = "The control plane's Service: port 8080 (API, console) and 8081 (gateway)."
  value       = "${strcontains(var.release_name, "islet") ? var.release_name : "${var.release_name}-islet"}.${var.namespace}.svc"
}
