// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IncidentCameraMediaView } from "@/components/incident-camera-media";
import type { EventSnapshotOption } from "@/lib/camera";
import { setActiveLocale } from "@/lib/i18n";

const at = (minute: number, day = 1) => new Date(2027, 0, day, 2, minute, 5).getTime();
const snap = (id: string, camera: string, at_ms: number): EventSnapshotOption => ({
  path: `/sources/frigate/events/${id}/snapshot.jpg`,
  id,
  label: `Camera ${camera} snapshot`,
  camera,
  at_ms,
});
const snapshots = [snap("a", "gate", at(1)), snap("b", "driveway", at(2)), snap("c", "gate", at(3))];

function Card({ list = snapshots, load }: { list?: EventSnapshotOption[]; load?: (path: string) => Promise<Blob> }) {
  const [path, setPath] = useState(list[0]!.path);
  return (
    <IncidentCameraMediaView
      cameras={[]}
      snapshots={list}
      mode="snapshot"
      selectedCamera=""
      selectedSnapshotPath={path}
      frameUrl="blob:frame"
      status="ready"
      error=""
      onModeChange={() => {}}
      onSelectCamera={() => {}}
      onSelectSnapshot={setPath}
      onRetry={() => {}}
      loadThumbnail={load}
    />
  );
}

const strip = () => screen.getByRole("group", { name: "Event snapshots" });
const selected = () => within(strip()).getByRole("button", { pressed: true }).getAttribute("aria-label");

describe("snapshot strip", () => {
  beforeEach(() => {
    setActiveLocale("en");
    URL.createObjectURL = vi.fn(() => "blob:thumb");
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(cleanup);

  it("tells snapshots apart by camera and time, and says where you are", () => {
    render(<Card />);
    expect(selected()).toMatch(/^Show snapshot gate · 2:01:05/);
    expect(screen.getByText(/gate · 2:01:05.* · 1 of 3/)).toBeTruthy();
  });

  it("steps with the buttons and arrow keys, and stops at both ends", () => {
    render(<Card />);
    const [previous, next] = [screen.getByRole("button", { name: "Previous snapshot" }), screen.getByRole("button", { name: "Next snapshot" })];
    expect(previous.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(next);
    expect(selected()).toContain("driveway");
    fireEvent.keyDown(strip(), { key: "ArrowRight" });
    expect(selected()).toContain("2:03:05");
    fireEvent.keyDown(strip(), { key: "ArrowRight" });
    expect(selected()).toContain("2:03:05");
    expect(next.getAttribute("aria-disabled")).toBe("true");
  });

  it("narrows to one camera, moves the selection there, and steps within it", () => {
    render(<Card />);
    fireEvent.click(screen.getByRole("button", { name: /^driveway/ }));
    expect(selected()).toContain("driveway");
    expect(screen.getByText(/· 1 of 1/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^gate/ }));
    fireEvent.click(screen.getByRole("button", { name: "Next snapshot" }));
    expect(selected()).toContain("2:03:05");
  });

  it("adds the day only when the incident passes midnight", () => {
    render(<Card list={[snap("a", "gate", at(1)), snap("b", "gate", at(1, 2))]} />);
    expect(selected()).toContain("Jan 1, 2:01:05");
  });

  it("keeps the other pictures when one fails, and releases them on unmount", async () => {
    const view = render(<Card load={(path) => (path.includes("/b/") ? Promise.reject(new Error("gone")) : Promise.resolve(new Blob(["x"])))} />);
    await waitFor(() => expect(strip().querySelectorAll("img")).toHaveLength(2));
    view.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });
});
