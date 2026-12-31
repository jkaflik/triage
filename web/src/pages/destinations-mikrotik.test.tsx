// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptySmsDraft, type MikrotikSavedDestination, type SmsFormDraft } from "@/lib/destinations";
import { ApiError } from "@/lib/http";
import type {
  MikrotikProbeInput,
  MikrotikProbeResult,
  MikrotikProvisionInput,
  MikrotikProvisionResult,
} from "@/lib/types";
import { SmsModeFields } from "./destinations";

afterEach(cleanup);

const probeResult = (over: Partial<MikrotikProbeResult> = {}): MikrotikProbeResult => ({
  ok: true,
  routeros_version: "7.16.2 (stable)",
  lte_ports: ["lte1", "lte2"],
  port_names: ["ether1", "lte1", "lte2", "usb1"],
  suggested_port: "lte1",
  sms_port: "lte1",
  sms_receive_enabled: true,
  sms_polling_enabled: true,
  sms_auto_erase: false,
  sms_status: "running",
  sms_allowed_number: "",
  warnings: [],
  error: "",
  ...over,
});

const provisionResult = (over: Partial<MikrotikProvisionResult> = {}): MikrotikProvisionResult => ({
  ok: true,
  username: "triage-sms",
  group_name: "triage-sms",
  password: "aaaa-pass-aaaa",
  password_generated: true,
  routeros_version: "7.16.2 (stable)",
  group_created: true,
  user_created: true,
  user_updated: false,
  sms_configured: true,
  sms_polling_supported: true,
  warnings: [],
  error_code: "",
  error: "",
  ...over,
});

const routerDraft = (over: Partial<SmsFormDraft> = {}): SmsFormDraft => ({
  ...emptySmsDraft(),
  mode: "mikrotik_routeros",
  gateway_url: "http://192.0.2.1",
  auth_username: "triage-sms",
  auth_secret: "router-secret",
  has_auth_secret: false,
  modem_port: "lte1",
  ...over,
});

const savedRouter = (over: Partial<MikrotikSavedDestination["sms"]> = {}): MikrotikSavedDestination => ({
  id: "sms-router",
  sms: {
    mode: "mikrotik_routeros",
    gateway_url: "http://192.0.2.1",
    test_redirect_phone: "+15550199",
    test_prefix: "[TEST] ",
    auth_username: "triage-sms",
    has_auth_secret: true,
    auth_header: "Authorization",
    from_number: "",
    device_path: "",
    baud_rate: 115200,
    modem_port: "lte1",
    request_delivery_report: false,
    poll_inbox: false,
    poll_interval_sec: 15,
    ...over,
  },
});

function Harness({
  initial,
  savedDestination = null,
  probe,
  provision,
  onProvisionPendingChange,
}: {
  initial: SmsFormDraft;
  savedDestination?: MikrotikSavedDestination | null;
  probe?: (input: MikrotikProbeInput) => Promise<MikrotikProbeResult>;
  provision?: (input: MikrotikProvisionInput) => Promise<MikrotikProvisionResult>;
  onProvisionPendingChange?: (pending: boolean) => void;
}) {
  const [draft, setDraft] = useState(initial);
  return (
    <SmsModeFields
      draft={draft}
      onChange={setDraft}
      savedDestination={savedDestination}
      probeMikrotik={probe}
      provisionMikrotik={provision}
      onProvisionPendingChange={onProvisionPendingChange}
    />
  );
}

describe("MikroTik RouterOS fields", () => {
  it("probes the router, shows discovery details and applies a detected port", async () => {
    const probe = vi.fn().mockResolvedValue(probeResult({ warnings: ["sms_polling_disabled"] }));
    render(<Harness initial={routerDraft({ modem_port: "" })} probe={probe} />);

    fireEvent.click(screen.getByRole("button", { name: /Test connection & discover/ }));
    await screen.findByText("Router discovery");

    expect(probe).toHaveBeenCalledWith({
      gateway_url: "http://192.0.2.1",
      auth_username: "triage-sms",
      auth_secret: "router-secret",
      modem_port: "lte1",
    });
    expect(screen.getByText("lte1, lte2")).toBeTruthy();
    expect(
      screen.getByText(
        "SMS polling is disabled in /tool/sms. Enable polling=yes on RouterOS 7.16+ if incoming messages are unreliable.",
      ),
    ).toBeTruthy();

    const portChip = screen.getByRole("button", { name: "lte2" });
    fireEvent.click(portChip);
    expect((screen.getByLabelText("Modem port") as HTMLInputElement).value).toBe("lte2");
    expect(portChip.getAttribute("aria-pressed")).toBe("true");
  });

  it("reuses the saved secret only for the same URL and username", async () => {
    const probe = vi.fn().mockResolvedValue(probeResult());
    const saved = savedRouter();
    render(
      <Harness
        initial={routerDraft({ auth_secret: "", has_auth_secret: true })}
        savedDestination={saved}
        probe={probe}
      />,
    );

    const button = screen.getByRole("button", { name: /Test connection & discover/ });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    await screen.findByText("Router discovery");
    expect(probe).toHaveBeenCalledWith({
      gateway_url: "http://192.0.2.1",
      auth_username: "triage-sms",
      auth_secret: "",
      modem_port: "lte1",
      use_saved_secret: true,
      destination_id: "sms-router",
    });

    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "other-user" } });
    expect((screen.getByRole("button", { name: /Test connection & discover/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText("Router discovery")).toBeNull();

    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "triage-sms" } });
    expect((screen.getByRole("button", { name: /Test connection & discover/ }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.change(screen.getByLabelText("Gateway URL"), { target: { value: "http://192.0.2.2" } });
    expect((screen.getByRole("button", { name: /Test connection & discover/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("invalidates discovery on password changes and refreshes port warnings when a port is picked", async () => {
    const probe = vi.fn().mockResolvedValue(probeResult());
    render(<Harness initial={routerDraft()} probe={probe} />);
    fireEvent.click(screen.getByRole("button", { name: /Test connection & discover/ }));
    await screen.findByText("Router discovery");

    fireEvent.change(screen.getByLabelText("Password / secret"), { target: { value: "new-router-secret" } });
    expect(screen.queryByText("Router discovery")).toBeNull();

    cleanup();
    const warningProbe = vi.fn().mockResolvedValue(
      probeResult({
        lte_ports: ["lte1"],
        port_names: ["ether1", "lte1"],
        sms_port: "lte1",
        warnings: ["port_not_found", "sms_port_mismatch"],
      }),
    );
    render(<Harness initial={routerDraft({ modem_port: "lte2" })} probe={warningProbe} />);
    fireEvent.click(screen.getByRole("button", { name: /Test connection & discover/ }));
    await screen.findByText("Router discovery");
    expect(screen.getByText("The modem port in this form was not found on the router.")).toBeTruthy();
    expect(
      screen.getByText("/tool/sms uses a different port than this form. Click a detected port or update /tool/sms."),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "lte1" }));
    expect(screen.queryByText("The modem port in this form was not found on the router.")).toBeNull();
    expect(
      screen.queryByText("/tool/sms uses a different port than this form. Click a detected port or update /tool/sms."),
    ).toBeNull();
    expect(warningProbe).toHaveBeenCalledTimes(1);
  });

  it("shows probe failures inline", async () => {
    const probe = vi.fn().mockResolvedValue(probeResult({ ok: false, error: "SMS gateway HTTP 401" }));
    render(<Harness initial={routerDraft()} probe={probe} />);
    fireEvent.click(screen.getByRole("button", { name: /Test connection & discover/ }));
    expect(await screen.findByText("Could not probe the router.")).toBeTruthy();
    expect(screen.getByText("SMS gateway HTTP 401")).toBeTruthy();

    cleanup();
    const failing = vi.fn().mockRejectedValue(new Error("Network unreachable"));
    render(<Harness initial={routerDraft()} probe={failing} />);
    fireEvent.click(screen.getByRole("button", { name: /Test connection & discover/ }));
    expect(await screen.findByText("Network unreachable")).toBeTruthy();
  });

  it("validates provisioning inputs before calling the router", async () => {
    const provision = vi.fn();
    render(<Harness initial={routerDraft()} provision={provision} />);
    fireEvent.click(screen.getByRole("button", { name: /Provision router/ }));
    expect(await screen.findByText("Enter the RouterOS admin password.")).toBeTruthy();
    expect(provision).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("RouterOS admin password (not stored)"), {
      target: { value: "admin-pass" },
    });
    fireEvent.change(screen.getByLabelText("New RouterOS username"), { target: { value: "admin" } });
    fireEvent.change(screen.getByLabelText("Group name"), { target: { value: "full" } });
    fireEvent.change(screen.getByLabelText("New RouterOS password (optional)"), { target: { value: "short" } });
    fireEvent.change(screen.getByLabelText("Allowed source address (optional)"), { target: { value: "bad;ip" } });
    fireEvent.click(screen.getByRole("button", { name: /Provision router/ }));
    expect(await screen.findByText("Choose a username different from the admin user.")).toBeTruthy();
    expect(screen.getByText("read, write and full are built-in groups. Choose a different name.")).toBeTruthy();
    expect(screen.getByText("Use 8–128 characters without control characters.")).toBeTruthy();
    expect(
      screen.getByText("Use IP addresses, CIDR ranges or a comma-separated list, for example 192.0.2.10/32."),
    ).toBeTruthy();
    expect(provision).not.toHaveBeenCalled();
  });

  it("provisions the router, fills the generated password and re-probes", async () => {
    const provision = vi.fn().mockResolvedValue(provisionResult());
    const probe = vi.fn().mockResolvedValue(probeResult());
    render(<Harness initial={routerDraft({ auth_secret: "" })} probe={probe} provision={provision} />);

    fireEvent.change(screen.getByLabelText("RouterOS admin password (not stored)"), {
      target: { value: "admin-pass" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Provision router/ }));

    expect(await screen.findByText("Router provisioned")).toBeTruthy();
    expect(provision).toHaveBeenCalledWith({
      gateway_url: "http://192.0.2.1",
      admin_username: "admin",
      admin_password: "admin-pass",
      username: "triage-sms",
      password: "",
      group_name: "triage-sms",
      allowed_address: "",
      modem_port: "lte1",
      configure_sms: true,
      enable_receive: true,
      enable_polling: true,
      auto_erase: false,
      overwrite: false,
    });
    expect((screen.getByLabelText("Username") as HTMLInputElement).value).toBe("triage-sms");
    expect((screen.getByLabelText("Password / secret") as HTMLInputElement).value).toBe("aaaa-pass-aaaa");
    expect((screen.getByLabelText("RouterOS admin password (not stored)") as HTMLInputElement).value).toBe("");

    await screen.findByText("Router discovery");
    expect(probe).toHaveBeenCalledWith({
      gateway_url: "http://192.0.2.1",
      auth_username: "triage-sms",
      auth_secret: "aaaa-pass-aaaa",
      modem_port: "lte1",
    });
  });

  it("merges provisioned credentials into newer edits and reports pending state", async () => {
    let resolveProvision!: (result: MikrotikProvisionResult) => void;
    const provision = vi.fn(
      () =>
        new Promise<MikrotikProvisionResult>((resolve) => {
          resolveProvision = resolve;
        }),
    );
    const probe = vi.fn().mockResolvedValue(probeResult());
    const pendingChanges: boolean[] = [];
    render(
      <Harness
        initial={routerDraft({ auth_secret: "", modem_port: "lte1" })}
        probe={probe}
        provision={provision}
        onProvisionPendingChange={(pending) => pendingChanges.push(pending)}
      />,
    );
    fireEvent.change(screen.getByLabelText("RouterOS admin password (not stored)"), {
      target: { value: "admin-pass" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Provision router/ }));
    expect(pendingChanges).toEqual([true]);
    expect((screen.getByRole("button", { name: /Provision router/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("Username") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("Password / secret") as HTMLInputElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Modem port"), { target: { value: "lte2" } });
    await act(async () => {
      resolveProvision(provisionResult());
    });
    await screen.findByText("Router provisioned");
    await waitFor(() => expect(pendingChanges).toEqual([true, false]));
    expect((screen.getByLabelText("Modem port") as HTMLInputElement).value).toBe("lte2");
    expect((screen.getByLabelText("Username") as HTMLInputElement).value).toBe("triage-sms");
    expect((screen.getByLabelText("Username") as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByLabelText("Password / secret") as HTMLInputElement).value).toBe("aaaa-pass-aaaa");
    expect((screen.getByLabelText("Password / secret") as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByText("Generated password was filled into the password field above.")).toBeTruthy();
    await screen.findByText("Router discovery");
    expect(probe).toHaveBeenCalledWith({
      gateway_url: "http://192.0.2.1",
      auth_username: "triage-sms",
      auth_secret: "aaaa-pass-aaaa",
      modem_port: "lte2",
    });
  });

  it("does not apply provisioned credentials when the gateway URL changed in flight", async () => {
    let resolveProvision!: (result: MikrotikProvisionResult) => void;
    const provision = vi.fn(
      () =>
        new Promise<MikrotikProvisionResult>((resolve) => {
          resolveProvision = resolve;
        }),
    );
    const probe = vi.fn().mockResolvedValue(probeResult());
    const pendingChanges: boolean[] = [];
    render(
      <Harness
        initial={routerDraft({ auth_username: "old-sms", auth_secret: "" })}
        probe={probe}
        provision={provision}
        onProvisionPendingChange={(pending) => pendingChanges.push(pending)}
      />,
    );
    fireEvent.change(screen.getByLabelText("RouterOS admin password (not stored)"), {
      target: { value: "admin-pass" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Provision router/ }));
    fireEvent.change(screen.getByLabelText("Gateway URL"), { target: { value: "http://192.0.2.9" } });
    await act(async () => {
      resolveProvision(provisionResult({ username: "triage-sms" }));
    });
    await screen.findByText("Router provisioned");
    expect(
      await screen.findByText(/The form changed while provisioning was running, so the returned credentials were not applied/),
    ).toBeTruthy();
    expect((screen.getByLabelText("Gateway URL") as HTMLInputElement).value).toBe("http://192.0.2.9");
    expect((screen.getByLabelText("Username") as HTMLInputElement).value).toBe("old-sms");
    expect((screen.getByLabelText("Password / secret") as HTMLInputElement).value).toBe("");
    expect(screen.queryByText("Generated password was filled into the password field above.")).toBeNull();
    expect(
      screen.getByText("Generated password was not applied; copy it before closing this panel."),
    ).toBeTruthy();
    expect(probe).not.toHaveBeenCalled();
    await waitFor(() => expect(pendingChanges).toEqual([true, false]));
  });

  it("reports an uncertain outcome after a provisioning network error or gateway timeout", async () => {
    const hint =
      "If the request timed out, the router may have applied only part of the changes. Check /user and /tool/sms on the router before retrying; enable updating existing group or user to reconcile.";
    for (const error of [
      new ApiError(0, "unreachable", "The server could not be reached."),
      new ApiError(504, "gateway_timeout", "Gateway Timeout"),
    ]) {
      const provision = vi.fn().mockRejectedValue(error);
      render(<Harness initial={routerDraft()} provision={provision} />);
      fireEvent.change(screen.getByLabelText("RouterOS admin password (not stored)"), {
        target: { value: "admin-pass" },
      });
      fireEvent.click(screen.getByRole("button", { name: /Provision router/ }));
      expect(await screen.findByText(error.message)).toBeTruthy();
      expect(screen.getByText(hint)).toBeTruthy();
      cleanup();
    }
  });

  it("clears discovery and still exposes the generated password after a partial provisioning failure", async () => {
    const probe = vi.fn().mockResolvedValue(probeResult());
    const provision = vi.fn().mockResolvedValue(
      provisionResult({
        ok: false,
        group_created: true,
        user_created: true,
        sms_configured: false,
        error_code: "sms_config_failed",
        error: "RouterOS returned HTTP 500",
      }),
    );
    render(<Harness initial={routerDraft()} probe={probe} provision={provision} />);
    fireEvent.click(screen.getByRole("button", { name: /Test connection & discover/ }));
    await screen.findByText("Router discovery");

    fireEvent.change(screen.getByLabelText("RouterOS admin password (not stored)"), {
      target: { value: "admin-pass" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Provision router/ }));
    expect(
      await screen.findByText("The user was created, but configuring /tool/sms failed."),
    ).toBeTruthy();
    expect(screen.queryByText("Router discovery")).toBeNull();
    expect((screen.getByLabelText("Password / secret") as HTMLInputElement).value).toBe("aaaa-pass-aaaa");
    expect(screen.getByText("Generated password was filled into the password field above.")).toBeTruthy();
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("reports provisioning failures from the router", async () => {
    const provision = vi.fn().mockResolvedValue(
      provisionResult({
        ok: false,
        password: "",
        group_created: false,
        user_created: false,
        sms_configured: false,
        error_code: "user_exists",
        error: "RouterOS user already exists: triage-sms. Enable overwrite to update its password and group.",
      }),
    );
    render(<Harness initial={routerDraft()} provision={provision} />);
    fireEvent.change(screen.getByLabelText("RouterOS admin password (not stored)"), {
      target: { value: "admin-pass" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Provision router/ }));

    expect(
      await screen.findByText(
        "A RouterOS user with this name already exists. Enable updating existing group or user to change it.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("RouterOS user already exists: triage-sms. Enable overwrite to update its password and group."),
    ).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByLabelText("Password / secret") as HTMLInputElement).value).toBe("router-secret"),
    );
  });
});
