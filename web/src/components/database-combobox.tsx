import { cn } from "cn";
import { CheckIcon, ChevronsUpDownIcon, DatabaseIcon, Loader2Icon, XIcon } from "lucide-react";
import { useCallback, useId, useMemo, useState, type KeyboardEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { Input } from "@/components/ui/input";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

const INTERNAL_DATABASES = new Set(["system", "INFORMATION_SCHEMA", "information_schema"]);

export interface DatabaseComboboxProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  databases: string[];
  defaultDatabase?: string;
  loading?: boolean;
  placeholder?: string;
  emptyLabel?: string;
  searchPlaceholder?: string;
  defaultBadgeLabel?: string;
  useCustomLabel?: (value: string) => string;
  clearLabel?: string;
  chooseLabel?: string;
  systemGroupLabel?: string;
  allowClear?: boolean;
  disabled?: boolean;
  "aria-invalid"?: boolean;
  className?: string;
}

/**
 * Searchable ClickHouse database combobox.
 * Allows typing a custom database name directly in the input or opening the
 * popover to search and pick from discovered databases.
 */
export function DatabaseCombobox({
  id,
  value,
  onChange,
  databases,
  defaultDatabase,
  loading = false,
  placeholder,
  emptyLabel = "No databases found.",
  searchPlaceholder = "Search databases…",
  defaultBadgeLabel = "Default",
  useCustomLabel = (name) => `Use "${name}"`,
  clearLabel = "Clear database",
  chooseLabel = "Choose database",
  systemGroupLabel = "System",
  allowClear = false,
  disabled = false,
  "aria-invalid": ariaInvalid,
  className,
}: DatabaseComboboxProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const listId = useId();
  // cmdk overrides CommandList's id prop with its own generated id, so mirror the mounted id
  // to keep the combobox input's aria-controls pointing at the live listbox element.
  const [mountedListId, setMountedListId] = useState<string | null>(null);
  const handleListRef = useCallback((el: HTMLDivElement | null) => {
    setMountedListId(el?.id || null);
  }, []);
  const controlledListId = open && mountedListId ? mountedListId : listId;

  const { userDatabases, internalDatabases, allNames } = useMemo(() => {
    const seen = new Set<string>();
    const user: string[] = [];
    const internal: string[] = [];

    for (const raw of databases) {
      const name = raw.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      if (INTERNAL_DATABASES.has(name)) {
        internal.push(name);
      } else {
        user.push(name);
      }
    }

    const defaultName = defaultDatabase?.trim() || "";
    user.sort((a, b) => {
      if (defaultName) {
        if (a === defaultName) return -1;
        if (b === defaultName) return 1;
      }
      return a.localeCompare(b);
    });

    internal.sort((a, b) => {
      if (defaultName) {
        if (a === defaultName) return -1;
        if (b === defaultName) return 1;
      }
      return a.localeCompare(b);
    });

    return { userDatabases: user, internalDatabases: internal, allNames: seen };
  }, [databases, defaultDatabase]);

  const trimmedSearch = search.trim();
  const trimmedDefault = defaultDatabase?.trim() || "";
  const canUseCustom = trimmedSearch.length > 0 && !allNames.has(trimmedSearch);
  const showClear = allowClear && value.trim().length > 0;

  const selectDatabase = (next: string) => {
    onChange(next);
    setSearch("");
    setOpen(false);
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (event.key === "ArrowDown" && !open) {
      event.preventDefault();
      setOpen(true);
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setSearch("");
    }
  };

  const renderItem = (db: string) => {
    const isSelected = value.trim() === db;
    const isDefault = trimmedDefault.length > 0 && db === trimmedDefault;
    return (
      <CommandItem key={db} value={db} onSelect={() => selectDatabase(db)} className="gap-2">
        <DatabaseIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
        <span className="min-w-0 flex-1 truncate font-mono text-[0.8125rem]">{db}</span>
        {isDefault && (
          <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-medium">
            {defaultBadgeLabel}
          </Badge>
        )}
        <CheckIcon className={cn("size-3.5 shrink-0", isSelected ? "opacity-100 text-primary" : "opacity-0")} />
      </CommandItem>
    );
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverAnchor asChild>
        <div className={cn("relative flex w-full items-center", className)}>
          <Input
            id={id}
            role="combobox"
            aria-expanded={open}
            aria-controls={controlledListId}
            aria-autocomplete="list"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={placeholder}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            disabled={disabled}
            aria-invalid={ariaInvalid}
            className={cn(
              "bg-card font-mono text-[0.8125rem]",
              showClear ? "pr-16" : "pr-9",
            )}
          />
          <div className="absolute right-1 flex items-center gap-0.5">
            {showClear && !disabled && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={clearLabel}
                onClick={() => selectDatabase("")}
                className="text-muted-foreground hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </Button>
            )}
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={disabled}
                aria-label={chooseLabel}
                title={chooseLabel}
                aria-expanded={open}
                className="text-muted-foreground hover:text-foreground"
              >
                {loading ? (
                  <Loader2Icon className="size-3.5 animate-spin" />
                ) : (
                  <ChevronsUpDownIcon className="size-3.5 opacity-70" />
                )}
              </Button>
            </PopoverTrigger>
          </div>
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        sideOffset={4}
        className="w-(--radix-popover-trigger-width) min-w-[260px] p-0"
      >
        <Command>
          <CommandInput
            value={search}
            onValueChange={setSearch}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            className="font-mono text-[0.8125rem]"
          />
          <CommandList ref={handleListRef} id={listId}>
            <CommandEmpty className="py-5 text-center text-xs text-muted-foreground">
              {emptyLabel}
            </CommandEmpty>
            {userDatabases.length > 0 && (
              <CommandGroup heading={internalDatabases.length > 0 ? "Databases" : undefined}>
                {userDatabases.map(renderItem)}
              </CommandGroup>
            )}
            {userDatabases.length > 0 && internalDatabases.length > 0 && <CommandSeparator />}
            {internalDatabases.length > 0 && (
              <CommandGroup heading={systemGroupLabel}>
                {internalDatabases.map(renderItem)}
              </CommandGroup>
            )}
            {canUseCustom && (
              <>
                {(userDatabases.length > 0 || internalDatabases.length > 0) && <CommandSeparator />}
                <CommandGroup>
                  <CommandItem value={`__custom__:${trimmedSearch}`} onSelect={() => selectDatabase(trimmedSearch)}>
                    <DatabaseIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
                    <span className="truncate font-mono text-[0.8125rem]">{useCustomLabel(trimmedSearch)}</span>
                  </CommandItem>
                </CommandGroup>
              </>
            )}
            {showClear && (
              <>
                <CommandSeparator />
                <CommandGroup>
                  <CommandItem value="__clear__" onSelect={() => selectDatabase("")} className="text-muted-foreground">
                    <XIcon className="size-3.5 shrink-0" />
                    <span className="text-xs">{clearLabel}</span>
                  </CommandItem>
                </CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
