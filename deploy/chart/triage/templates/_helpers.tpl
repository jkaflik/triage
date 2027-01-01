{{- define "triage.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "triage.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "triage.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "triage.labels" -}}
helm.sh/chart: {{ include "triage.chart" . }}
{{ include "triage.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "triage.selectorLabels" -}}
app.kubernetes.io/name: {{ include "triage.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "triage.validateRemovedApnsRelay" -}}
{{- if kindIs "map" .Values.apnsRelay -}}
{{- if or .Values.apnsRelay.enabled .Values.apnsRelay.existingSecret .Values.apnsRelay.envFrom .Values.apnsRelay.env -}}
{{- fail "apnsRelay sidecar was removed: configure APNs directly via triage-server env/envFrom (TRIAGE_APNS_KEY_PEM or TRIAGE_APNS_KEY_PATH, TRIAGE_APNS_KEY_ID, TRIAGE_APNS_TEAM_ID, TRIAGE_APNS_BUNDLE_ID) or point TRIAGE_APNS_RELAY_URL at an external push relay (e.g. push-relay-worker), move OIDC secrets (TRIAGE_OIDC_*) to triage-server env/envFrom, and remove the apnsRelay block from your values." -}}
{{- end -}}
{{- end -}}
{{- end -}}
