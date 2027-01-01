/** Safe local Frigate media paths, incident camera discovery and camera card state. */
import type { EvidenceRef, Incident } from "./types";

export type CameraMediaMode = "snapshot" | "live";
export type CameraMediaStatus = "idle" | "loading" | "connecting" | "ready" | "live" | "stills" | "stale" | "error";

export interface CameraOption {
  name: string;
  pinned: boolean;
}

export interface EventSnapshotOption {
  path: string;
  id: string;
  label: string;
  camera?: string;
  /** When the Frigate event began. */
  at_ms?: number;
}

export interface CameraLivePlaybackState {
  status: CameraMediaStatus;
  lastFrameAtMs: number | null;
  hasFrame: boolean;
}

export type CameraLivePlaybackAction =
  | { type: "reset" }
  | { type: "streamFrame"; atMs: number }
  | { type: "stillFrame"; atMs: number }
  | { type: "streamDropped" }
  | { type: "watchdogExpired" }
  | { type: "stillFailed" }
  | { type: "failed" };

export function initialCameraLivePlayback(): CameraLivePlaybackState {
  return { status: "connecting", lastFrameAtMs: null, hasFrame: false };
}

/**
 * Live camera playback transitions. A frozen or dropped stream must never keep a pulsing LIVE
 * badge: stream loss leaves `live` immediately, the watchdog expires to `stale`, and a failed
 * stills fallback keeps a previously painted frame visible only as an interrupted `stale` view.
 */
export function cameraLivePlaybackReducer(
  state: CameraLivePlaybackState,
  action: CameraLivePlaybackAction,
): CameraLivePlaybackState {
  switch (action.type) {
    case "reset":
      return { status: "connecting", lastFrameAtMs: null, hasFrame: false };
    case "streamFrame":
      return { status: "live", lastFrameAtMs: action.atMs, hasFrame: true };
    case "stillFrame":
      return { status: "stills", lastFrameAtMs: action.atMs, hasFrame: true };
    case "streamDropped":
      return state.status === "live" ? { ...state, status: "connecting" } : state;
    case "watchdogExpired":
      return state.status === "live" ? { ...state, status: "stale" } : state;
    case "stillFailed":
      return { ...state, status: state.hasFrame ? "stale" : "error" };
    case "failed":
      return { ...state, status: "error" };
  }
}

export type SafeFrigateMedia =
  | { kind: "event_snapshot"; eventId: string; path: string }
  | { kind: "camera_snapshot"; camera: string; path: string }
  | { kind: "camera_stream"; camera: string; path: string };

const SAFE_CAMERA_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_EVENT_ID = /^[A-Za-z0-9._-]{1,128}$/;

export function isSafeFrigateCameraId(value: string): boolean {
  return SAFE_CAMERA_ID.test(value);
}

/** Mirrors the server and iOS event allowlist: `[A-Za-z0-9._-]`, 1..128 chars, never `.` or `..`. */
export function isSafeFrigateEventId(value: string): boolean {
  return value.length >= 1 && value.length <= 128 && SAFE_EVENT_ID.test(value) && value !== "." && !value.includes("..");
}

export function frigateEventSnapshotPath(eventId: string): string | null {
  return isSafeFrigateEventId(eventId) ? `/sources/frigate/events/${eventId}/snapshot.jpg` : null;
}

export function frigateCameraSnapshotPath(camera: string): string | null {
  return isSafeFrigateCameraId(camera) ? `/sources/frigate/cameras/${camera}/snapshot.jpg` : null;
}

export function frigateCameraStreamPath(camera: string): string | null {
  return isSafeFrigateCameraId(camera) ? `/sources/frigate/cameras/${camera}/stream` : null;
}

/** Validates only the three local Frigate proxy shapes; arbitrary URLs and paths never pass. */
export function parseSafeFrigateMediaPath(path: string | null | undefined): SafeFrigateMedia | null {
  const value = (path ?? "").trim();
  if (!value || value.includes("?") || value.includes("#") || value.includes("..")) return null;
  const event = /^\/sources\/frigate\/events\/([^/]+)\/snapshot\.jpg$/.exec(value);
  if (event && isSafeFrigateEventId(event[1]!)) {
    return { kind: "event_snapshot", eventId: event[1]!, path: value };
  }
  const camera = /^\/sources\/frigate\/cameras\/([^/]+)\/(snapshot\.jpg|stream)$/.exec(value);
  if (camera && isSafeFrigateCameraId(camera[1]!)) {
    return camera[2] === "stream"
      ? { kind: "camera_stream", camera: camera[1]!, path: value }
      : { kind: "camera_snapshot", camera: camera[1]!, path: value };
  }
  return null;
}

export function isSafeFrigateMediaPath(path: string | null | undefined): boolean {
  return parseSafeFrigateMediaPath(path) !== null;
}

export function isCameraEvidenceRef(ref: Pick<EvidenceRef, "kind" | "local_path">): boolean {
  return ref.kind === "camera_snapshot" || ref.kind === "camera_live" || isSafeFrigateMediaPath(ref.local_path);
}

/** Cameras tied directly to the incident: attributes first, then live camera evidence refs. */
export function incidentCameraNames(incident: Pick<Incident, "attributes" | "evidence_refs">): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const name = (raw ?? "").trim();
    if (!isSafeFrigateCameraId(name)) return;
    if (seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  add(incident.attributes.camera);
  for (const part of (incident.attributes.cameras ?? "").split(/[,;]+/)) add(part);
  for (const ref of incident.evidence_refs) {
    if (ref.kind !== "camera_live") continue;
    add(ref.id);
    const parsed = parseSafeFrigateMediaPath(ref.local_path);
    if (parsed?.kind === "camera_stream") add(parsed.camera);
  }
  return out;
}

/** Pins incident cameras first, then appends every other Frigate camera without duplicates. */
export function mergeFrigateCameras(incidentCameras: readonly string[], allCameras: readonly string[]): CameraOption[] {
  const out: CameraOption[] = [];
  const byKey = new Map<string, CameraOption>();
  const add = (raw: string, pinned: boolean) => {
    const name = raw.trim();
    if (!isSafeFrigateCameraId(name)) return;
    const existing = byKey.get(name);
    if (existing) {
      if (pinned) existing.pinned = true;
      return;
    }
    const option: CameraOption = { name, pinned };
    byKey.set(name, option);
    out.push(option);
  };
  for (const camera of incidentCameras) add(camera, true);
  for (const camera of allCameras) add(camera, false);
  return out;
}

/** Frigate event ids begin with the start time in seconds: `1767200001.123456-abc12`. */
export function frigateEventTime(eventId: string): number | undefined {
  const match = /^(\d{10}(?:\.\d{1,9})?)-/.exec(eventId);
  return match ? Math.round(Number(match[1]) * 1000) : undefined;
}

/** The camera in the server's own label, `Camera driveway snapshot`. */
function labelCamera(label: string): string | undefined {
  const name = /^Camera (\S+) snapshot$/.exec(label)?.[1];
  return name && isSafeFrigateCameraId(name) ? name : undefined;
}

/** Cameras with snapshots and how many each has, by first appearance. */
export function snapshotCameras(snapshots: readonly EventSnapshotOption[]): { name: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const { camera } of snapshots) if (camera) counts.set(camera, (counts.get(camera) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count }));
}

/** Event snapshots, oldest first when every one of them has a time, otherwise in incident order. */
export function incidentEventSnapshots(incident: Pick<Incident, "evidence_refs">): EventSnapshotOption[] {
  const out: EventSnapshotOption[] = [];
  const seen = new Set<string>();
  for (const ref of incident.evidence_refs) {
    if (ref.kind !== "camera_snapshot") continue;
    const parsed = parseSafeFrigateMediaPath(ref.local_path);
    if (!parsed || parsed.kind === "camera_stream" || seen.has(parsed.path)) continue;
    seen.add(parsed.path);
    if (parsed.kind === "event_snapshot") {
      out.push({
        path: parsed.path,
        id: ref.id.trim() || parsed.eventId,
        label: ref.label.trim() || parsed.eventId,
        camera: labelCamera(ref.label.trim()),
        at_ms: frigateEventTime(parsed.eventId),
      });
    } else {
      out.push({
        path: parsed.path,
        id: ref.id.trim() || parsed.camera,
        label: ref.label.trim() || parsed.camera,
        camera: parsed.camera,
      });
    }
  }
  // Snapshots attach when Frigate has saved them, which is not the order things happened in.
  return out.every((s) => s.at_ms !== undefined) ? out.sort((a, b) => a.at_ms! - b.at_ms!) : out;
}

export function hasCameraSurface(
  incident: Pick<Incident, "source_type" | "attributes" | "evidence_refs">,
): boolean {
  return (
    incident.source_type === "frigate" ||
    Boolean(incident.attributes.camera?.trim() || incident.attributes.cameras?.trim()) ||
    incident.evidence_refs.some(isCameraEvidenceRef)
  );
}

export interface CameraMediaState {
  mode: CameraMediaMode;
  selectedCamera: string;
  selectedSnapshotPath: string | null;
}

export type CameraMediaAction =
  | { type: "setMode"; mode: CameraMediaMode }
  | { type: "selectCamera"; camera: string }
  | { type: "selectSnapshot"; path: string }
  | { type: "ensureCamera"; camera: string }
  | { type: "ensureSnapshot"; path: string };

export function initialCameraMediaState(
  options: { eventSnapshots?: readonly EventSnapshotOption[]; incidentCameras?: readonly string[] } = {},
): CameraMediaState {
  return {
    mode: "snapshot",
    selectedCamera: options.incidentCameras?.[0] ?? "",
    selectedSnapshotPath: options.eventSnapshots?.[0]?.path ?? null,
  };
}

export function cameraMediaReducer(state: CameraMediaState, action: CameraMediaAction): CameraMediaState {
  switch (action.type) {
    case "setMode":
      return action.mode === state.mode ? state : { ...state, mode: action.mode };
    case "selectCamera": {
      const camera = action.camera.trim();
      if (!isSafeFrigateCameraId(camera) || camera === state.selectedCamera) return state;
      return { ...state, selectedCamera: camera };
    }
    case "selectSnapshot": {
      const parsed = parseSafeFrigateMediaPath(action.path);
      if (!parsed || parsed.kind === "camera_stream") return state;
      return { ...state, selectedSnapshotPath: parsed.path };
    }
    case "ensureCamera":
      return state.selectedCamera || !isSafeFrigateCameraId(action.camera)
        ? state
        : { ...state, selectedCamera: action.camera };
    case "ensureSnapshot": {
      if (state.selectedSnapshotPath) return state;
      const parsed = parseSafeFrigateMediaPath(action.path);
      return parsed && parsed.kind !== "camera_stream" ? { ...state, selectedSnapshotPath: parsed.path } : state;
    }
  }
}

export function resolveLiveCamera(state: CameraMediaState, cameras: readonly CameraOption[]): string {
  if (state.selectedCamera) return state.selectedCamera;
  return cameras[0]?.name ?? "";
}

export function resolveSnapshotPath(
  state: CameraMediaState,
  eventSnapshots: readonly EventSnapshotOption[],
): string | null {
  if (state.selectedSnapshotPath) {
    const parsed = parseSafeFrigateMediaPath(state.selectedSnapshotPath);
    if (parsed && parsed.kind !== "camera_stream") return parsed.path;
  }
  if (eventSnapshots[0]) return eventSnapshots[0].path;
  return state.selectedCamera ? frigateCameraSnapshotPath(state.selectedCamera) : null;
}
