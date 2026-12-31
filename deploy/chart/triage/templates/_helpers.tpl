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

{{- define "triage.shadowObserver.name" -}}
{{- printf "%s-shadow-observer" (include "triage.name" . | trunc 47 | trimSuffix "-") -}}
{{- end -}}

{{- define "triage.shadowObserver.fullname" -}}
{{- printf "%s-shadow-observer" (include "triage.fullname" . | trunc 42 | trimSuffix "-") -}}
{{- end -}}

{{- define "triage.shadowObserver.selectorLabels" -}}
app.kubernetes.io/name: {{ include "triage.shadowObserver.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: shadow-observer
{{- end -}}

{{- define "triage.shadowObserver.labels" -}}
helm.sh/chart: {{ include "triage.chart" . }}
{{ include "triage.shadowObserver.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "triage.shadowObserver.validateHttpsUrl" -}}
{{- $label := index . 0 -}}
{{- $url := trim (toString (index . 1)) -}}
{{- if empty $url -}}
  {{- fail (printf "%s must be explicitly configured with an https:// URL when shadowObserver.enabled=true" $label) -}}
{{- end -}}
{{- if not (hasPrefix "https://" $url) -}}
  {{- fail (printf "%s must use https:// (got %q)" $label $url) -}}
{{- end -}}
{{- if regexMatch "\\s" $url -}}
  {{- fail (printf "%s must not contain whitespace" $label) -}}
{{- end -}}
{{- if or (contains "?" $url) (contains "#" $url) -}}
  {{- fail (printf "%s must not contain query parameters or fragments" $label) -}}
{{- end -}}
{{- $rest := trimPrefix "https://" $url -}}
{{- $authority := first (splitList "/" $rest) -}}
{{- if or (empty $authority) (contains "@" $authority) -}}
  {{- fail (printf "%s must include a valid host and must not embed credentials" $label) -}}
{{- end -}}
{{- if not (regexMatch "^(\\[[0-9a-fA-F:]+\\]|[A-Za-z0-9.-]+)(:[0-9]{1,5})?$" $authority) -}}
  {{- fail (printf "%s has an invalid host/port authority %q" $label $authority) -}}
{{- end -}}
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
