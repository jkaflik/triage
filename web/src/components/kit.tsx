/** Small compositions shared by every screen. */
import { cn } from "cn";
import { CheckIcon, CopyIcon, RefreshCwIcon, type LucideIcon } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useI18n } from "@/lib/i18n";
import { useCan, type Scope } from "@/lib/session";

/** `narrow` limits the content, not the page, so the left edge stays put between screens. */
export function Page({ children, className, narrow }: { children: ReactNode; className?: string; narrow?: boolean }) {
  return <div className={cn("mx-auto flex w-full max-w-6xl flex-col gap-8 px-4 py-8 sm:px-8", narrow && "*:w-full *:max-w-3xl", className)}>{children}</div>;
}

export function PageHeader({ title, description, children }: { title: ReactNode; description?: ReactNode; children?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
      <div className="flex min-w-0 flex-col gap-1.5">
        <h1 className="text-[1.75rem]/8 font-semibold tracking-[-0.022em]">{title}</h1>
        {description && <p className="max-w-[65ch] text-muted-foreground">{description}</p>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </header>
  );
}

export function Section({ title, description, actions, children }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-lg font-semibold tracking-[-0.012em]">{title}</h2>
          {description && <p className="max-w-[65ch] text-sm text-muted-foreground">{description}</p>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

export const Panel = ({ className, ...props }: ComponentProps<"div">) => (
  <div className={cn("rounded-lg border bg-card", className)} {...props} />
);

/** Button for a command. Without the scope it stays visible, off, and says why. */
export function CommandButton({ scope, pending, disabled, title, children, ...props }: ComponentProps<typeof Button> & { scope: Scope; pending?: boolean }) {
  const allowed = useCan(scope);
  const { t } = useI18n();
  return (
    <Button
      {...props}
      disabled={disabled || pending || !allowed}
      title={allowed ? title : t("kit.noPermission", { scope })}
      className={cn(!allowed && "pointer-events-auto cursor-not-allowed", props.className)}
    >
      {pending && <Spinner data-icon="inline-start" />}
      {children}
    </Button>
  );
}

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <Empty className="py-12">
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        {children && <EmptyDescription>{children}</EmptyDescription>}
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </Empty>
  );
}

interface QueryLike<T> {
  data: T | undefined;
  error: Error | null;
  isPending: boolean;
  refetch: () => unknown;
}

/** Loading, error and loaded states for one query. Stale data stays visible when a refresh fails. */
export function Loaded<T>({ query, rows = 4, children }: { query: QueryLike<T>; rows?: number; children: (data: T) => ReactNode }) {
  const { t } = useI18n();
  if (query.data !== undefined) return <>{children(query.data)}</>;
  if (query.error) {
    return (
      <Panel>
        <EmptyState
          title={t("kit.loadFailed")}
          action={
            <Button variant="outline" onClick={() => void query.refetch()}>
              <RefreshCwIcon data-icon="inline-start" />
              {t("common.tryAgain")}
            </Button>
          }
        >
          {query.error.message}
        </EmptyState>
      </Panel>
    );
  }
  return (
    <Panel className="divide-y" aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-4 p-4">
          <Skeleton className="h-4" style={{ width: `${46 - ((i * 13) % 24)}%` }} />
          <Skeleton className="ml-auto h-4 w-20" />
        </div>
      ))}
    </Panel>
  );
}

export function ConfirmButton({ scope, title, description, confirm, onConfirm, icon: Icon, label, ...props }: Omit<ComponentProps<typeof CommandButton>, "title" | "children"> & {
  title: string;
  description: ReactNode;
  confirm: string;
  onConfirm: () => void;
  icon?: LucideIcon;
  label: string;
}) {
  const { t } = useI18n();
  const iconOnly = String(props.size ?? "").startsWith("icon");
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <CommandButton scope={scope} {...props} aria-label={iconOnly ? label : undefined} title={label}>
          {Icon && <Icon data-icon="inline-start" />}
          {!iconOnly && label}
        </CommandButton>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-2">{description}</div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{confirm}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function CopyButton({ text, label, className }: { text: string; label: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  // The clipboard API needs HTTPS or localhost, and server rendering has no navigator.
  if (typeof navigator === "undefined" || !navigator.clipboard) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className={className}
      aria-label={label}
      title={label}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }).catch(() => setCopied(false));
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
}

/** Radix Select cannot hold an empty value, so an optional choice travels as this marker. */
const NONE = "__none__";

export function Picker<T extends string>({ value, onChange, options, none, placeholder, id, size, className, disabled, "aria-label": ariaLabel }: {
  value: T | "";
  onChange: (value: T) => void;
  options: readonly { value: T; label: ReactNode }[];
  /** Label for the empty choice. Without it a value is required. */
  none?: string;
  placeholder?: string;
  id?: string;
  size?: "sm" | "default";
  className?: string;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  return (
    <Select
      value={value === "" ? (none ? NONE : "") : value}
      onValueChange={(v) => onChange((v === NONE ? "" : v) as T)}
      disabled={disabled}
    >
      <SelectTrigger id={id} size={size} aria-label={ariaLabel} className={cn("w-full bg-card", className)}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent position="popper">
        <SelectGroup>
          {none && <SelectItem value={NONE}>{none}</SelectItem>}
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

export function Facts({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2.5 text-sm">
      {items.map(([term, value], i) => (
        <div key={i} className="contents">
          <dt className="text-muted-foreground">{term}</dt>
          <dd className="min-w-0 text-right break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
