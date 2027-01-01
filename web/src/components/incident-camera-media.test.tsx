import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { IncidentCameraMediaView } from "@/components/incident-camera-media";
import {
  cameraLivePlaybackReducer,
  cameraMediaReducer,
  frigateCameraSnapshotPath,
  frigateEventTime,
  frigateCameraStreamPath,
  frigateEventSnapshotPath,
  hasCameraSurface,
  incidentCameraNames,
  incidentEventSnapshots,
  initialCameraLivePlayback,
  initialCameraMediaState,
  isSafeFrigateEventId,
  isSafeFrigateMediaPath,
  mergeFrigateCameras,
  parseSafeFrigateMediaPath,
  resolveLiveCamera,
  resolveSnapshotPath,
  snapshotCameras,
  type CameraMediaState,
} from "@/lib/camera";
import { ObjectUrlPool } from "@/lib/mjpeg";
import type { Incident } from "@/lib/types";

function incident(over: Partial<Incident> = {}): Incident {
  return {
    id: "inc_1",
    source_type: "frigate",
    source_id: "default",
    correlation_key: "perimeter",
    title: "Person detected",
    summary: "Frigate detected person",
    severity: "High",
    status: "New",
    activity_state: "Live",
    requires_ack: true,
    auto_resolve_on_clear: false,
    is_test: false,
    dry_run: false,
    time_scale: 1,
    attributes: {},
    evidence_refs: [],
    signal_count: 1,
    created_at_ms: 0,
    updated_at_ms: 0,
    last_signal_at_ms: 0,
    ...over,
  };
}

describe("Frigate media path safety", () => {
  it("accepts only the three local Frigate proxy shapes", () => {
    expect(frigateEventSnapshotPath("1767200001.1-a")).toBe("/sources/frigate/events/1767200001.1-a/snapshot.jpg");
    expect(frigateCameraSnapshotPath("front_gate")).toBe("/sources/frigate/cameras/front_gate/snapshot.jpg");
    expect(frigateCameraStreamPath("front-gate")).toBe("/sources/frigate/cameras/front-gate/stream");
    expect(frigateEventSnapshotPath("../secret")).toBeNull();
    expect(frigateCameraSnapshotPath("a/b")).toBeNull();
    expect(frigateCameraSnapshotPath("")).toBeNull();
    expect(frigateCameraSnapshotPath("a".repeat(65))).toBeNull();

    expect(parseSafeFrigateMediaPath("/sources/frigate/events/evt-1/snapshot.jpg")).toMatchObject({
      kind: "event_snapshot",
      eventId: "evt-1",
    });
    expect(parseSafeFrigateMediaPath("/sources/frigate/cameras/driveway/snapshot.jpg")).toMatchObject({
      kind: "camera_snapshot",
      camera: "driveway",
    });
    expect(parseSafeFrigateMediaPath("/sources/frigate/cameras/driveway/stream")).toMatchObject({
      kind: "camera_stream",
      camera: "driveway",
    });

    for (const unsafe of [
      "https://frigate.example.com/api/driveway/latest.jpg",
      "http://example.com/snapshot.jpg",
      "/sources/frigate/events/../snapshot.jpg",
      "/sources/frigate/events/evt..1/snapshot.jpg",
      "/sources/frigate/cameras/driveway/snapshot.jpg?token=abc",
      "/sources/frigate/cameras/driveway/snapshot.jpg#fragment",
      "/sources/frigate/cameras/..%2Fdriveway/snapshot.jpg",
      "//evil.example.com/sources/frigate/cameras/a/stream",
      "/other/path",
      "",
    ]) {
      expect(isSafeFrigateMediaPath(unsafe), unsafe).toBe(false);
    }
  });

  it("matches the shared event identifier allowlist and preserves camera ID case", () => {
    for (const valid of ["evt-1", ".hidden", "_event", "a.b-c_d", "a".repeat(128)]) {
      expect(isSafeFrigateEventId(valid), valid).toBe(true);
    }
    for (const invalid of ["", ".", "..", "a..b", "a".repeat(129), "a/b", "a b"]) {
      expect(isSafeFrigateEventId(invalid), invalid).toBe(false);
    }
    expect(frigateEventSnapshotPath(".hidden")).toBe("/sources/frigate/events/.hidden/snapshot.jpg");

    const inc = incident({
      attributes: { camera: "Front_Gate", cameras: "Front_Gate, front_gate" },
      evidence_refs: [],
    });
    expect(incidentCameraNames(inc)).toEqual(["Front_Gate", "front_gate"]);
    expect(mergeFrigateCameras(["Front_Gate"], ["front_gate", "Front_Gate"])).toEqual([
      { name: "Front_Gate", pinned: true },
      { name: "front_gate", pinned: false },
    ]);
  });
});

describe("incident camera discovery and state", () => {
  it("extracts incident cameras, event snapshots and pins incident cameras first", () => {
    const inc = incident({
      attributes: { camera: "front_gate", cameras: "front_gate, driveway, front_gate, bad/cam" },
      evidence_refs: [
        { kind: "camera_snapshot", id: "evt-1", label: "Camera front_gate snapshot", local_path: "/sources/frigate/events/evt-1/snapshot.jpg" },
        { kind: "camera_snapshot", id: "evt-2", label: "Camera driveway snapshot", local_path: "/sources/frigate/events/evt-2/snapshot.jpg" },
        { kind: "camera_snapshot", id: "bad", label: "Bad", local_path: "https://example.com/nope.jpg" },
        { kind: "camera_live", id: "backyard", label: "Camera backyard LIVE", local_path: "/sources/frigate/cameras/backyard/stream" },
        { kind: "clip", id: "clip-1", label: "Clip" },
      ],
    });
    expect(incidentCameraNames(inc)).toEqual(["front_gate", "driveway", "backyard"]);
    expect(mergeFrigateCameras(incidentCameraNames(inc), ["driveway", "backyard", "side_gate"])).toEqual([
      { name: "front_gate", pinned: true },
      { name: "driveway", pinned: true },
      { name: "backyard", pinned: true },
      { name: "side_gate", pinned: false },
    ]);
    expect(incidentEventSnapshots(inc)).toEqual([
      { path: "/sources/frigate/events/evt-1/snapshot.jpg", id: "evt-1", label: "Camera front_gate snapshot", camera: "front_gate" },
      { path: "/sources/frigate/events/evt-2/snapshot.jpg", id: "evt-2", label: "Camera driveway snapshot", camera: "driveway" },
    ]);
    expect(hasCameraSurface(inc)).toBe(true);
    expect(hasCameraSurface(incident({ source_type: "alertmanager", attributes: { alertname: "Disk" }, evidence_refs: [] }))).toBe(false);
    expect(
      hasCameraSurface(incident({ source_type: "custom", attributes: {}, evidence_refs: [{ kind: "clip", id: "c", label: "Clip", local_path: "/sources/frigate/cameras/x/stream" }] })),
    ).toBe(true);
  });

  it("toggles to Live, switches across any Frigate camera, and ignores unsafe selections", () => {
    const snapshots = [
      { path: "/sources/frigate/events/evt-1/snapshot.jpg", id: "evt-1", label: "Front" },
      { path: "/sources/frigate/events/evt-2/snapshot.jpg", id: "evt-2", label: "Driveway" },
    ];
    const cameras = mergeFrigateCameras(["front_gate"], ["driveway", "backyard"]);
    let state: CameraMediaState = initialCameraMediaState({ incidentCameras: ["front_gate"], eventSnapshots: snapshots });
    expect(state).toEqual({
      mode: "snapshot",
      selectedCamera: "front_gate",
      selectedSnapshotPath: snapshots[0]!.path,
    });
    expect(resolveSnapshotPath(state, snapshots)).toBe(snapshots[0]!.path);

    state = cameraMediaReducer(state, { type: "setMode", mode: "live" });
    expect(state.mode).toBe("live");
    expect(resolveLiveCamera(state, cameras)).toBe("front_gate");

    state = cameraMediaReducer(state, { type: "selectCamera", camera: "backyard" });
    expect(state.selectedCamera).toBe("backyard");
    expect(resolveLiveCamera(state, cameras)).toBe("backyard");
    expect(cameraMediaReducer(state, { type: "selectCamera", camera: "../etc" })).toBe(state);

    state = cameraMediaReducer(state, { type: "selectSnapshot", path: snapshots[1]!.path });
    expect(state.selectedSnapshotPath).toBe(snapshots[1]!.path);
    expect(cameraMediaReducer(state, { type: "selectSnapshot", path: "/sources/frigate/cameras/front_gate/stream" })).toBe(state);
    expect(cameraMediaReducer(state, { type: "selectSnapshot", path: "https://evil.example/x.jpg" })).toBe(state);

    const empty = initialCameraMediaState({ incidentCameras: [], eventSnapshots: [] });
    expect(resolveLiveCamera(empty, cameras)).toBe("front_gate");
    expect(resolveSnapshotPath(empty, [])).toBeNull();
    const withCamera = cameraMediaReducer(empty, { type: "ensureCamera", camera: "driveway" });
    expect(resolveSnapshotPath(withCamera, [])).toBe("/sources/frigate/cameras/driveway/snapshot.jpg");
    expect(resolveLiveCamera(withCamera, cameras)).toBe("driveway");
  });

  it("revokes previous frame URLs on replacement and cleans up on unmount", () => {
    let id = 0;
    const revoked: string[] = [];
    const pool = new ObjectUrlPool({
      create: () => `blob:${++id}`,
      revoke: (url) => revoked.push(url),
    });
    const first = pool.set(new Blob(["first"]));
    const second = pool.set(new Blob(["second"]));
    expect(revoked).toEqual([]);
    pool.markLoaded(second);
    expect(revoked).toEqual([first]);
    pool.clear();
    expect(revoked).toEqual([first, second]);
  });
});

describe("event snapshot times and cameras", () => {
  const ref = (id: string, camera: string) => ({
    kind: "camera_snapshot",
    id,
    label: `Camera ${camera} snapshot`,
    local_path: `/sources/frigate/events/${id}/snapshot.jpg`,
  });

  it("reads the start time from Frigate ids only", () => {
    expect(frigateEventTime("1767200001.123456-abc12")).toBe(1_767_200_001_123);
    expect(frigateEventTime("1767200001-abc12")).toBe(1_767_200_001_000);
    for (const id of ["evt-20417", "12345-a", "17672000011.5-a", "1767200001.5"]) expect(frigateEventTime(id), id).toBeUndefined();
  });

  it("sorts by time when every snapshot has one, and keeps incident order otherwise", () => {
    const late = ref("1767200030.5-b", "driveway");
    const early = ref("1767200001.5-a", "gate");
    const ids = (refs: Incident["evidence_refs"]) => incidentEventSnapshots(incident({ evidence_refs: refs })).map((s) => s.id);
    expect(ids([late, early])).toEqual([early.id, late.id]);
    expect(ids([late, ref("evt-1", "gate"), early])).toEqual([late.id, "evt-1", early.id]);
  });

  it("counts snapshots by camera and leaves out labels without one", () => {
    const snapshots = incidentEventSnapshots(
      incident({ evidence_refs: [ref("a", "gate"), ref("b", "driveway"), ref("c", "gate"), { ...ref("d", ""), label: "Best frame" }] }),
    );
    expect(snapshotCameras(snapshots)).toEqual([{ name: "gate", count: 2 }, { name: "driveway", count: 1 }]);
  });
});

describe("live camera playback state", () => {
  it("leaves live immediately on stream drop and marks stale when stills fail with an old frame", () => {
    let state = initialCameraLivePlayback();
    state = cameraLivePlaybackReducer(state, { type: "streamFrame", atMs: 1000 });
    expect(state).toMatchObject({ status: "live", lastFrameAtMs: 1000, hasFrame: true });

    state = cameraLivePlaybackReducer(state, { type: "streamDropped" });
    expect(state.status).not.toBe("live");
    expect(state.status).toBe("connecting");

    state = cameraLivePlaybackReducer(state, { type: "stillFailed" });
    expect(state).toMatchObject({ status: "stale", hasFrame: true, lastFrameAtMs: 1000 });
  });

  it("expires a frozen live frame via the watchdog and recovers with stills", () => {
    let state = cameraLivePlaybackReducer(initialCameraLivePlayback(), { type: "streamFrame", atMs: 1000 });
    state = cameraLivePlaybackReducer(state, { type: "watchdogExpired" });
    expect(state).toMatchObject({ status: "stale", hasFrame: true });
    state = cameraLivePlaybackReducer(state, { type: "stillFrame", atMs: 2000 });
    expect(state).toMatchObject({ status: "stills", hasFrame: true, lastFrameAtMs: 2000 });
    state = cameraLivePlaybackReducer(state, { type: "stillFailed" });
    expect(state.status).toBe("stale");
  });

  it("uses error when stills fail before any frame was ever painted", () => {
    const state = cameraLivePlaybackReducer(initialCameraLivePlayback(), { type: "stillFailed" });
    expect(state).toMatchObject({ status: "error", hasFrame: false });
  });
});

describe("IncidentCameraMediaView", () => {
  const cameras = mergeFrigateCameras(["front_gate", "driveway"], ["driveway", "backyard"]);
  const snapshots = [
    { path: "/sources/frigate/events/evt-1/snapshot.jpg", id: "evt-1", label: "Front entrance" },
    { path: "/sources/frigate/events/evt-2/snapshot.jpg", id: "evt-2", label: "Driveway" },
  ];
  const noop = () => {};

  it("renders the event snapshot by default with frame selector and mode toggle", () => {
    const html = renderToStaticMarkup(
      <IncidentCameraMediaView
        cameras={cameras}
        snapshots={snapshots}
        mode="snapshot"
        selectedCamera="front_gate"
        selectedSnapshotPath={snapshots[0]!.path}
        frameUrl="blob:snapshot-1"
        status="ready"
        error=""
        onModeChange={noop}
        onSelectCamera={noop}
        onSelectSnapshot={noop}
        onRetry={noop}
      />,
    );
    expect(html).toContain('data-camera-media="true"');
    expect(html).toContain('data-mode="snapshot"');
    expect(html).toContain("Event Snapshot");
    expect(html).toContain(">Live<");
    expect(html).toContain('src="blob:snapshot-1"');
    expect(html).toContain("Front entrance");
    expect(html).toContain("Driveway");
    expect(html).toContain('aria-label="Event snapshots"');
    expect(html).toContain('aria-label="Expand camera view"');
    expect(html).toContain("Event snapshot Front entrance");
  });

  it("renders Live mode with all Frigate cameras, pinned first, and a pulsing LIVE badge", () => {
    const html = renderToStaticMarkup(
      <IncidentCameraMediaView
        cameras={cameras}
        snapshots={snapshots}
        mode="live"
        selectedCamera="backyard"
        selectedSnapshotPath={snapshots[0]!.path}
        frameUrl="blob:live-frame"
        status="live"
        error=""
        onModeChange={noop}
        onSelectCamera={noop}
        onSelectSnapshot={noop}
        onRetry={noop}
      />,
    );
    expect(html).toContain('data-mode="live"');
    expect(html).toContain('data-camera-status="live"');
    expect(html).toContain("LIVE");
    expect(html).toContain("beacon");
    expect(html).toContain('aria-label="Frigate cameras"');
    for (const camera of ["front_gate", "driveway", "backyard"]) {
      expect(html).toContain(`aria-label="Show camera ${camera}"`);
    }
    expect(html).toContain('title="Incident camera"');
    expect(html).toContain('aria-label="Show camera backyard" aria-pressed="true"');
    expect(html).toContain("Live camera view from backyard");
    expect(html).not.toContain('aria-label="Event snapshots"');
  });

  it("shows the stills fallback status and an actionable error state", () => {
    const stills = renderToStaticMarkup(
      <IncidentCameraMediaView
        cameras={cameras}
        snapshots={snapshots}
        mode="live"
        selectedCamera="front_gate"
        selectedSnapshotPath={snapshots[0]!.path}
        frameUrl="blob:still"
        status="stills"
        error=""
        onModeChange={noop}
        onSelectCamera={noop}
        onSelectSnapshot={noop}
        onRetry={noop}
      />,
    );
    expect(stills).toContain("Stills · 2s");
    expect(stills).toContain('data-camera-status="stills"');
    expect(stills).not.toContain('data-camera-status="live"');

    const failed = renderToStaticMarkup(
      <IncidentCameraMediaView
        cameras={cameras}
        snapshots={snapshots}
        mode="snapshot"
        selectedCamera="front_gate"
        selectedSnapshotPath="/sources/frigate/cameras/front_gate/snapshot.jpg"
        frameUrl={null}
        status="error"
        error="Could not load the camera snapshot."
        onModeChange={noop}
        onSelectCamera={noop}
        onSelectSnapshot={noop}
        onRetry={noop}
      />,
    );
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("Could not load the camera snapshot.");
    expect(failed).toContain("Try again");
  });

  it("shows a dimmed interrupted state instead of a pulsing LIVE badge for a stale live frame", () => {
    const html = renderToStaticMarkup(
      <IncidentCameraMediaView
        cameras={cameras}
        snapshots={snapshots}
        mode="live"
        selectedCamera="front_gate"
        selectedSnapshotPath={snapshots[0]!.path}
        frameUrl="blob:frozen-frame"
        status="stale"
        error="Stream interrupted"
        onModeChange={noop}
        onSelectCamera={noop}
        onSelectSnapshot={noop}
        onRetry={noop}
      />,
    );
    expect(html).toContain('data-status="stale"');
    expect(html).toContain("Stream interrupted");
    expect(html).toContain("opacity-40");
    expect(html).not.toContain('data-camera-status="live"');
    expect(html).not.toContain("beacon");
  });

  it("offers an explicit current camera image fallback when an event snapshot is unavailable", () => {
    const unavailable = renderToStaticMarkup(
      <IncidentCameraMediaView
        cameras={cameras}
        snapshots={snapshots}
        mode="snapshot"
        selectedCamera="front_gate"
        selectedSnapshotPath={snapshots[0]!.path}
        frameUrl={null}
        status="error"
        error="This event snapshot is unavailable."
        onModeChange={noop}
        onSelectCamera={noop}
        onSelectSnapshot={noop}
        onRetry={noop}
      />,
    );
    expect(unavailable).toContain("This event snapshot is unavailable.");
    expect(unavailable).toContain("View latest camera image");
    expect(unavailable).not.toContain('data-camera-frame');

    const latest = renderToStaticMarkup(
      <IncidentCameraMediaView
        cameras={cameras}
        snapshots={snapshots}
        mode="snapshot"
        selectedCamera="front_gate"
        selectedSnapshotPath={snapshots[0]!.path}
        frameUrl="blob:latest"
        status="ready"
        error=""
        latestImage
        onModeChange={noop}
        onSelectCamera={noop}
        onSelectSnapshot={noop}
        onRetry={noop}
      />,
    );
    expect(latest).toContain("Current camera image · front_gate");
    expect(latest).toContain("Current camera image");
    expect(latest).toContain("Latest snapshot from front_gate");
  });
});
