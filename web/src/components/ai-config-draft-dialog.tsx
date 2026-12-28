import { AlertCircleIcon, CheckCircle2Icon, SparklesIcon } from "lucide-react";
import { useState, type ComponentProps } from "react";
import { AiMarkdown } from "@/components/incident-ai-brief";
import { CopyButton, Picker } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { useAiConfigDraft, useAiProfiles } from "@/lib/queries";
import type { AiConfigDraftResult } from "@/lib/types";

export type AiConfigDraftKind = "routing_rule" | "escalation_path" | "message_template";

const KIND_META: Record<
  AiConfigDraftKind,
  { title: string; description: string; placeholder: string }
> = {
  routing_rule: {
    title: "Draft routing rule",
    description: "Describe when alerts should match and which escalation path to trigger.",
    placeholder:
      "Example: Route high or critical Prometheus alerts for database hosts to the primary on-call path with a 2-minute grace window.",
  },
  escalation_path: {
    title: "Draft escalation path",
    description: "Describe the notification steps, timing, channels, and optional AI triage behavior.",
    placeholder:
      "Example: Push immediately to primary on-call, critical alert after 5 minutes, hardware SMS after 10 minutes repeating every 15 minutes.",
  },
  message_template: {
    title: "Draft message template",
    description: "Describe the alert notification tone, length, and incident details to include.",
    placeholder:
      "Example: Concise SMS alert under 160 characters containing severity, title, host attribute, and incident ID.",
  },
};

function formatDraftJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function AiConfigDraftDialog({
  kind,
  aiProfileId,
  onApplyJson,
  label = "Draft with AI",
  variant = "outline",
  size = "sm",
  disabled,
}: {
  kind: AiConfigDraftKind;
  aiProfileId?: string;
  onApplyJson?: (json: string) => void;
  label?: string;
  variant?: ComponentProps<typeof Button>["variant"];
  size?: ComponentProps<typeof Button>["size"];
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [selectedProfileId, setSelectedProfileId] = useState(aiProfileId ?? "");
  const [result, setResult] = useState<AiConfigDraftResult | null>(null);

  const profilesQuery = useAiProfiles();
  const enabledProfiles = (profilesQuery.data ?? []).filter((p) => p.enabled);
  const draftMutation = useAiConfigDraft();
  const meta = KIND_META[kind];

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      setSelectedProfileId(aiProfileId ?? "");
      draftMutation.reset();
    }
  };

  const generate = () => {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    setResult(null);
    draftMutation.mutate(
      {
        kind,
        prompt: trimmed,
        ...(selectedProfileId ? { ai_profile_id: selectedProfileId } : {}),
      },
      {
        onSuccess: (data) => setResult(data),
      },
    );
  };

  const canApply = Boolean(result?.valid && onApplyJson);
  const formattedJson = result ? formatDraftJson(result.draft_json) : "";

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button type="button" variant={variant} size={size} disabled={disabled}>
          <SparklesIcon data-icon="inline-start" />
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent className="flex max-h-[85vh] flex-col gap-0 p-0 sm:max-w-2xl">
        <DialogHeader className="border-b px-6 py-4">
          <DialogTitle className="flex items-center gap-2 text-base">
            <SparklesIcon className="size-4 text-ring" aria-hidden="true" />
            {meta.title}
          </DialogTitle>
          <DialogDescription>{meta.description}</DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-5">
          {enabledProfiles.length > 1 && (
            <Field>
              <FieldLabel htmlFor={`ai-draft-profile-${kind}`}>OpenCode profile</FieldLabel>
              <Picker
                id={`ai-draft-profile-${kind}`}
                value={selectedProfileId}
                none="Default profile"
                options={enabledProfiles.map((p) => ({
                  value: p.id,
                  label: p.is_default ? `${p.name} (Default)` : p.name,
                }))}
                onChange={setSelectedProfileId}
              />
            </Field>
          )}

          <Field>
            <FieldLabel htmlFor={`ai-draft-prompt-${kind}`}>What should be drafted?</FieldLabel>
            <Textarea
              id={`ai-draft-prompt-${kind}`}
              rows={4}
              value={prompt}
              placeholder={meta.placeholder}
              onChange={(e) => setPrompt(e.target.value)}
              className="bg-card"
            />
            <FieldDescription>
              Drafts are validated against the server schema before you apply or copy them.
            </FieldDescription>
          </Field>

          {draftMutation.error && (
            <Alert variant="destructive">
              <AlertCircleIcon aria-hidden="true" />
              <AlertTitle>Could not generate draft</AlertTitle>
              <AlertDescription>{draftMutation.error.message}</AlertDescription>
            </Alert>
          )}

          {result && (
            <div className="flex flex-col gap-3 rounded-lg border bg-muted/30 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Badge variant={result.valid ? "ok" : "critical"}>
                  {result.valid ? (
                    <CheckCircle2Icon aria-hidden="true" />
                  ) : (
                    <AlertCircleIcon aria-hidden="true" />
                  )}
                  {result.valid ? "Valid draft" : "Validation errors"}
                </Badge>
                <CopyButton text={formattedJson} label="Copy JSON draft" />
              </div>

              {result.explanation && (
                <AiMarkdown content={result.explanation} />
              )}

              {result.validation_errors.length > 0 && (
                <Alert variant="destructive" className="bg-background">
                  <AlertCircleIcon aria-hidden="true" />
                  <AlertTitle>Schema validation issues</AlertTitle>
                  <AlertDescription>
                    <ul className="list-disc space-y-1 pl-4">
                      {result.validation_errors.map((err, i) => (
                        <li key={i}>{err}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}

              <pre className="max-h-72 overflow-auto rounded-md border bg-card p-3 font-mono text-xs leading-relaxed text-foreground">
                <code>{formattedJson}</code>
              </pre>
            </div>
          )}
        </div>

        <DialogFooter className="border-t px-6 py-4">
          <Button type="button" variant="outline" onClick={() => setOpen(false)}>
            Close
          </Button>
          <Button
            type="button"
            variant={canApply ? "outline" : "default"}
            disabled={!prompt.trim() || draftMutation.isPending}
            onClick={generate}
          >
            {draftMutation.isPending && <Spinner data-icon="inline-start" />}
            {result ? "Regenerate" : "Generate draft"}
          </Button>
          {result && onApplyJson && (
            <Button
              type="button"
              disabled={!result.valid}
              onClick={() => {
                onApplyJson(formattedJson);
                setOpen(false);
              }}
            >
              Apply draft
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
