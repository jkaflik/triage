import { cn } from "cn";
import { ImageOffIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { snapshotCameras, type EventSnapshotOption } from "@/lib/camera";
import { day, time } from "@/lib/format";
import { useI18n, type I18nContextValue } from "@/lib/i18n";

/** Fetches one snapshot for its thumbnail. Without it, the strip shows captions only. */
export type LoadThumbnail = (path: string, signal: AbortSignal) => Promise<Blob>;

/** Whether the snapshots span more than one local day, so a time alone would be ambiguous. */
export function spansDays(snapshots: readonly EventSnapshotOption[]): boolean {
  return new Set(snapshots.flatMap((s) => (s.at_ms === undefined ? [] : [new Date(s.at_ms).toDateString()]))).size > 1;
}

function moment(snapshot: EventSnapshotOption, withDay: boolean, locale: I18nContextValue["locale"]): string {
  if (snapshot.at_ms === undefined) return "";
  return withDay ? `${day(snapshot.at_ms, locale)}, ${time(snapshot.at_ms, locale)}` : time(snapshot.at_ms, locale);
}

/** `driveway · 02:18:15`, or the server's own label when it says nothing about the camera. */
export function snapshotTitle(snapshot: EventSnapshotOption, withDay: boolean, locale: I18nContextValue["locale"]): string {
  return [snapshot.camera ?? snapshot.label, moment(snapshot, withDay, locale)].filter(Boolean).join(" · ");
}

/** Loads once it comes near the visible part of the strip, and keeps the picture until it unmounts. */
function Thumbnail({ path, load }: { path: string; load?: LoadThumbnail }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || near) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), {
      rootMargin: "0px 160px",
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [near]);

  useEffect(() => {
    if (!near || !load) return;
    const abort = new AbortController();
    let objectUrl: string | null = null;
    setFailed(false);
    load(path, abort.signal)
      .then((blob) => {
        if (abort.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setUrl(null);
    };
  }, [near, load, path]);

  return (
    <span ref={ref} className="grid aspect-video w-full place-items-center overflow-hidden rounded-[5px] bg-black text-white/50">
      {failed ? (
        <ImageOffIcon className="size-4" aria-hidden="true" />
      ) : (
        url && <img src={url} alt="" decoding="async" onError={() => setFailed(true)} className="size-full object-cover" />
      )}
    </span>
  );
}

export function SnapshotStrip({
  snapshots,
  selectedPath,
  camera,
  onSelectCamera,
  onSelect,
  loadThumbnail,
}: {
  /** Every snapshot of the incident. `camera` narrows what is shown. */
  snapshots: readonly EventSnapshotOption[];
  selectedPath: string | null;
  /** Empty shows all cameras. */
  camera: string;
  onSelectCamera: (camera: string) => void;
  onSelect: (path: string) => void;
  loadThumbnail?: LoadThumbnail;
}) {
  const { locale, t } = useI18n();
  const scroller = useRef<HTMLDivElement>(null);
  const settled = useRef(false);
  const cameras = useMemo(() => snapshotCameras(snapshots), [snapshots]);
  const withDay = useMemo(() => spansDays(snapshots), [snapshots]);

  // Scrolls the strip alone. `scrollIntoView` would move the page too.
  useLayoutEffect(() => {
    const box = scroller.current;
    const item = box?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!box || !item) return;
    const left = item.offsetLeft - (box.clientWidth - item.offsetWidth) / 2;
    const calm = !settled.current || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    box.scrollTo?.({ left, behavior: calm ? "auto" : "smooth" });
    settled.current = true;
    // Arrow keys move the selection, and focus follows it while it is inside the strip.
    if (box.contains(document.activeElement)) item.focus({ preventScroll: true });
  }, [selectedPath, camera]);

  return (
    <div className="flex flex-col gap-2.5 border-t bg-card py-3">
      {cameras.length > 1 && (
        <div role="group" aria-label={t("camera.snapshotCamerasAria")} className="flex flex-wrap items-center gap-x-1 gap-y-1 px-3">
          {[{ name: "", count: snapshots.length }, ...cameras].map(({ name, count }) => (
            <button
              key={name}
              type="button"
              aria-pressed={camera === name}
              onClick={() => onSelectCamera(name)}
              className={cn(
                "inline-flex items-baseline gap-1.5 rounded-md px-2 py-1 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                camera === name ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {name || t("camera.allCameras")}
              <span className="text-muted-foreground tabular-nums">{count}</span>
            </button>
          ))}
        </div>
      )}
      <div
        ref={scroller}
        role="group"
        aria-label={t("camera.eventSnapshotsAria")}
        className="relative flex [scrollbar-width:thin] gap-2 overflow-x-auto overscroll-x-contain px-4 pt-0.5 pb-1"
      >
        {snapshots.map((snapshot) => {
          const active = snapshot.path === selectedPath;
          const at = moment(snapshot, withDay, locale);
          return (
            <button
              key={snapshot.path}
              type="button"
              // Hidden rather than removed, so switching cameras does not fetch the pictures again.
              hidden={Boolean(camera) && snapshot.camera !== camera}
              aria-label={t("camera.snapshotFrameButtonAria", { label: snapshotTitle(snapshot, withDay, locale) })}
              aria-pressed={active}
              onClick={() => onSelect(snapshot.path)}
              className={cn(
                "group w-28 shrink-0 flex-col gap-1.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring not-[[hidden]]:flex",
              )}
            >
              <span className={cn("w-full rounded-md ring-2 ring-transparent", active ? "ring-critical" : "opacity-70 transition-opacity group-hover:opacity-100")}>
                <Thumbnail path={snapshot.path} load={loadThumbnail} />
              </span>
              <span className="flex w-full min-w-0 flex-col text-xs leading-tight">
                <span className={cn("truncate", active ? "font-medium text-foreground" : "text-muted-foreground")}>
                  {snapshot.camera ?? snapshot.label}
                </span>
                {at && <span className="truncate text-muted-foreground">{at}</span>}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
