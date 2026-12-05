{{/* The release's name for everything it makes, at most 63 characters. */}}
{{- define "islet.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "islet.selectorLabels" -}}
app.kubernetes.io/name: islet
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: control-plane
{{- end -}}

{{- define "islet.labels" -}}
{{ include "islet.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{- define "islet.image" -}}
{{- if .Values.image.digest -}}
{{ .Values.image.repository }}@{{ .Values.image.digest }}
{{- else -}}
{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}
{{- end -}}
{{- end -}}

{{- define "islet.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "islet.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "islet.keysSecret" -}}
{{- required "keys.existingSecret is required: a Secret with encryption-key and gateway-secret, made once with kubectl create secret (docs/operations/kubernetes.md). The chart never generates keys." .Values.keys.existingSecret -}}
{{- end -}}

{{/* The Secret and key holding the database URL. */}}
{{- define "islet.databaseSecret" -}}
{{- if .Values.database.existingSecret -}}
{{ .Values.database.existingSecret }}
{{- else -}}
{{ include "islet.fullname" . }}-database
{{- end -}}
{{- end -}}

{{- define "islet.databaseSecretKey" -}}
{{- if .Values.database.existingSecret -}}{{ .Values.database.existingSecretKey }}{{- else -}}url{{- end -}}
{{- end -}}

{{- define "islet.custody" -}}
{{- if .Values.kubernetesProvider.enabled -}}broker{{- else -}}{{ .Values.agents.custody }}{{- end -}}
{{- end -}}

{{- define "islet.environmentNamespace" -}}
{{- default .Release.Namespace (tpl .Values.kubernetes.namespace.name .) -}}
{{- end -}}

{{/* Checks that fail the render with what to change. */}}
{{- define "islet.validate" -}}
{{- if not .Values.publicUrl -}}{{- fail "publicUrl is required: where people reach the console, e.g. https://islet.example.com" -}}{{- end -}}
{{- if not .Values.gatewayUrl -}}{{- fail "gatewayUrl is required: where people reach environments, e.g. wss://gw.example.com" -}}{{- end -}}
{{- $sources := 0 -}}
{{- if .Values.database.url }}{{ $sources = add1 $sources }}{{ end -}}
{{- if .Values.database.existingSecret }}{{ $sources = add1 $sources }}{{ end -}}
{{- if .Values.postgres.bundled.enabled }}{{ $sources = add1 $sources }}{{ end -}}
{{- if ne $sources 1 -}}{{- fail "set exactly one of database.url, database.existingSecret or postgres.bundled.enabled (evaluation only)" -}}{{- end -}}
{{- if and (eq .Values.snapshots.store "pvc") (eq .Values.snapshots.pvc.accessMode "ReadWriteOnce") (or (gt (int .Values.replicaCount) 1) .Values.autoscaling.enabled) -}}
{{- fail "snapshots.store pvc with ReadWriteOnce mounts on one node only: use ReadWriteMany (NFS, CephFS, EFS), S3, or replicaCount 1" -}}
{{- end -}}
{{- $envProviders := false -}}
{{- range concat .Values.secretEnv .Values.extraEnv }}{{ if or (eq .name "ISLET_AUTH_PROVIDERS") (eq .name "ISLET_AUTH_TOKENS") }}{{ $envProviders = true }}{{ end }}{{ end -}}
{{- if and (not .Values.auth.providers) (not $envProviders) -}}
{{- fail "auth.providers is empty: add an oidc, ldap or password provider so people can sign in (docs/operations/kubernetes.md#sign-in)" -}}
{{- end -}}
{{- if and .Values.kubernetesProvider.enabled (eq (include "islet.environmentNamespace" .) .Release.Namespace) (not .Values.kubernetesProvider.allowReleaseNamespace) -}}
{{- fail "kubernetes.namespace.name is the release's namespace: environments would run where the control plane keeps its Secrets, with the provider's rights. Use a namespace of their own (the default), or set kubernetesProvider.allowReleaseNamespace: true" -}}
{{- end -}}
{{- if and .Values.minio.bundled.enabled (ne .Values.snapshots.store "none") -}}
{{- fail "minio.bundled.enabled stores snapshots in its own bucket: leave snapshots.store at none" -}}
{{- end -}}
{{- if and (eq .Values.snapshots.store "s3") (or (not .Values.snapshots.s3.endpoint) (not .Values.snapshots.s3.bucket)) -}}
{{- fail "snapshots.store s3 needs snapshots.s3.endpoint and snapshots.s3.bucket" -}}
{{- end -}}
{{- end -}}

{{/* broker.yaml. Secrets never appear here: they come in by environment variable. */}}
{{- define "islet.brokerConfig" -}}
{{- $gatewayPort := 8081 -}}
{{- $config := dict
  "instanceName" .Values.instanceName
  "publicUrl" .Values.publicUrl
  "gatewayUrl" .Values.gatewayUrl
  "gatewayInternalUrl" (printf "ws://127.0.0.1:%d" $gatewayPort)
  "listen" (dict "host" "0.0.0.0" "port" 8080)
  "dataDir" "/var/lib/islet"
  "trustedProxyHops" (int .Values.trustedProxyHops)
  "shutdownGraceSeconds" (int .Values.shutdownGraceSeconds)
  "database" (dict "pooler" .Values.database.pooler "maxConnections" (int .Values.database.maxConnections))
  "auth" (dict "admins" .Values.auth.admins "providers" .Values.auth.providers "sessionTtlHours" .Values.auth.sessionTtlHours)
  "agents" (dict "custody" (include "islet.custody" .) "pollWaitSeconds" .Values.agents.pollWaitSeconds "offlineAfterSeconds" .Values.agents.offlineAfterSeconds)
  "background" (dict "mode" "in-process")
  "gateway" (dict "listen" (dict "host" "0.0.0.0" "port" $gatewayPort) "brokerUrl" "http://127.0.0.1:8080")
  "audit" (dict "sinks" .Values.audit.sinks)
  "cost" (dict "exchangeRates" .Values.exchangeRates)
-}}
{{- if .Values.gatewayHostSuffix }}{{ $_ := set $config "gatewayHostSuffix" .Values.gatewayHostSuffix }}{{ end -}}
{{- if .Values.metrics.enabled -}}
{{- $metrics := dict "listen" (dict "host" "0.0.0.0" "port" 9464) -}}
{{- if .Values.keys.metricsTokenKey }}{{ $_ := set $metrics "tokenEnv" "ISLET_METRICS_TOKEN" }}{{ end -}}
{{- $_ := set $config "telemetry" (dict "metrics" $metrics) -}}
{{- end -}}
{{- if .Values.minio.bundled.enabled -}}
{{- $s3 := dict "kind" "s3" "endpoint" (printf "http://%s-minio:9000" (include "islet.fullname" .)) "bucket" .Values.minio.bundled.bucket "region" "us-east-1" "prefix" .Values.snapshots.s3.prefix "forcePathStyle" true -}}
{{- $_ := set $config "snapshots" (dict "store" $s3) -}}
{{- else if eq .Values.snapshots.store "s3" -}}
{{- $s3 := dict "kind" "s3" "endpoint" .Values.snapshots.s3.endpoint "bucket" .Values.snapshots.s3.bucket "region" .Values.snapshots.s3.region "prefix" .Values.snapshots.s3.prefix "forcePathStyle" .Values.snapshots.s3.forcePathStyle -}}
{{- $_ := set $config "snapshots" (dict "store" $s3) -}}
{{- else if eq .Values.snapshots.store "pvc" -}}
{{- $_ := set $config "snapshots" (dict "store" (dict "kind" "filesystem" "dir" "/var/lib/islet-snapshots")) -}}
{{- end -}}
{{- if .Values.policy }}{{ $_ := set $config "policy" "/etc/islet/policy.yaml" }}{{ end -}}
{{- if .Values.templates }}{{ $_ := set $config "templates" "/etc/islet-templates" }}{{ end -}}
{{- if .Values.kubernetesProvider.enabled -}}
{{- $name := .Values.kubernetesProvider.name -}}
{{- $service := printf "%s.%s.svc" (include "islet.fullname" .) .Release.Namespace -}}
{{- $_ := set $config "providers" (dict $name (dict "cli" (list "islet" "provider" "serve" "kubernetes" "--config" "/etc/islet/kubernetes.yaml"))) -}}
{{- $_ := set $config "defaultProvider" $name -}}
{{- $_ := set $config "environmentBrokerUrl" (printf "http://%s:%d" $service (int .Values.service.port)) -}}
{{- $_ := set $config "environmentGatewayUrl" (printf "ws://%s:%d" $service (int .Values.service.gatewayPort)) -}}
{{- end -}}
{{- $merged := mustMergeOverwrite $config (deepCopy .Values.config) -}}
{{- include "islet.noSecrets" (dict "path" "" "value" $merged) -}}
{{- toYaml $merged -}}
{{- end -}}

{{/* The in-cluster provider's kubernetes.yaml. */}}
{{- define "islet.kubernetesConfig" -}}
{{- $config := dict
  "namespace" (include "islet.environmentNamespace" .)
  "bundleImage" .Values.kubernetesProvider.bundleImage
  "gateway" (dict "namespaceSelector" (dict "kubernetes.io/metadata.name" .Release.Namespace) "podSelector" (dict "app.kubernetes.io/name" "islet" "app.kubernetes.io/instance" .Release.Name))
  "brokerEgress" .Values.kubernetesProvider.brokerEgress
  "networkProfiles" .Values.kubernetesProvider.networkProfiles
-}}
{{- toYaml (mustMergeOverwrite $config (deepCopy .Values.kubernetesProvider.config)) -}}
{{- end -}}

{{/*
Fails the render on a secret in broker.yaml, which goes in a ConfigMap: a key named like one (a token, secret,
password, key or credential, other than a ...Env or ...File that names where the value is), a database URL, or a
URL carrying a password. Called with (dict "path" "" "value" <the config>).
*/}}
{{- define "islet.noSecrets" -}}
{{- $path := .path -}}
{{- if kindIs "map" .value -}}
{{- range $key, $value := .value -}}
{{- $at := ternary $key (printf "%s.%s" $path $key) (eq $path "") -}}
{{- $named := or (regexMatch "(?i)(secret|password|passwd|token|credential)" $key) (regexMatch "(^key|Key)$" $key) -}}
{{- $indirect := regexMatch "(Env|File|Name|Ref|Hours|Seconds|Minutes)$" $key -}}
{{- if and $named (not $indirect) (not (kindIs "bool" $value)) (not (kindIs "float64" $value)) (not (kindIs "int64" $value)) -}}
{{- if eq $at "auth.tokens" -}}
{{- fail "auth.tokens would put API tokens in the ConfigMap: set ISLET_AUTH_TOKENS (the same map, as JSON) with secretEnv from a Secret" -}}
{{- end -}}
{{- fail (printf "%s would put a secret in the ConfigMap: give it from a Secret, with secretEnv and the setting's ...Env form (%sEnv) where broker.yaml has one (docs/operations/kubernetes.md#secrets)" $at $key) -}}
{{- end -}}
{{- if and (eq $at "database.url") $value -}}
{{- fail "config.database.url would put the database password in the ConfigMap: use database.url or database.existingSecret, which go in a Secret" -}}
{{- end -}}
{{- include "islet.noSecrets" (dict "path" $at "value" $value) -}}
{{- end -}}
{{- else if kindIs "slice" .value -}}
{{- range $i, $value := .value -}}
{{- include "islet.noSecrets" (dict "path" (printf "%s[%d]" $path $i) "value" $value) -}}
{{- end -}}
{{- else if kindIs "string" .value -}}
{{- if regexMatch "^[a-zA-Z][a-zA-Z0-9+.-]*://[^/@\\s:]+:[^/@\\s]+@" .value -}}
{{- fail (printf "%s is a URL with a password in it, which would go in the ConfigMap: pass it by variable from a Secret (secretEnv)" $path) -}}
{{- end -}}
{{- end -}}
{{- end -}}
