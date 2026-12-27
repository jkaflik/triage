import { cn } from "cn";
import { useEffect, useState } from "react";
import { isSafeAvatarUrl } from "@/lib/avatar";

export type UserAvatarSize = "xs" | "sm" | "md" | "lg";

const SIZE_CLASS: Record<UserAvatarSize, string> = {
  xs: "size-5 text-[0.625rem]",
  sm: "size-7 text-[0.6875rem]",
  md: "size-10 text-sm",
  lg: "size-20 text-2xl",
};

/** Restrained neutral/slate/warm tones derived from the theme variables. */
const TONES = [
  { background: "color-mix(in oklch, var(--primary) 13%, var(--card))", color: "var(--primary)" },
  { background: "color-mix(in oklch, var(--acked) 15%, var(--card))", color: "var(--acked)" },
  { background: "color-mix(in oklch, var(--ok) 14%, var(--card))", color: "var(--ok)" },
  { background: "color-mix(in oklch, var(--warning) 16%, var(--card))", color: "var(--warning)" },
  { background: "color-mix(in oklch, var(--drill) 14%, var(--card))", color: "var(--drill)" },
] as const;

export function avatarToneFor(name: string) {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return TONES[(hash >>> 0) % TONES.length]!;
}

export function initialsOf(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return "?";
  const at = cleaned.indexOf("@");
  const base = at > 0 ? cleaned.slice(0, at) : cleaned;
  const parts = base.split(/[\s._-]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return Array.from(parts[0]!).slice(0, 2).join("").toUpperCase();
  const first = Array.from(parts[0]!)[0] ?? "";
  const last = Array.from(parts[parts.length - 1]!)[0] ?? "";
  return `${first}${last}`.toUpperCase();
}

export function UserAvatar({
  name,
  avatarUrl,
  size = "md",
  className,
}: {
  name: string;
  avatarUrl?: string | null;
  size?: UserAvatarSize;
  className?: string;
}) {
  const safeUrl = isSafeAvatarUrl(avatarUrl) ? avatarUrl : undefined;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  useEffect(() => {
    setFailedUrl(null);
  }, [safeUrl]);
  const showImage = Boolean(safeUrl && failedUrl !== safeUrl);
  const tone = avatarToneFor(name || "?");
  return (
    <span
      className={cn(
        "relative inline-grid shrink-0 place-items-center overflow-hidden rounded-full font-semibold leading-none tracking-[0.01em] select-none ring-1 ring-border/70 ring-inset",
        SIZE_CLASS[size],
        className,
      )}
      style={showImage ? undefined : { backgroundColor: tone.background, color: tone.color }}
      title={name || undefined}
      data-avatar={showImage ? "image" : "initials"}
      aria-hidden="true"
    >
      {showImage ? (
        <img
          src={safeUrl}
          alt=""
          className="size-full object-cover"
          draggable={false}
          onError={() => setFailedUrl(safeUrl ?? null)}
        />
      ) : (
        initialsOf(name)
      )}
    </span>
  );
}
