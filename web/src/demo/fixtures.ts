/** Invented demo configuration. Phone numbers use the reserved 555-01xx range. */
import type {
  Contact,
  ContactGroup,
  Device,
  EscalationPath,
  EscalationStep,
  MessageTemplate,
  RoutingRule,
} from "@/lib/types";

export const contacts: Contact[] = [
  { id: "primary-on-call", name: "Primary on-call", role: "engineer", phone: "+15550100", push_enabled: true, sms_enabled: true, is_external: false },
  { id: "secondary-on-call", name: "Secondary on-call", role: "engineer", phone: "+15550101", push_enabled: true, sms_enabled: true, is_external: false },
  { id: "facilities-lead", name: "Facilities lead", role: "facilities", phone: "+15550102", push_enabled: true, sms_enabled: true, is_external: false },
  { id: "security-desk", name: "Security desk", role: "guard", phone: "+15550110", push_enabled: false, sms_enabled: true, is_external: true },
  { id: "next-door", name: "Next-door contact", role: "neighbour", phone: "+15550111", push_enabled: false, sms_enabled: true, is_external: true },
];

export const groups: ContactGroup[] = [
  { id: "responders", name: "Responders", member_contact_ids: ["primary-on-call", "secondary-on-call"] },
  { id: "on-site-help", name: "On-site help", member_contact_ids: ["security-desk", "next-door"] },
];

export const templates: MessageTemplate[] = [
  { id: "push-standard", name: "Standard push", channel: "IosPush", title_template: "[{{severity}}] {{title}}", body_template: "{{summary}} Open Triage to respond.", max_length: 240 },
  { id: "push-critical", name: "Critical push", channel: "IosCritical", title_template: "Nobody has responded: {{title}}", body_template: "{{summary}} This alert repeats until someone acknowledges it.", max_length: 240 },
  { id: "sms-page", name: "SMS page", channel: "HardwareSms", title_template: "", body_template: "TRIAGE {{severity}}: {{title}}. {{summary}} Ref {{incident_id}}", max_length: 320 },
  { id: "sms-help", name: "SMS to on-site help", channel: "HardwareSms", title_template: "", body_template: "Please check on the site: {{title}} ({{attr.camera}}). You will get another text if this is a false alarm.", max_length: 320 },
  { id: "sms-cancel", name: "SMS false alarm", channel: "HardwareSms", title_template: "", body_template: "FALSE ALARM: {{title}}. No action needed, thank you.", max_length: 160 },
];

const step = (s: Partial<EscalationStep> & Pick<EscalationStep, "step_index" | "delay_sec" | "channel" | "template_id">): EscalationStep => ({
  target_contact_ids: [],
  target_group_ids: [],
  on_delivery_error: "AdvanceImmediately",
  ...s,
});

export const paths: EscalationPath[] = [
  {
    id: "site-security",
    name: "Site security",
    description: "People on site at night. Ends with a text to on-site help.",
    steps: [
      step({ step_index: 0, delay_sec: 0, channel: "IosPush", template_id: "push-standard", target_contact_ids: ["primary-on-call"] }),
      step({ step_index: 1, delay_sec: 60, channel: "IosCritical", template_id: "push-critical", target_group_ids: ["responders"] }),
      step({ step_index: 2, delay_sec: 180, channel: "HardwareSms", template_id: "sms-page", target_group_ids: ["responders"], cancel_template_id: "sms-cancel" }),
      step({ step_index: 3, delay_sec: 480, channel: "HardwareSms", template_id: "sms-help", target_group_ids: ["on-site-help"], cancel_template_id: "sms-cancel", on_delivery_error: "WaitNormal", repeat_every_sec: 900 }),
    ],
  },
  {
    id: "infrastructure",
    name: "Infrastructure",
    description: "Service and host alerts from monitoring.",
    steps: [
      step({ step_index: 0, delay_sec: 0, channel: "IosPush", template_id: "push-standard", target_contact_ids: ["primary-on-call"] }),
      step({ step_index: 1, delay_sec: 600, channel: "IosCritical", template_id: "push-critical", target_group_ids: ["responders"] }),
      step({ step_index: 2, delay_sec: 1800, channel: "HardwareSms", template_id: "sms-page", target_contact_ids: ["secondary-on-call"] }),
    ],
  },
  {
    id: "daytime-notice",
    name: "Daytime notice",
    description: "One quiet push for things that can wait.",
    steps: [step({ step_index: 0, delay_sec: 0, channel: "IosPush", template_id: "push-standard", target_contact_ids: ["facilities-lead"], on_delivery_error: "WaitNormal" })],
  },
];

export const rules: RoutingRule[] = [
  { id: "person-at-night", name: "Person on site at night", priority: 10, enabled: true, source_type: "frigate", min_severity: "High", conditions: [{ key: "label", op: "Equals", value: "person", values: [] }, { key: "camera", op: "InList", value: "", values: ["front-entrance", "loading-dock"] }], time_window: { start_minute: 1260, end_minute: 360 }, escalation_path_id: "site-security", grace_window_sec: 30, requires_ack: true },
  { id: "critical-anything", name: "Any critical signal", priority: 20, enabled: true, source_type: "", min_severity: "Critical", conditions: [], escalation_path_id: "site-security", grace_window_sec: 0, requires_ack: true },
  { id: "monitoring", name: "Monitoring alerts", priority: 50, enabled: true, source_type: "alertmanager", min_severity: "Warning", conditions: [], escalation_path_id: "infrastructure", grace_window_sec: 0, requires_ack: true },
  { id: "camera-daytime", name: "Camera activity by day", priority: 80, enabled: true, source_type: "frigate", conditions: [], escalation_path_id: "daytime-notice", grace_window_sec: 60, requires_ack: false },
  { id: "staging-noise", name: "Staging alerts", priority: 90, enabled: false, source_type: "alertmanager", conditions: [{ key: "env", op: "Prefix", value: "staging", values: [] }], escalation_path_id: "daytime-notice", grace_window_sec: 0, requires_ack: false },
];

export const devices = (now: number): Device[] => [
  { id: "phone-primary", contact_id: "primary-on-call", name: "Primary phone", platform: "ios", environment: "production", critical_alerts_enabled: true, live_activities_enabled: true, registered_at_ms: now - 40 * 86_400_000, last_seen_at_ms: now - 6 * 60_000 },
  { id: "phone-secondary", contact_id: "secondary-on-call", name: "Secondary phone", platform: "ios", environment: "production", critical_alerts_enabled: true, live_activities_enabled: false, registered_at_ms: now - 31 * 86_400_000, last_seen_at_ms: now - 3 * 3_600_000 },
  { id: "phone-facilities", contact_id: "facilities-lead", name: "Facilities phone", platform: "ios", environment: "production", critical_alerts_enabled: false, live_activities_enabled: false, registered_at_ms: now - 12 * 86_400_000, last_seen_at_ms: now - 4 * 86_400_000 },
];
