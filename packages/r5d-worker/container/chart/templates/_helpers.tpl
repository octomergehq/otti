{{/* The release's name, which names its StatefulSet; its pod is <name>-0. */}}
{{- define "otti-worker.fullname" -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "otti-worker.homeClaim" -}}
{{- printf "%s-home" (include "otti-worker.fullname" . | trunc 58 | trimSuffix "-") -}}
{{- end -}}

{{/* The Secret with the enrollment token: existingSecret, or the one this release makes. */}}
{{- define "otti-worker.tokenSecret" -}}
{{- if .Values.existingSecret -}}
{{- .Values.existingSecret -}}
{{- else -}}
{{- printf "%s-enroll" (include "otti-worker.fullname" . | trunc 56 | trimSuffix "-") -}}
{{- end -}}
{{- end -}}

{{/* The StatefulSet's selector. A StatefulSet's selector can't change, so a release
     whose StatefulSet selects another name takes its StatefulSet's deletion before
     its upgrade: kubectl delete statefulset <release>, then helm upgrade. The claim
     stays (helm.sh/resource-policy: keep), and the new pod finds it. */}}
{{- define "otti-worker.selectorLabels" -}}
app.kubernetes.io/name: otti-worker
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "otti-worker.labels" -}}
{{ include "otti-worker.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | trunc 63 | trimSuffix "-" | trimSuffix "." | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" | trimSuffix "." }}
{{- end -}}
