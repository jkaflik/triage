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

{{/*
Native sidecar (Kubernetes 1.29+): starts before the server and stops after it,
so a page sent during shutdown still leaves the pod.
*/}}
{{- define "triage.apnsRelay.sidecar" -}}
{{- if .Values.apnsRelay.enabled }}
- name: apns-relay
  restartPolicy: Always
  image: "{{ .Values.apnsRelay.image.repository }}:{{ .Values.apnsRelay.image.tag | default .Chart.AppVersion }}"
  imagePullPolicy: {{ .Values.apnsRelay.image.pullPolicy }}
  securityContext:
    {{- toYaml .Values.securityContext | nindent 4 }}
  env:
    - name: APNS_RELAY_ADDR
      value: {{ .Values.apnsRelay.addr | quote }}
    {{- range $key, $value := .Values.apnsRelay.env }}
    - name: {{ $key }}
      value: {{ $value | quote }}
    {{- end }}
  {{- if or .Values.apnsRelay.existingSecret .Values.apnsRelay.envFrom }}
  envFrom:
    {{- if .Values.apnsRelay.existingSecret }}
    - secretRef:
        name: {{ .Values.apnsRelay.existingSecret }}
    {{- end }}
    {{- with .Values.apnsRelay.envFrom }}
    {{- toYaml . | nindent 4 }}
    {{- end }}
  {{- end }}
  resources:
    {{- toYaml .Values.apnsRelay.resources | nindent 4 }}
{{- end }}
{{- end }}
