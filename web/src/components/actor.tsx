import { cn } from "cn";
import { RadioTowerIcon, Settings2Icon } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { UserAvatar } from "@/components/user-avatar";
import { actorLabel, sourceLabel } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { resolveActorProfile, useProfiles } from "@/lib/queries";
import { useApi } from "@/lib/session";

export const ACTOR_TOKEN = "__ACTOR__";

export const isMachineActor = (actor: string) => actor.startsWith("source:") || actor.startsWith("system:");

/** Replaces the ACTOR_TOKEN placeholder with a rendered actor node inside a translated sentence. */
export function interpolateActor(template: string, actor: ReactNode): ReactNode {
  const parts = template.split(ACTOR_TOKEN);
  if (parts.length === 1) return template;
  return (
    <>
      {parts.map((part, idx) => (
        <Fragment key={idx}>
          {idx > 0 && actor}
          {part}
        </Fragment>
      ))}
    </>
  );
}

export function ActorMention({ actor, className }: { actor: string; className?: string }) {
  const profiles = useProfiles().data ?? [];
  const { me } = useApi();
  const { locale } = useI18n();

  if (actor.startsWith("system:")) {
    return (
      <span
        className={cn(
          "inline-flex items-center gap-1 rounded-md bg-secondary/80 px-1.5 py-0.5 align-middle text-xs font-medium text-muted-foreground",
          className,
        )}
        title={actor}
      >
        <Settings2Icon className="size-3 shrink-0" aria-hidden="true" />
        {actorLabel(actor, locale)}
      </span>
    );
  }
  if (actor.startsWith("source:")) {
    const source = actor.slice(7).split(":")[0] ?? "";
    return (
      <span
        className={cn(
          "inline-flex items-center gap-1 rounded-md bg-secondary/80 px-1.5 py-0.5 align-middle text-xs font-medium text-muted-foreground",
          className,
        )}
        title={actor}
      >
        <RadioTowerIcon className="size-3 shrink-0" aria-hidden="true" />
        {sourceLabel(source, locale)}
      </span>
    );
  }

  const profile = resolveActorProfile(actor, profiles, me);
  const displayName = profile?.display_name?.trim() || actorLabel(actor, locale);
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 align-middle font-semibold", className)}
      title={profile?.display_name ? `${displayName} (${actor})` : actor}
    >
      <UserAvatar name={displayName} avatarUrl={profile?.avatar_data_url} size="xs" />
      <span>{displayName}</span>
    </span>
  );
}
