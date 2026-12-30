import { cn } from "cn";
import { CheckIcon, ChevronDownIcon, Loader2Icon, XIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { useI18n } from "@/lib/i18n";
import type { OpenCodeAgentInfo, OpenCodeModelInfo } from "@/lib/types";

export interface OpenCodeAutocompleteOption {
  value: string;
  label: string;
  detail?: string;
  badge?: string;
  group?: string;
  variants?: string[];
  searchText: string;
}

/** Converts discovered OpenCode agents into autocomplete options. */
export function buildAgentOptions(agents: readonly OpenCodeAgentInfo[]): OpenCodeAutocompleteOption[] {
  const seen = new Set<string>();
  const out: OpenCodeAutocompleteOption[] = [];
  for (const agent of agents) {
    const id = agent.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = agent.name?.trim() ?? "";
    const description = agent.description?.trim() ?? "";
    const mode = agent.mode?.trim() ?? "";
    const detail = description || (name && name !== id ? name : undefined);
    out.push({
      value: id,
      label: id,
      detail,
      badge: mode && mode !== "primary" ? mode : undefined,
      searchText: [id, name, description, mode].filter(Boolean).join(" ").toLowerCase(),
    });
  }
  return out;
}

/**
 * Converts discovered OpenCode chat models into autocomplete options.
 * When the query includes `#`, also expands `provider/model#variant` entries so variants are keyboard-selectable.
 */
export function buildModelOptions(
  models: readonly OpenCodeModelInfo[],
  query = "",
): OpenCodeAutocompleteOption[] {
  const expandVariants = query.includes("#");
  const seen = new Set<string>();
  const out: OpenCodeAutocompleteOption[] = [];

  for (const model of models) {
    const ref =
      model.id?.trim() ||
      (model.provider_id && model.model_id ? `${model.provider_id}/${model.model_id}` : model.model_id?.trim() ?? "");
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);

    const provider = model.provider_id?.trim() || (ref.includes("/") ? ref.slice(0, ref.indexOf("/")) : "");
    const modelId = model.model_id?.trim() || (ref.includes("/") ? ref.slice(ref.indexOf("/") + 1) : ref);
    const name = model.name?.trim() ?? "";
    const family = model.family?.trim() ?? "";
    const status = model.status?.trim() ?? "";
    const variants = (model.variants ?? []).map((v) => v.trim()).filter(Boolean);
    const detail = name && name !== modelId && name !== ref ? name : undefined;
    const badge = status && status !== "active" ? status : undefined;

    out.push({
      value: ref,
      label: ref,
      detail,
      badge,
      group: provider || undefined,
      variants,
      searchText: [ref, provider, modelId, name, family, ...variants].filter(Boolean).join(" ").toLowerCase(),
    });

    if (expandVariants && variants.length > 0) {
      for (const variant of variants) {
        const variantRef = `${ref}#${variant}`;
        if (seen.has(variantRef)) continue;
        seen.add(variantRef);
        out.push({
          value: variantRef,
          label: variantRef,
          detail: detail ? `${detail} (${variant})` : variant,
          badge,
          group: provider || undefined,
          searchText: [variantRef, ref, provider, modelId, name, family, variant]
            .filter(Boolean)
            .join(" ")
            .toLowerCase(),
        });
      }
    }
  }
  return out;
}

/**
 * Case-insensitive multi-token filter with exact/prefix matches ranked first.
 * Supports shorthand `model#variant` queries (e.g. `claude#h` matches `anthropic/claude-sonnet-4#high`).
 */
export function filterOpenCodeOptions(
  options: readonly OpenCodeAutocompleteOption[],
  query: string,
): OpenCodeAutocompleteOption[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...options];
  const hashIdx = trimmed.indexOf("#");
  const mainQuery = hashIdx >= 0 ? trimmed.slice(0, hashIdx).trim() : trimmed;
  const variantQuery = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() : null;
  const mainTokens = mainQuery ? mainQuery.split(/\s+/).filter(Boolean) : [];

  const matched = options.filter((opt) => {
    if (variantQuery !== null) {
      const optHash = opt.value.toLowerCase().indexOf("#");
      if (optHash < 0) return false;
      const optVariant = opt.value.toLowerCase().slice(optHash + 1);
      if (variantQuery && !optVariant.includes(variantQuery)) return false;
    }
    return mainTokens.every((token) => opt.searchText.includes(token));
  });
  return matched.sort((a, b) => {
    const aVal = a.value.toLowerCase();
    const bVal = b.value.toLowerCase();
    const aExact = aVal === trimmed ? 0 : aVal.startsWith(trimmed) ? 1 : 2;
    const bExact = bVal === trimmed ? 0 : bVal.startsWith(trimmed) ? 1 : 2;
    if (aExact !== bExact) return aExact - bExact;
    return 0;
  });
}

interface OpenCodeAutocompleteFieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly OpenCodeAutocompleteOption[];
  placeholder?: string;
  description?: ReactNode;
  error?: string;
  disabled?: boolean;
  loading?: boolean;
  loadError?: boolean;
  hasProfile?: boolean;
  emptyLabel: string;
  noProfileLabel: string;
  loadingLabel: string;
  errorLabel: string;
  clearLabel: string;
  toggleLabel: string;
  afterInput?: ReactNode;
}

/**
 * Keyboard-accessible combobox autocomplete backed by live OpenCode discovery.
 * Free-text input always remains allowed so custom agent names or `provider/model#variant` strings work offline.
 */
export function OpenCodeAutocompleteField({
  id,
  label,
  value,
  onChange,
  options,
  placeholder,
  description,
  error,
  disabled,
  loading = false,
  loadError = false,
  hasProfile = true,
  emptyLabel,
  noProfileLabel,
  loadingLabel,
  errorLabel,
  clearLabel,
  toggleLabel,
  afterInput,
}: OpenCodeAutocompleteFieldProps) {
  const { tp } = useI18n();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const listboxId = useId();
  const feedbackId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const filtered = useMemo(() => filterOpenCodeOptions(options, value), [options, value]);

  // Group first, then assign sequential navigation indices in exact rendered display order.
  const { grouped, flatOptions } = useMemo(() => {
    const rawGroups: Array<{ name: string; items: OpenCodeAutocompleteOption[] }> = [];
    const byName = new Map<string, number>();
    for (const option of filtered) {
      const name = option.group ?? "";
      const existing = byName.get(name);
      if (existing !== undefined) {
        rawGroups[existing]!.items.push(option);
      } else {
        byName.set(name, rawGroups.length);
        rawGroups.push({ name, items: [option] });
      }
    }
    const flat: OpenCodeAutocompleteOption[] = [];
    const numbered = rawGroups.map((group) => ({
      name: group.name,
      items: group.items.map((option) => {
        const index = flat.length;
        flat.push(option);
        return { option, index };
      }),
    }));
    return { grouped: numbered, flatOptions: flat };
  }, [filtered]);

  const isOpen = open && !disabled;

  useEffect(() => {
    if (!isOpen) {
      setActiveIndex(-1);
    } else if (activeIndex >= flatOptions.length) {
      setActiveIndex(flatOptions.length > 0 ? 0 : -1);
    }
  }, [isOpen, flatOptions.length, activeIndex]);

  useEffect(() => {
    if (!isOpen || activeIndex < 0) return;
    optionRefs.current.get(activeIndex)?.scrollIntoView?.({ block: "nearest" });
  }, [isOpen, activeIndex]);

  const selectValue = (next: string) => {
    onChange(next);
    setOpen(false);
    setActiveIndex(-1);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(flatOptions.length > 0 ? 0 : -1);
      } else if (flatOptions.length > 0) {
        setActiveIndex((prev) => (prev < 0 ? 0 : (prev + 1) % flatOptions.length));
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(flatOptions.length > 0 ? flatOptions.length - 1 : -1);
      } else if (flatOptions.length > 0) {
        setActiveIndex((prev) => (prev <= 0 ? flatOptions.length - 1 : prev - 1));
      }
      return;
    }
    if (e.key === "Enter" && open && activeIndex >= 0 && activeIndex < flatOptions.length) {
      e.preventDefault();
      selectValue(flatOptions[activeIndex]!.value);
      return;
    }
    if (e.key === "Escape" && open) {
      e.preventDefault();
      setOpen(false);
      return;
    }
    if (e.key === "Tab" && open) {
      setOpen(false);
    }
  };

  const activeOptionId =
    isOpen && activeIndex >= 0 && activeIndex < flatOptions.length ? `${listboxId}-opt-${activeIndex}` : undefined;
  const hasAdornmentClear = Boolean(value) && !disabled;
  const hasFeedback = Boolean(error || description);

  const liveAnnouncement = !isOpen
    ? ""
    : loading && options.length === 0
      ? loadingLabel
      : loadError && options.length === 0
        ? errorLabel
        : !hasProfile && options.length === 0
          ? noProfileLabel
          : flatOptions.length === 0
            ? emptyLabel
            : tp(flatOptions.length, { one: "opencodeField.optionsOne", few: "opencodeField.optionsFew", many: "opencodeField.optionsMany" });

  return (
    <Field data-invalid={Boolean(error)} data-disabled={disabled}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {error && <FieldError id={feedbackId}>{error}</FieldError>}
      <Popover open={isOpen} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div className="relative">
            <Input
              ref={inputRef}
              id={id}
              role="combobox"
              aria-expanded={isOpen}
              aria-controls={isOpen ? listboxId : undefined}
              aria-autocomplete="list"
              aria-activedescendant={activeOptionId}
              aria-describedby={hasFeedback ? feedbackId : undefined}
              aria-invalid={Boolean(error)}
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
              placeholder={placeholder}
              value={value}
              onFocus={() => {
                if (!disabled) setOpen(true);
              }}
              onChange={(e) => {
                onChange(e.target.value);
                if (!open) setOpen(true);
                setActiveIndex(0);
              }}
              onKeyDown={handleKeyDown}
              className={cn(
                // Below 16px iOS zooms the page when the field gets focus.
                "bg-card font-mono text-[0.8125rem] max-sm:h-11 max-sm:text-base",
                hasAdornmentClear
                  ? loading ? "pr-20 max-sm:pr-28" : "pr-14 max-sm:pr-24"
                  : loading ? "pr-14 max-sm:pr-18" : "pr-8 max-sm:pr-12",
              )}
            />
            <div className="absolute inset-y-0 right-1 flex items-center gap-0.5">
              {loading && (
                <Loader2Icon
                  className="mr-1 size-3.5 animate-spin text-muted-foreground"
                  aria-hidden="true"
                />
              )}
              {hasAdornmentClear && (
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={clearLabel}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    onChange("");
                    inputRef.current?.focus();
                  }}
                  className="grid size-6 place-items-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground max-sm:size-10"
                >
                  <XIcon className="size-3.5" aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                tabIndex={-1}
                disabled={disabled}
                aria-label={toggleLabel}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setOpen((prev) => !prev);
                  inputRef.current?.focus();
                }}
                className="grid size-6 place-items-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40 max-sm:size-10"
              >
                <ChevronDownIcon
                  className={cn("size-3.5 transition-transform", isOpen && "rotate-180")}
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>
        </PopoverAnchor>
        <PopoverContent
          align="start"
          sideOffset={4}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => {
            if (inputRef.current?.contains(e.target as Node)) {
              e.preventDefault();
            }
          }}
          className="w-(--radix-popover-trigger-width) min-w-[16rem] p-1"
        >
          <div
            id={listboxId}
            role="listbox"
            aria-label={label}
            className="max-h-72 overflow-y-auto"
          >
            {loading && options.length === 0 ? (
              <p className="flex items-center gap-2 px-2.5 py-2 text-xs text-muted-foreground">
                <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
                {loadingLabel}
              </p>
            ) : loadError && options.length === 0 ? (
              <p className="px-2.5 py-2 text-xs text-muted-foreground">{errorLabel}</p>
            ) : !hasProfile && options.length === 0 ? (
              <p className="px-2.5 py-2 text-xs text-muted-foreground">{noProfileLabel}</p>
            ) : flatOptions.length === 0 ? (
              <p className="px-2.5 py-2 text-xs text-muted-foreground">{emptyLabel}</p>
            ) : (
              <div className="flex flex-col gap-1">
                {grouped.map((group) => (
                  <div key={group.name || "__ungrouped"} className="flex flex-col">
                    {group.name && (
                      <div
                        role="presentation"
                        className="px-2 pt-1.5 pb-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase"
                      >
                        {group.name}
                      </div>
                    )}
                    {group.items.map(({ option, index }) => {
                      const selected = option.value === value.trim();
                      const highlighted = index === activeIndex;
                      return (
                        <div
                          key={option.value}
                          ref={(node) => {
                            if (node) optionRefs.current.set(index, node);
                            else optionRefs.current.delete(index);
                          }}
                          id={`${listboxId}-opt-${index}`}
                          role="option"
                          aria-selected={selected}
                          onMouseEnter={() => setActiveIndex(index)}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => selectValue(option.value)}
                          className={cn(
                            "flex cursor-pointer flex-col gap-0.5 rounded-sm px-2 py-1.5 text-left transition-colors",
                            highlighted ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 truncate font-mono text-xs text-foreground">
                              {option.label}
                            </span>
                            <span className="flex shrink-0 items-center gap-1.5">
                              {option.badge && (
                                <span className="rounded-sm bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground">
                                  {option.badge}
                                </span>
                              )}
                              {selected && (
                                <CheckIcon className="size-3.5 text-foreground" aria-hidden="true" />
                              )}
                            </span>
                          </div>
                          {(option.detail || (option.variants && option.variants.length > 0)) && (
                            <span className="line-clamp-2 text-[11px]/4 text-muted-foreground">
                              {option.detail}
                              {option.detail && option.variants && option.variants.length > 0 ? " · " : ""}
                              {option.variants && option.variants.length > 0
                                ? option.variants.map((v) => `#${v}`).join(" ")
                                : null}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>
        </PopoverContent>
      </Popover>
      <span role="status" aria-live="polite" className="sr-only">
        {liveAnnouncement}
      </span>
      {afterInput}
      {!error && description && <FieldDescription id={feedbackId}>{description}</FieldDescription>}
    </Field>
  );
}

/** Autocomplete field for choosing an OpenCode agent (with free-text fallback). */
export function OpenCodeAgentField({
  agents,
  ...props
}: Omit<
  OpenCodeAutocompleteFieldProps,
  "options" | "emptyLabel" | "noProfileLabel" | "loadingLabel" | "errorLabel" | "clearLabel" | "toggleLabel" | "afterInput"
> & {
  agents: readonly OpenCodeAgentInfo[];
}) {
  const { t } = useI18n();
  const options = useMemo(() => buildAgentOptions(agents), [agents]);
  return (
    <OpenCodeAutocompleteField
      {...props}
      options={options}
      loadingLabel={t("opencodeField.agentsLoading")}
      noProfileLabel={t("opencodeField.agentsNoProfile")}
      errorLabel={t("opencodeField.agentsFailed")}
      emptyLabel={t(options.length === 0 ? "opencodeField.agentsEmpty" : "opencodeField.agentsNoMatch")}
      clearLabel={t("opencodeField.clear", { field: props.label.toLowerCase() })}
      toggleLabel={t("opencodeField.showAgents", { field: props.label.toLowerCase() })}
    />
  );
}

/**
 * Autocomplete field for choosing an OpenCode `provider/model` (and `#variant`) with free-text fallback.
 * When the selected model exposes variants, renders a standalone accessible variant selector below the input.
 */
export function OpenCodeModelField({
  models,
  ...props
}: Omit<
  OpenCodeAutocompleteFieldProps,
  "options" | "emptyLabel" | "noProfileLabel" | "loadingLabel" | "errorLabel" | "clearLabel" | "toggleLabel" | "afterInput"
> & {
  models: readonly OpenCodeModelInfo[];
  /** Says why there is no list, when a missing profile is not the whole story. */
  noProfileLabel?: string;
}) {
  const { t } = useI18n();
  const options = useMemo(() => buildModelOptions(models, props.value), [models, props.value]);

  const { selectedModel, activeVariant } = useMemo(() => {
    const trimmed = props.value.trim();
    if (!trimmed) return { selectedModel: undefined, activeVariant: "" };
    const hashIdx = trimmed.indexOf("#");
    const baseRef = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const variant = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : "";
    const match = models.find((m) => m.id === baseRef && (m.variants?.length ?? 0) > 0);
    return { selectedModel: match, activeVariant: variant };
  }, [models, props.value]);

  const variantPicker =
    selectedModel && selectedModel.variants.length > 0 && !props.disabled ? (
      <div
        role="group"
        aria-label={t("opencodeField.variantAria", { field: props.label })}
        className="flex flex-wrap items-center gap-1 pt-0.5"
      >
        <span className="mr-0.5 text-[11px] text-muted-foreground">{t("opencodeField.variant")}</span>
        <button
          type="button"
          aria-pressed={activeVariant === ""}
          onClick={() => props.onChange(selectedModel.id)}
          className={cn(
            "rounded-sm border px-1.5 py-0.5 text-[11px] transition-colors max-sm:min-h-9 max-sm:px-3 max-sm:text-sm",
            activeVariant === ""
              ? "border-foreground/40 bg-foreground text-background"
              : "border-border bg-card text-muted-foreground hover:border-foreground/30 hover:text-foreground",
          )}
        >
          {t("opencodeField.variantDefault")}
        </button>
        {selectedModel.variants.map((variant) => {
          const pressed = activeVariant === variant;
          return (
            <button
              key={variant}
              type="button"
              aria-pressed={pressed}
              onClick={() => props.onChange(`${selectedModel.id}#${variant}`)}
              className={cn(
                "rounded-sm border px-1.5 py-0.5 font-mono text-[11px] transition-colors max-sm:min-h-9 max-sm:px-3 max-sm:text-sm",
                pressed
                  ? "border-foreground/40 bg-foreground text-background"
                  : "border-border bg-card text-muted-foreground hover:border-foreground/30 hover:text-foreground",
              )}
            >
              #{variant}
            </button>
          );
        })}
      </div>
    ) : null;

  return (
    <OpenCodeAutocompleteField
      {...props}
      options={options}
      afterInput={variantPicker}
      loadingLabel={t("opencodeField.modelsLoading")}
      noProfileLabel={props.noProfileLabel ?? t("opencodeField.modelsNoProfile")}
      errorLabel={t("opencodeField.modelsFailed")}
      emptyLabel={t(options.length === 0 ? "opencodeField.modelsEmpty" : "opencodeField.modelsNoMatch")}
      clearLabel={t("opencodeField.clear", { field: props.label.toLowerCase() })}
      toggleLabel={t("opencodeField.showModels", { field: props.label.toLowerCase() })}
    />
  );
}
