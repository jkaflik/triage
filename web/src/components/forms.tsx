import { cn } from "cn";
import { CheckIcon, PlusIcon, UsersIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { ApiClient } from "@/lib/http";
import { useI18n } from "@/lib/i18n";
import type { Contact, ContactGroup } from "@/lib/types";
import { Picker } from "./kit";

/** Creates or updates a record. On update the id travels in the path only, because the server adds it to the body. */
export function saveRecord<T extends { id: string }>(client: ApiClient, base: string, record: T, isNew: boolean) {
  if (isNew) return client.command<T>("POST", base, record);
  const { id, ...rest } = record;
  return client.command<T>("PUT", `${base}/${encodeURIComponent(id)}`, rest);
}

export function TextField({ id, label, value, onChange, description, error, multiline, mono, ...props }: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  description?: ReactNode;
  error?: string;
  multiline?: number;
  mono?: boolean;
  placeholder?: string;
  type?: string;
  required?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  autoComplete?: string;
  inputMode?: "tel" | "url" | "numeric";
}) {
  const shared = {
    id,
    value,
    "aria-invalid": Boolean(error),
    className: cn("bg-card", mono && "font-mono text-[0.8125rem]"),
    ...props,
  };
  return (
    <Field data-invalid={Boolean(error)} data-disabled={props.disabled}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {multiline ? (
        <Textarea {...shared} rows={multiline} spellCheck={!mono} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <Input {...shared} onChange={(e) => onChange(e.target.value)} />
      )}
      {error ? <FieldError>{error}</FieldError> : description && <FieldDescription>{description}</FieldDescription>}
    </Field>
  );
}

export function SwitchField({ id, label, description, checked, onChange, disabled }: {
  id: string;
  label: string;
  description?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <Field orientation="horizontal" data-disabled={disabled}>
      <FieldContent>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {description && <FieldDescription>{description}</FieldDescription>}
      </FieldContent>
      <Switch id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} />
    </Field>
  );
}

/** Editable list of tags shown as removable chips with an inline add input. */
export function TagListField({ id, label, description, values, onChange, error, placeholder }: {
  id: string;
  label: string;
  description?: ReactNode;
  values: string[];
  onChange: (next: string[]) => void;
  error?: string;
  placeholder?: string;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState("");
  const add = () => {
    const tag = draft.trim();
    if (!tag) return;
    if (!values.includes(tag)) onChange([...values, tag]);
    setDraft("");
  };
  return (
    <Field data-invalid={Boolean(error)}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {values.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {values.map((value) => (
            <span key={value} className="inline-flex h-7 items-center gap-1.5 rounded-md bg-secondary pr-1 pl-2.5 text-sm font-medium">
              {value}
              <button
                type="button"
                onClick={() => onChange(values.filter((item) => item !== value))}
                aria-label={t("forms.removeTag", { tag: value })}
                className="grid size-5 place-items-center rounded-sm text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <Input
          id={id}
          value={draft}
          placeholder={placeholder}
          aria-invalid={Boolean(error)}
          className="bg-card"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <Button type="button" variant="outline" size="sm" className="h-9 shrink-0" onClick={add} disabled={!draft.trim()}>
          <PlusIcon data-icon="inline-start" />
          {t("forms.addTag")}
        </Button>
      </div>
      {error ? <FieldError>{error}</FieldError> : description && <FieldDescription>{description}</FieldDescription>}
    </Field>
  );
}

const UNITS = [
  { value: "1", keys: { one: "forms.secondOne", few: "forms.secondFew", many: "forms.secondMany" } },
  { value: "60", keys: { one: "forms.minuteOne", few: "forms.minuteFew", many: "forms.minuteMany" } },
  { value: "3600", keys: { one: "forms.hourOne", few: "forms.hourFew", many: "forms.hourMany" } },
] as const;
type Unit = (typeof UNITS)[number]["value"];

const naturalUnit = (seconds: number): Unit => (seconds && seconds % 3600 === 0 ? "3600" : seconds && seconds % 60 === 0 ? "60" : "1");

export function DurationInput({ id, seconds, onChange, "aria-label": label }: { id: string; seconds: number; onChange: (seconds: number) => void; "aria-label"?: string }) {
  const { t, tp } = useI18n();
  const [unit, setUnit] = useState<Unit>(() => naturalUnit(seconds));
  const shown = seconds % Number(unit) === 0 ? unit : naturalUnit(seconds);
  const displayValue = seconds / Number(shown);
  return (
    <div className="flex gap-2">
      <Input
        id={id}
        aria-label={label}
        type="number"
        min={0}
        step={1}
        inputMode="numeric"
        className="w-24 bg-card tabular-nums"
        value={displayValue}
        onChange={(e) => onChange(Math.max(0, Math.round((Number(e.target.value) || 0) * Number(shown))))}
      />
      <Picker
        aria-label={t("forms.unit")}
        className="w-32"
        value={shown}
        options={UNITS.map((u) => ({ value: u.value, label: tp(displayValue, u.keys) }))}
        onChange={(next) => {
          onChange(displayValue * Number(next));
          setUnit(next);
        }}
      />
    </div>
  );
}

/** Multi-select of people and groups, shown as removable names. */
export function PeoplePicker({ id, contacts, groups = [], contactIds, groupIds = [], onChange, label }: {
  id?: string;
  contacts: Contact[];
  groups?: ContactGroup[];
  contactIds: string[];
  groupIds?: string[];
  onChange: (next: { contactIds: string[]; groupIds: string[] }) => void;
  label?: string;
}) {
  const { t } = useI18n();
  const buttonLabel = label ?? t("forms.addPeople");
  const toggle = (list: string[], item: string) => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);
  const toggleContact = (cid: string) => onChange({ contactIds: toggle(contactIds, cid), groupIds });
  const toggleGroup = (gid: string) => onChange({ contactIds, groupIds: toggle(groupIds, gid) });
  const chip = (key: string, name: string, remove: () => void, isGroup: boolean) => (
    <span key={key} className="inline-flex h-7 items-center gap-1.5 rounded-md bg-secondary pr-1 pl-2.5 text-sm font-medium">
      {isGroup && <UsersIcon className="size-3.5 text-muted-foreground" aria-label={t("forms.group")} />}
      {name}
      <button type="button" onClick={remove} aria-label={t("forms.removePerson", { name })} className="grid size-5 place-items-center rounded-sm text-muted-foreground hover:bg-foreground/10 hover:text-foreground">
        <XIcon className="size-3.5" />
      </button>
    </span>
  );
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {groupIds.map((gid) => chip(`g:${gid}`, groups.find((g) => g.id === gid)?.name ?? gid, () => toggleGroup(gid), true))}
      {contactIds.map((cid) => chip(`c:${cid}`, contacts.find((c) => c.id === cid)?.name ?? cid, () => toggleContact(cid), false))}
      <Popover>
        <PopoverTrigger asChild>
          <Button id={id} type="button" variant="outline" size="sm" className="h-7">
            <PlusIcon data-icon="inline-start" />
            {buttonLabel}
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-72 p-0" align="start">
          <Command>
            <CommandInput placeholder={t("common.search")} />
            <CommandList>
              <CommandEmpty>{t("forms.nobodyFound")}</CommandEmpty>
              {groups.length > 0 && (
                <CommandGroup heading={t("forms.groups")}>
                  {groups.map((g) => (
                    <CommandItem key={g.id} value={`${g.name} ${g.id}`} onSelect={() => toggleGroup(g.id)}>
                      <UsersIcon />
                      {g.name}
                      <span className="ml-auto text-xs text-muted-foreground">{g.member_contact_ids.length}</span>
                      <CheckIcon className={cn(!groupIds.includes(g.id) && "invisible")} />
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
              <CommandGroup heading={t("forms.contacts")}>
                {contacts.map((c) => (
                  <CommandItem key={c.id} value={`${c.name} ${c.id}`} onSelect={() => toggleContact(c.id)}>
                    {c.name}
                    {c.is_external && <span className="text-xs text-muted-foreground">{t("forms.external")}</span>}
                    <CheckIcon className={cn("ml-auto", !contactIds.includes(c.id) && "invisible")} />
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}

/** Side sheet holding a form. The children only mount while open, so each opening starts fresh. */
export function EditSheet({ open, onOpenChange, title, description, onSubmit, footer, children, wide }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  onSubmit: () => void;
  footer: ReactNode;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className={cn("gap-0", wide && "sm:max-w-2xl")}>
        <form
          noValidate
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit();
          }}
        >
          <SheetHeader className="border-b px-6 py-5 pr-12">
            <SheetTitle className="text-lg">{title}</SheetTitle>
            <SheetDescription className={cn(!description && "sr-only")}>{description ?? title}</SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">{children}</div>
          <SheetFooter className="flex-row items-center border-t px-6 py-4">{footer}</SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}
