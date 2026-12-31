import { useQueryClient } from "@tanstack/react-query";
import { GlobeIcon, MoonIcon, SunIcon, SunMoonIcon, Trash2Icon } from "lucide-react";
import { useState, type ChangeEvent, type ReactNode } from "react";
import { TextField } from "@/components/forms";
import { Facts, Page, PageHeader, Panel, Section } from "@/components/kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { UserAvatar } from "@/components/user-avatar";
import { AvatarError, buildProfileUpdate, isSafeAvatarUrl, processAvatarFile, type ProfileUpdateInput } from "@/lib/avatar";
import { useTheme, type Theme } from "@/lib/hooks";
import { useI18n, type LocalePreference, type TranslationKey } from "@/lib/i18n";
import { useCommand, useProfile } from "@/lib/queries";
import { scopeName, useApi, useIsAdmin, useSession } from "@/lib/session";
import type { UserProfile } from "@/lib/types";

const AUTH_METHOD_KEYS: Record<string, TranslationKey> = {
  bearer: "settings.authBearer",
  oauth_bearer: "settings.authOauthBearer",
  oidc: "settings.authOidc",
  oidc_proxy: "settings.authOidcProxy",
  anonymous_dev: "settings.authAnonymousDev",
  demo: "settings.authDemo",
};

/** Presentational profile form, exported so component tests can render it without a live session. */
export function ProfileEditorForm({
  name,
  onNameChange,
  previewName,
  avatarUrl,
  processing,
  photoError,
  nameError,
  providerName,
  saving,
  onFile,
  onRemovePhoto,
  onSubmit,
}: {
  name: string;
  onNameChange: (value: string) => void;
  previewName: string;
  avatarUrl?: string;
  processing: boolean;
  photoError?: string | null;
  nameError?: string;
  providerName: string;
  saving: boolean;
  onFile: (event: ChangeEvent<HTMLInputElement>) => void;
  onRemovePhoto: () => void;
  onSubmit: () => void;
}) {
  const { t } = useI18n();
  return (
    <Panel className="p-5">
      <form
        noValidate
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <div className="flex flex-wrap items-start gap-4">
          <UserAvatar name={previewName} avatarUrl={avatarUrl} size="lg" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="profile-avatar-file"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                aria-label={t("settings.profileChoosePhoto")}
                disabled={processing}
                onChange={onFile}
                className="max-w-xs bg-card file:mr-3 file:rounded-md file:border-0 file:bg-secondary file:px-2.5 file:py-1 file:text-sm file:font-medium file:text-secondary-foreground"
              />
              {avatarUrl && (
                <Button type="button" variant="outline" size="sm" disabled={processing} onClick={onRemovePhoto}>
                  <Trash2Icon data-icon="inline-start" />
                  {t("settings.profileRemovePhoto")}
                </Button>
              )}
              {processing && <Spinner className="size-4 text-muted-foreground" />}
            </div>
            <p className="text-xs text-muted-foreground">{t("settings.profilePhotoDesc")}</p>
            {photoError && (
              <p role="alert" className="text-sm text-destructive">
                {photoError}
              </p>
            )}
          </div>
        </div>
        <TextField
          id="profile-display-name"
          label={t("settings.profileDisplayName")}
          autoComplete="name"
          placeholder={providerName}
          value={name}
          onChange={onNameChange}
          error={nameError}
          description={t("settings.profileDisplayNameDesc")}
        />
        <Button type="submit" className="w-fit" disabled={saving || processing}>
          {saving && <Spinner data-icon="inline-start" />}
          {t("common.save")}
        </Button>
      </form>
    </Panel>
  );
}

export const isDisplayNameWithinLimit = (value: string) => [...value.trim()].length <= 80;

function ProfileEditor({ profile }: { profile: UserProfile | null }) {
  const queryClient = useQueryClient();
  const { me } = useApi();
  const { refreshMe } = useSession();
  const { t } = useI18n();
  const savedAvatar = profile?.avatar_data_url && isSafeAvatarUrl(profile.avatar_data_url) ? profile.avatar_data_url : "";
  const [name, setName] = useState(profile?.display_name ?? "");
  const [pickedAvatar, setPickedAvatar] = useState<string | null>(null);
  const [avatarCleared, setAvatarCleared] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const nameError = isDisplayNameWithinLimit(name) ? undefined : t("settings.profileNameTooLong");
  const previewAvatar = pickedAvatar ?? (avatarCleared ? "" : savedAvatar);
  const previewName = name.trim() || profile?.display_name || me.actor;

  const save = useCommand(
    (c, payload: ProfileUpdateInput) => c.command<UserProfile>("PUT", "/api/profile", payload),
    {
      success: () => t("settings.profileSaved"),
      refresh: ["profiles", "profile"],
      onDone: (updated) => {
        setName(updated.display_name ?? "");
        setPickedAvatar(null);
        setAvatarCleared(false);
        setSubmitted(false);
        void queryClient.invalidateQueries({ queryKey: ["profiles"] });
        void refreshMe().catch(() => {});
      },
    },
  );

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setPhotoError(null);
    setProcessing(true);
    try {
      const dataUrl = await processAvatarFile(file);
      setPickedAvatar(dataUrl);
      setAvatarCleared(false);
    } catch (error) {
      const code = error instanceof AvatarError ? error.code : "decode_failed";
      setPhotoError(
        code === "unsupported_type"
          ? t("settings.profilePhotoType")
          : code === "too_large"
            ? t("settings.profilePhotoTooLarge")
            : t("settings.profilePhotoError"),
      );
    } finally {
      setProcessing(false);
    }
  };

  const submit = () => {
    setSubmitted(true);
    if (nameError) return;
    save.mutate(buildProfileUpdate({ displayName: name, pickedAvatar, clearAvatar: avatarCleared && !pickedAvatar }));
  };

  return (
    <ProfileEditorForm
      name={name}
      onNameChange={setName}
      previewName={previewName}
      avatarUrl={previewAvatar || undefined}
      processing={processing}
      photoError={photoError}
      nameError={submitted ? nameError : undefined}
      providerName={me.actor}
      saving={save.isPending}
      onFile={(event) => void onFile(event)}
      onRemovePhoto={() => {
        setPickedAvatar(null);
        setAvatarCleared(Boolean(savedAvatar));
        setPhotoError(null);
      }}
      onSubmit={submit}
    />
  );
}

function ProfileSection() {
  const query = useProfile();
  const { me } = useApi();
  const { t } = useI18n();
  const profile = query.data;
  return (
    <Section title={t("settings.profile")} description={t("settings.profileDesc")}>
      {profile ? (
        <ProfileEditor
          key={`${profile.updated_at_ms}-${profile.display_name}-${profile.avatar_data_url.length}`}
          profile={profile}
        />
      ) : query.error ? (
        <ProfileEditor key={me.profile?.updated_at_ms ?? "fallback"} profile={me.profile ?? null} />
      ) : (
        <Panel className="flex flex-col gap-4 p-5" aria-busy="true">
          <div className="flex items-center gap-4">
            <Skeleton className="size-20 rounded-full" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-4 w-48" />
              <Skeleton className="h-3 w-64" />
            </div>
          </div>
          <Skeleton className="h-9 w-full" />
        </Panel>
      )}
    </Section>
  );
}

export function ProfilePage() {
  const { me, demo } = useApi();
  const admin = useIsAdmin();
  const { baseUrl, setBaseUrl, signOut } = useSession();
  const { theme, setTheme } = useTheme();
  const { preference, setPreference, t } = useI18n();
  const [url, setUrl] = useState(baseUrl);
  const urlError = url.trim() && !/^https?:\/\/[^/\s]+/.test(url.trim()) ? t("settings.serverAddressError") : undefined;
  const authMethodKey = AUTH_METHOD_KEYS[me.auth_method];
  const displayName = me.profile?.display_name?.trim();

  return (
    <Page narrow>
      <PageHeader title={t("profile.title")} description={t("profile.description")} />
      <ProfileSection />
      <Section title={t("settings.session")}>
        <Panel className="flex flex-col gap-5 p-5">
          <Facts
            items={[
              [
                t("settings.signedInAs"),
                <span className="flex flex-col items-end gap-0.5">
                  <span className="font-medium">{displayName || me.actor}</span>
                  {displayName && <span className="text-xs text-muted-foreground">{me.actor}</span>}
                </span>,
              ],
              [
                t("settings.role"),
                <Badge variant={admin ? "default" : "secondary"}>{admin ? t("role.admin") : t("role.responder")}</Badge>,
              ],
              ...(me.email ? ([[t("settings.email"), me.email]] as [ReactNode, ReactNode][]) : []),
              [t("settings.method"), authMethodKey ? t(authMethodKey) : me.auth_method],
              ...(me.groups?.length ? ([[t("settings.groups"), me.groups.join(", ")]] as [ReactNode, ReactNode][]) : []),
              [
                t("settings.permissions"),
                <span className="flex flex-wrap justify-end gap-1">
                  {me.scopes.map((s) => (
                    <Badge key={s} variant="secondary" className="font-mono font-normal">
                      {scopeName(s)}
                    </Badge>
                  ))}
                </span>,
              ],
            ]}
          />
          <Button variant="outline" className="w-fit" onClick={signOut}>
            {demo ? t("settings.leaveDemo") : t("settings.signOut")}
          </Button>
        </Panel>
      </Section>
      <Section title={t("settings.appearance")}>
        <ToggleGroup type="single" variant="outline" value={theme} onValueChange={(v) => v && setTheme(v as Theme)} aria-label={t("settings.themeAria")} className="bg-card">
          <ToggleGroupItem value="light"><SunIcon />{t("settings.themeLight")}</ToggleGroupItem>
          <ToggleGroupItem value="dark"><MoonIcon />{t("settings.themeDark")}</ToggleGroupItem>
          <ToggleGroupItem value="system"><SunMoonIcon />{t("settings.themeSystem")}</ToggleGroupItem>
        </ToggleGroup>
      </Section>
      <Section title={t("settings.language")}>
        <ToggleGroup
          type="single"
          variant="outline"
          value={preference}
          onValueChange={(v) => v && setPreference(v as LocalePreference)}
          aria-label={t("settings.languageAria")}
          className="bg-card"
        >
          <ToggleGroupItem value="system"><GlobeIcon />{t("settings.languageSystem")}</ToggleGroupItem>
          <ToggleGroupItem value="en">{t("settings.languageEn")}</ToggleGroupItem>
          <ToggleGroupItem value="pl">{t("settings.languagePl")}</ToggleGroupItem>
        </ToggleGroup>
      </Section>
      <Section title={t("settings.server")}>
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!urlError) setBaseUrl(url);
          }}
        >
          <TextField
            id="settings-url"
            label={t("settings.serverAddress")}
            type="url"
            inputMode="url"
            placeholder={window.location.origin}
            value={url}
            onChange={setUrl}
            error={urlError}
            description={t("settings.serverAddressDesc")}
          />
          <Button type="submit" variant="outline" className="w-fit" disabled={url.trim().replace(/\/+$/, "") === baseUrl && !demo}>
            {t("settings.connect")}
          </Button>
        </form>
      </Section>
    </Page>
  );
}
