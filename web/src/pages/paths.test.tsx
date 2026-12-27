import { describe, expect, it } from "vitest";
import type { EscalationStep } from "@/lib/types";
import { cleanStepForSave, nextStepChannel } from "./paths";

const smsStep: EscalationStep = {
  step_index: 1,
  delay_sec: 180,
  channel: "HardwareSms",
  target_contact_ids: ["primary-on-call"],
  target_group_ids: [],
  template_id: "sms-page",
  cancel_template_id: "sms-cancel",
  on_delivery_error: "AdvanceImmediately",
  destination_id: "sms-primary",
};

describe("escalation step destination_id", () => {
  it("keeps destination_id for SMS steps and drops unset optional fields on save", () => {
    expect(cleanStepForSave(smsStep)).toMatchObject({ channel: "HardwareSms", destination_id: "sms-primary", cancel_template_id: "sms-cancel" });
    expect(cleanStepForSave({ ...smsStep, destination_id: undefined })).not.toHaveProperty("destination_id");
    expect(cleanStepForSave({ ...smsStep, destination_id: null })).not.toHaveProperty("destination_id");
    expect(cleanStepForSave({ ...smsStep, channel: "IosPush", destination_id: "sms-primary" })).not.toHaveProperty("destination_id");
  });

  it("clears destination_id when switching away from SMS and keeps it on SMS steps", () => {
    expect(nextStepChannel(smsStep, "IosPush")).toMatchObject({
      channel: "IosPush",
      destination_id: undefined,
      template_id: "",
      cancel_template_id: null,
    });
    expect(nextStepChannel(smsStep, "IosCritical").destination_id).toBeUndefined();
    expect(nextStepChannel(smsStep, "HardwareSms").destination_id).toBe("sms-primary");
  });
});
