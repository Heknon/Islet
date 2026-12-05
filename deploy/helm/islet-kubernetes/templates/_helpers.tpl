{{/* Generated from providers/kubernetes/src/access.ts by `bun run generate`. Do not edit: change the permission list instead. */}}
{{- define "islet.namespace" -}}
{{- default .Release.Namespace (tpl .Values.namespace.name .) -}}
{{- end -}}
