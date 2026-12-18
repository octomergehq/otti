{{/* The release's name, which names its StatefulSet; its pod is <name>-0. */}}
{{- define "r5d-worker.fullname" -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "r5d-worker.homeClaim" -}}
{{- printf "%s-home" (include "r5d-worker.fullname" . | trunc 58 | trimSuffix "-") -}}
{{- end -}}

{{/* The Secret with the enrollment token: existingSecret, or the one this release makes. */}}
{{- define "r5d-worker.tokenSecret" -}}
{{- if .Values.existingSecret -}}
{{- .Values.existingSecret -}}
{{- else -}}
{{- printf "%s-enroll" (include "r5d-worker.fullname" . | trunc 56 | trimSuffix "-") -}}
{{- end -}}
{{- end -}}

{{/* The StatefulSet's selector, which never changes: its name stays r5d-worker,
     the chart's name before otti-worker, so that releases installed then can be
     upgraded to this chart. */}}
{{- define "r5d-worker.selectorLabels" -}}
app.kubernetes.io/name: r5d-worker
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "r5d-worker.labels" -}}
{{ include "r5d-worker.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | trunc 63 | trimSuffix "-" | trimSuffix "." | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" | trimSuffix "." }}
{{- end -}}
