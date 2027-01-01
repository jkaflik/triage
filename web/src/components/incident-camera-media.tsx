import { cn } from "cn";
import { CameraIcon, ChevronLeftIcon, ChevronRightIcon, ImageOffIcon, Loader2Icon, Maximize2Icon, RefreshCwIcon, VideoIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent } from "react";
import { SnapshotStrip, snapshotTitle, spansDays, type LoadThumbnail } from "@/components/incident-snapshot-strip";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  cameraLivePlaybackReducer,
  cameraMediaReducer,
  frigateCameraSnapshotPath,
  frigateCameraStreamPath,
  hasCameraSurface,
  incidentCameraNames,
  incidentEventSnapshots,
  initialCameraLivePlayback,
  initialCameraMediaState,
  mergeFrigateCameras,
  parseSafeFrigateMediaPath,
  resolveLiveCamera,
  resolveSnapshotPath,
  type CameraMediaMode,
  type CameraMediaStatus,
  type CameraOption,
  type EventSnapshotOption,
} from "@/lib/camera";
import { useI18n } from "@/lib/i18n";
import { ObjectUrlPool, pumpMjpegResponse, readBoundedBlob } from "@/lib/mjpeg";
import { useFrigateCameras } from "@/lib/queries";
import { useApi } from "@/lib/session";
import type { Incident } from "@/lib/types";

const SNAPSHOT_POLL_MS = 2000;
export const CAMERA_FRAME_STALE_MS = 10_000;

export interface IncidentCameraMediaViewProps {
  cameras: readonly CameraOption[];
  snapshots: readonly EventSnapshotOption[];
  mode: CameraMediaMode;
  selectedCamera: string;
  selectedSnapshotPath: string | null;
  frameUrl: string | null;
  status: CameraMediaStatus;
  error: string;
  latestImage?: boolean;
  onModeChange: (mode: CameraMediaMode) => void;
  onSelectCamera: (camera: string) => void;
  onSelectSnapshot: (path: string) => void;
  onRetry: () => void;
  onFrameLoad?: () => void;
  onFrameError?: () => void;
  onViewLatestImage?: () => void;
  loadThumbnail?: LoadThumbnail;
}

/** Previous and next on top of the picture. At either end the button stays, so the keyboard keeps its place. */
function StepButtons({ onPrevious, onNext }: { onPrevious?: () => void; onNext?: () => void }) {
  const { t } = useI18n();
  if (!onPrevious && !onNext) return null;
  return [
    { key: "previous", label: t("camera.previousSnapshot"), go: onPrevious, icon: ChevronLeftIcon, side: "left-3" },
    { key: "next", label: t("camera.nextSnapshot"), go: onNext, icon: ChevronRightIcon, side: "right-3" },
  ].map(({ key, label, go, icon: Icon, side }) => (
    <button
      key={key}
      type="button"
      onClick={go}
      aria-label={label}
      aria-disabled={!go}
      className={cn(
        "absolute top-1/2 z-10 grid size-9 -translate-y-1/2 place-items-center rounded-full bg-black/55 text-white/90 backdrop-blur transition outline-none focus-visible:ring-2 focus-visible:ring-white",
        go ? "hover:bg-black/80" : "cursor-default opacity-35",
        side,
      )}
    >
      <Icon className="size-5" aria-hidden="true" />
    </button>
  ));
}

function StatusBadge({
  mode,
  status,
  hasFrame,
}: {
  mode: CameraMediaMode;
  status: CameraMediaStatus;
  hasFrame: boolean;
}) {
  const { t } = useI18n();
  if (mode !== "live") return null;
  if (status === "live") {
    return (
      <span
        data-camera-status="live"
        className="inline-flex items-center gap-1.5 rounded-full bg-black/70 px-2 py-0.5 text-[10px] font-semibold tracking-wider text-white uppercase backdrop-blur"
      >
        <span className="beacon size-1.5 rounded-full bg-critical text-critical" aria-hidden="true" />
        {t("camera.liveBadge")}
      </span>
    );
  }
  if (status === "stills") {
    return (
      <span
        data-camera-status="stills"
        className="inline-flex items-center rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-medium text-white/85 backdrop-blur"
      >
        {t("camera.stillsBadge")}
      </span>
    );
  }
  if (status === "stale") {
    return (
      <span
        data-camera-status="stale"
        className="inline-flex items-center rounded-full bg-black/70 px-2 py-0.5 text-[10px] font-medium text-white/90 backdrop-blur"
      >
        {t("camera.interruptedBadge")}
      </span>
    );
  }
  if (status === "connecting" && hasFrame) {
    return (
      <span
        data-camera-status="reconnecting"
        className="inline-flex items-center rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-medium text-white/85 backdrop-blur"
      >
        {t("camera.reconnectingBadge")}
      </span>
    );
  }
  return null;
}

/** Presentational camera card. Kept free of data hooks so every state can be rendered in tests. */
export function IncidentCameraMediaView({
  cameras,
  snapshots,
  mode,
  selectedCamera,
  selectedSnapshotPath,
  frameUrl,
  status,
  error,
  latestImage = false,
  onModeChange,
  onSelectCamera,
  onSelectSnapshot,
  onRetry,
  onFrameLoad,
  onFrameError,
  onViewLatestImage,
  loadThumbnail,
}: IncidentCameraMediaViewProps) {
  const { locale, t } = useI18n();
  const [cameraFilter, setCameraFilter] = useState("");
  const activeCamera = selectedCamera || cameras[0]?.name || "";
  const activeSnapshot = latestImage ? undefined : snapshots.find((snapshot) => snapshot.path === selectedSnapshotPath);
  const selectedMedia = latestImage ? null : parseSafeFrigateMediaPath(selectedSnapshotPath);
  const showingEventSnapshot = Boolean(activeSnapshot) || selectedMedia?.kind === "event_snapshot";
  const showingLatestImage = mode === "snapshot" && !showingEventSnapshot && Boolean(activeCamera);
  const withDay = useMemo(() => spansDays(snapshots), [snapshots]);
  const activeTitle = activeSnapshot ? snapshotTitle(activeSnapshot, withDay, locale) : t("camera.eventSnapshot");
  const browsable = cameraFilter ? snapshots.filter((s) => s.camera === cameraFilter) : snapshots;
  const position = browsable.findIndex((s) => s.path === selectedSnapshotPath);
  const canBrowse = mode === "snapshot" && snapshots.length > 1;
  const step = (by: number) => {
    const target = canBrowse && position >= 0 ? browsable[position + by] : undefined;
    return target && (() => onSelectSnapshot(target.path));
  };
  const onArrowKey = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const move = e.key === "ArrowLeft" ? step(-1) : e.key === "ArrowRight" ? step(1) : undefined;
    if (!move) return;
    e.preventDefault();
    move();
  };
  const selectCameraFilter = (camera: string) => {
    setCameraFilter(camera);
    const first = snapshots.find((s) => s.camera === camera);
    if (camera && first && activeSnapshot?.camera !== camera) onSelectSnapshot(first.path);
  };
  const subtitle =
    mode === "live"
      ? activeCamera || t("camera.noCamera")
      : showingEventSnapshot
        ? [activeTitle, canBrowse && position >= 0 && t("camera.snapshotPosition", { index: position + 1, total: browsable.length })]
            .filter(Boolean)
            .join(" · ")
        : showingLatestImage
          ? t("camera.latestCameraImage", { camera: activeCamera })
          : t("camera.noCamera");
  const alt =
    mode === "live" && activeCamera
      ? t("camera.altLive", { camera: activeCamera })
      : showingEventSnapshot
        ? t("camera.altEvent", { label: activeTitle })
        : activeCamera
          ? t("camera.altLatest", { camera: activeCamera })
          : t("camera.altEvent", { label: t("camera.eventSnapshot") });
  const loadingLabel =
    status === "connecting"
      ? t("camera.connecting")
      : mode === "live"
        ? t("camera.connecting")
        : t("camera.loadingSnapshot");
  const errorLabel = error || (mode === "live" ? t("camera.liveError") : t("camera.snapshotError"));
  const eventSnapshotFailed =
    mode === "snapshot" && status === "error" && !latestImage && selectedMedia?.kind === "event_snapshot";
  const showSwitcher = cameras.length > 0 && (mode === "live" || snapshots.length === 0);

  return (
    <section data-camera-media data-mode={mode} data-status={status} className="overflow-hidden rounded-lg border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground" aria-hidden="true">
            {mode === "live" ? <VideoIcon className="size-4" /> : <CameraIcon className="size-4" />}
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">{t("camera.title")}</h2>
              <StatusBadge mode={mode} status={status} hasFrame={Boolean(frameUrl)} />
            </div>
            <p className="truncate text-xs text-muted-foreground">{subtitle}</p>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={mode}
            onValueChange={(value) => value && onModeChange(value as CameraMediaMode)}
            aria-label={t("camera.modeToggleAria")}
          >
            <ToggleGroupItem value="snapshot">
              <CameraIcon className="size-3.5" aria-hidden="true" />
              {t("camera.eventSnapshot")}
            </ToggleGroupItem>
            <ToggleGroupItem value="live">
              <VideoIcon className="size-3.5" aria-hidden="true" />
              {t("camera.live")}
            </ToggleGroupItem>
          </ToggleGroup>
          <Dialog>
            <DialogTrigger asChild>
              <Button type="button" variant="ghost" size="icon-sm" aria-label={t("camera.expand")} title={t("camera.expand")}>
                <Maximize2Icon />
              </Button>
            </DialogTrigger>
            <DialogContent
              onKeyDown={onArrowKey}
              className="max-w-[min(94vw,72rem)] gap-0 overflow-hidden border-0 bg-black p-1 sm:max-w-[min(94vw,72rem)]"
            >
              <DialogTitle className="sr-only">{t("camera.title")}</DialogTitle>
              <div className="relative aspect-video w-full overflow-hidden rounded-md bg-black">
                {frameUrl ? (
                  <img
                    src={frameUrl}
                    alt={alt}
                    onError={onFrameError}
                    className={cn("size-full object-contain", status === "stale" && "opacity-40")}
                  />
                ) : (
                  <div className="grid size-full place-items-center text-sm text-white/70">
                    {status === "error" ? errorLabel : loadingLabel}
                  </div>
                )}
                <StepButtons onPrevious={step(-1)} onNext={step(1)} />
                {canBrowse && !latestImage && (
                  <span className="pointer-events-none absolute bottom-3 left-3 rounded-full bg-black/60 px-2.5 py-1 text-xs text-white/90 backdrop-blur">
                    {subtitle}
                  </span>
                )}
                <div className="absolute top-3 left-3">
                  <StatusBadge mode={mode} status={status} hasFrame={Boolean(frameUrl)} />
                </div>
              </div>
            </DialogContent>
          </Dialog>
        </div>
      </div>

      <div onKeyDown={onArrowKey}>
        <div className="relative aspect-video w-full overflow-hidden bg-black">
          <StepButtons onPrevious={step(-1)} onNext={step(1)} />
          {frameUrl ? (
            <img
              src={frameUrl}
              alt={alt}
              onLoad={onFrameLoad}
              onError={onFrameError}
              data-camera-frame
              className={cn("size-full object-contain", status === "stale" && "opacity-40")}
            />
          ) : status === "error" || status === "stale" ? null : (
            <div className="absolute inset-0 grid place-items-center text-white/75">
              <div role="status" className="flex flex-col items-center gap-2 text-sm">
                <Loader2Icon className="size-5 animate-spin" aria-hidden="true" />
                {loadingLabel}
              </div>
            </div>
          )}
          {status === "error" && (
            <div className="absolute inset-0 grid place-items-center bg-black/80 p-6 text-center text-white">
              <div role="alert" className="flex max-w-sm flex-col items-center gap-2.5">
                <ImageOffIcon className="size-6 text-white/70" aria-hidden="true" />
                <p className="text-sm font-medium">
                  {eventSnapshotFailed ? t("camera.eventSnapshotUnavailable") : errorLabel}
                </p>
                <div className="flex flex-wrap justify-center gap-2">
                  {eventSnapshotFailed && activeCamera && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => (onViewLatestImage ? onViewLatestImage() : onModeChange("live"))}
                    >
                      <CameraIcon data-icon="inline-start" />
                      {t("camera.viewLatestImage")}
                    </Button>
                  )}
                  <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
                    <RefreshCwIcon data-icon="inline-start" />
                    {t("common.tryAgain")}
                  </Button>
                </div>
              </div>
            </div>
          )}
          {status === "stale" && (
            <div className="absolute inset-0 grid place-items-center bg-black/50 p-6 text-center text-white">
              <div role="alert" className="flex max-w-sm flex-col items-center gap-2.5">
                <ImageOffIcon className="size-6 text-white/70" aria-hidden="true" />
                <p className="text-sm font-medium">{t("camera.streamInterrupted")}</p>
                <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
                  <RefreshCwIcon data-icon="inline-start" />
                  {t("common.tryAgain")}
                </Button>
              </div>
            </div>
          )}
          {mode === "live" && activeCamera && frameUrl && (
            <span className="pointer-events-none absolute bottom-3 left-3 rounded-full bg-black/55 px-2.5 py-1 font-mono text-[11px] text-white/90 backdrop-blur">
              {activeCamera}
            </span>
          )}
          {mode === "snapshot" && showingLatestImage && frameUrl && (
            <span className="pointer-events-none absolute right-3 bottom-3 rounded-full bg-black/55 px-2.5 py-1 text-[11px] font-medium text-white/90 backdrop-blur">
              {t("camera.currentImageBadge")}
            </span>
          )}
        </div>

        {showSwitcher && (
          <div
            role="group"
            aria-label={t("camera.camerasAria")}
            className="flex flex-wrap items-center gap-1.5 border-t bg-card px-4 py-2.5"
          >
            {cameras.map((camera) => {
              const active = camera.name === activeCamera;
              return (
                <button
                  key={camera.name}
                  type="button"
                  aria-label={t("camera.cameraButtonAria", { camera: camera.name })}
                  aria-pressed={active}
                  title={camera.pinned ? t("camera.pinnedHint") : undefined}
                  onClick={() => onSelectCamera(camera.name)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "border-primary/45 bg-primary/10 text-foreground"
                      : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  {camera.pinned && <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />}
                  {camera.name}
                </button>
              );
            })}
          </div>
        )}

        {canBrowse && (
          <SnapshotStrip
            snapshots={snapshots}
            selectedPath={latestImage ? null : selectedSnapshotPath}
            camera={cameraFilter}
            onSelectCamera={selectCameraFilter}
            onSelect={onSelectSnapshot}
            loadThumbnail={loadThumbnail}
          />
        )}
      </div>
    </section>
  );
}

/** Camera media card for an incident: event snapshot first, live stream and camera switching on demand. */
export function IncidentCameraMedia({ incident }: { incident: Incident }) {
  const { client } = useApi();
  const { t } = useI18n();
  const camerasQuery = useFrigateCameras(hasCameraSurface(incident));
  const incidentCameras = useMemo(() => incidentCameraNames(incident), [incident]);
  const eventSnapshots = useMemo(() => incidentEventSnapshots(incident), [incident]);
  const cameras = useMemo(
    () => mergeFrigateCameras(incidentCameras, camerasQuery.data?.cameras ?? []),
    [incidentCameras, camerasQuery.data?.cameras],
  );
  const [state, dispatch] = useReducer(cameraMediaReducer, { incidentCameras, eventSnapshots }, initialCameraMediaState);
  const [livePlayback, dispatchLive] = useReducer(cameraLivePlaybackReducer, initialCameraLivePlayback());
  const [snapshotStatus, setSnapshotStatus] = useState<CameraMediaStatus>("loading");
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [retryNonce, setRetryNonce] = useState(0);
  const [latestRequested, setLatestRequested] = useState(false);
  const poolRef = useRef<ObjectUrlPool | null>(null);
  if (!poolRef.current) poolRef.current = new ObjectUrlPool();
  const pool = poolRef.current;

  const liveCamera = resolveLiveCamera(state, cameras);
  const latestCameraSnapshotPath = liveCamera ? frigateCameraSnapshotPath(liveCamera) : null;
  const selectedSnapshotPath = resolveSnapshotPath(state, eventSnapshots);
  const snapshotPath =
    state.mode !== "snapshot"
      ? null
      : latestRequested && latestCameraSnapshotPath
        ? latestCameraSnapshotPath
        : selectedSnapshotPath;
  const parsedSnapshotPath = parseSafeFrigateMediaPath(snapshotPath);
  const latestImage = state.mode === "snapshot" && parsedSnapshotPath?.kind === "camera_snapshot";
  const status = state.mode === "live" ? livePlayback.status : snapshotStatus;

  useEffect(() => {
    if (!state.selectedCamera && cameras[0]) dispatch({ type: "ensureCamera", camera: cameras[0].name });
  }, [state.selectedCamera, cameras]);

  useEffect(() => {
    if (!state.selectedSnapshotPath && eventSnapshots[0]) dispatch({ type: "ensureSnapshot", path: eventSnapshots[0].path });
  }, [state.selectedSnapshotPath, eventSnapshots]);

  useEffect(() => {
    setLatestRequested(false);
  }, [state.mode, state.selectedSnapshotPath]);

  useEffect(() => () => pool.clear(), [pool]);

  // Event snapshot or latest camera snapshot.
  useEffect(() => {
    if (state.mode !== "snapshot") return;
    pool.clear();
    setFrameUrl(null);
    setError("");
    if (!snapshotPath) {
      setSnapshotStatus("error");
      setError(t("camera.noCamera"));
      return;
    }
    const abort = new AbortController();
    let active = true;
    const eventSnapshot = parseSafeFrigateMediaPath(snapshotPath)?.kind === "event_snapshot";
    setSnapshotStatus("loading");
    void (async () => {
      try {
        const res = await client.fetchRaw(snapshotPath, { accept: "image/*", signal: abort.signal });
        if (!res.ok) throw new Error("snapshot failed");
        const blob = await readBoundedBlob(res);
        if (!active || abort.signal.aborted) return;
        const url = pool.set(blob);
        setFrameUrl(url);
        setSnapshotStatus("ready");
      } catch {
        if (!active || abort.signal.aborted) return;
        setSnapshotStatus("error");
        setError(eventSnapshot ? t("camera.eventSnapshotUnavailable") : t("camera.snapshotError"));
      }
    })();
    return () => {
      active = false;
      abort.abort();
      pool.clear();
    };
  }, [state.mode, snapshotPath, retryNonce, client, pool, t]);

  // Live MJPEG stream with freshness watchdog and graceful fallback to 2-second stills.
  useEffect(() => {
    if (state.mode !== "live") return;
    pool.clear();
    setFrameUrl(null);
    setError("");
    const streamPath = liveCamera ? frigateCameraStreamPath(liveCamera) : null;
    const cameraSnapshotPath = liveCamera ? frigateCameraSnapshotPath(liveCamera) : null;
    if (!liveCamera || !streamPath || !cameraSnapshotPath) {
      dispatchLive({ type: "failed" });
      setError(t("camera.noCamera"));
      return;
    }
    const abort = new AbortController();
    const streamAbort = new AbortController();
    let active = true;
    let liveStreamActive = true;
    let polling = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
    let lastFrameAtMs: number | null = null;
    const startedAt = Date.now();
    dispatchLive({ type: "reset" });

    const applyFrame = (blob: Blob) => {
      if (!active || abort.signal.aborted) return;
      const url = pool.set(blob);
      setFrameUrl(url);
    };

    const clearWatchdog = () => {
      if (watchdogTimer !== undefined) {
        clearTimeout(watchdogTimer);
        watchdogTimer = undefined;
      }
    };

    const pollStills = async () => {
      if (!active || abort.signal.aborted) return;
      try {
        const res = await client.fetchRaw(cameraSnapshotPath, { accept: "image/*", signal: abort.signal });
        if (res.status === 401 || res.status === 403) {
          if (active) {
            dispatchLive({ type: "failed" });
            setError(t("camera.liveError"));
          }
          return;
        }
        if (!res.ok) throw new Error("stills failed");
        const blob = await readBoundedBlob(res);
        if (!active || abort.signal.aborted) return;
        applyFrame(blob);
        lastFrameAtMs = Date.now();
        dispatchLive({ type: "stillFrame", atMs: lastFrameAtMs });
        setError("");
      } catch {
        if (!active || abort.signal.aborted) return;
        dispatchLive({ type: "stillFailed" });
        setError(pool.current ? t("camera.streamInterrupted") : t("camera.liveError"));
      }
      if (!active || abort.signal.aborted) return;
      pollTimer = setTimeout(() => void pollStills(), SNAPSHOT_POLL_MS);
    };

    const startPolling = (immediate: boolean) => {
      if (!active || abort.signal.aborted || polling) return;
      polling = true;
      clearWatchdog();
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      if (immediate) void pollStills();
      else pollTimer = setTimeout(() => void pollStills(), SNAPSHOT_POLL_MS);
    };

    const resetWatchdog = () => {
      clearWatchdog();
      if (!active || abort.signal.aborted || !liveStreamActive) return;
      watchdogTimer = setTimeout(() => {
        watchdogTimer = undefined;
        if (!active || abort.signal.aborted || !liveStreamActive) return;
        const reference = lastFrameAtMs ?? startedAt;
        if (Date.now() - reference < CAMERA_FRAME_STALE_MS) {
          resetWatchdog();
          return;
        }
        liveStreamActive = false;
        dispatchLive({ type: "watchdogExpired" });
        setError(t("camera.streamInterrupted"));
        streamAbort.abort();
        startPolling(true);
      }, CAMERA_FRAME_STALE_MS);
    };

    resetWatchdog();

    void (async () => {
      try {
        const res = await client.fetchRaw(streamPath, {
          accept: "multipart/x-mixed-replace",
          signal: streamAbort.signal,
        });
        if (res.status === 401 || res.status === 403) {
          if (active) {
            liveStreamActive = false;
            clearWatchdog();
            dispatchLive({ type: "failed" });
            setError(t("camera.liveError"));
          }
          return;
        }
        if (!res.ok) throw new Error("stream failed");
        const contentType = (res.headers.get("Content-Type") ?? "").toLowerCase();
        if (contentType.startsWith("image/")) {
          const blob = await readBoundedBlob(res);
          if (!active || abort.signal.aborted) return;
          applyFrame(blob);
          lastFrameAtMs = Date.now();
          liveStreamActive = false;
          clearWatchdog();
          dispatchLive({ type: "stillFrame", atMs: lastFrameAtMs });
          startPolling(false);
          return;
        }
        await pumpMjpegResponse(
          res,
          (bytes, mime) => {
            if (!active || abort.signal.aborted || !liveStreamActive) return;
            applyFrame(new Blob([bytes as BlobPart], { type: mime || "image/jpeg" }));
            lastFrameAtMs = Date.now();
            dispatchLive({ type: "streamFrame", atMs: lastFrameAtMs });
            setError("");
            resetWatchdog();
          },
          streamAbort.signal,
        );
        if (!active || abort.signal.aborted) return;
        if (liveStreamActive) {
          liveStreamActive = false;
          dispatchLive({ type: "streamDropped" });
          startPolling(true);
        }
      } catch {
        if (!active || abort.signal.aborted) return;
        if (liveStreamActive) {
          liveStreamActive = false;
          dispatchLive({ type: "streamDropped" });
        }
        startPolling(true);
      }
    })();

    return () => {
      active = false;
      abort.abort();
      streamAbort.abort();
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      if (watchdogTimer !== undefined) clearTimeout(watchdogTimer);
      pool.clear();
    };
  }, [state.mode, liveCamera, retryNonce, client, pool, t]);

  const loadThumbnail = useCallback<LoadThumbnail>(
    async (path, signal) => {
      const res = await client.fetchRaw(path, { accept: "image/*", signal });
      if (!res.ok) throw new Error("thumbnail failed");
      return readBoundedBlob(res);
    },
    [client],
  );

  const handleFrameError = () => {
    if (state.mode === "snapshot") {
      setFrameUrl(null);
      setSnapshotStatus("error");
      setError(
        parsedSnapshotPath?.kind === "event_snapshot" ? t("camera.eventSnapshotUnavailable") : t("camera.snapshotError"),
      );
    } else {
      dispatchLive({ type: "stillFailed" });
      setError(t("camera.streamInterrupted"));
    }
  };

  return (
    <IncidentCameraMediaView
      cameras={cameras}
      snapshots={eventSnapshots}
      mode={state.mode}
      selectedCamera={liveCamera}
      selectedSnapshotPath={state.selectedSnapshotPath}
      frameUrl={frameUrl}
      status={status}
      error={error}
      latestImage={latestImage}
      onViewLatestImage={() => {
        setLatestRequested(true);
        setRetryNonce((n) => n + 1);
      }}
      onModeChange={(mode) => {
        setLatestRequested(false);
        setError("");
        dispatch({ type: "setMode", mode });
      }}
      onSelectCamera={(camera) => dispatch({ type: "selectCamera", camera })}
      onSelectSnapshot={(path) => {
        setLatestRequested(false);
        dispatch({ type: "selectSnapshot", path });
      }}
      onRetry={() => setRetryNonce((n) => n + 1)}
      onFrameLoad={() => pool.markLoaded(frameUrl ?? undefined)}
      onFrameError={handleFrameError}
      loadThumbnail={loadThumbnail}
    />
  );
}
