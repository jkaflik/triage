import { BellIcon, BellOffIcon, Link2Icon, MessageSquareOffIcon, MessageSquareTextIcon, PlusIcon, Trash2Icon, UsersIcon } from "lucide-react";
import { useState } from "react";
import { EditSheet, PeoplePicker, saveRecord, SwitchField, TextField } from "@/components/forms";
import { CommandButton, ConfirmButton, EmptyState, Loaded, Page, PageHeader, Panel, Picker, Section } from "@/components/kit";
import { UserAvatar } from "@/components/user-avatar";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { listOf, sentence, slugify } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { resolveContactProfile, useCommand, useContacts, useDevices, useDirectory, useGroups, useProfile, useProfiles } from "@/lib/queries";
import { useApi } from "@/lib/session";
import type { Contact, ContactGroup, UserProfile } from "@/lib/types";

const newContact = (external: boolean): Contact => ({
  id: "",
  name: "",
  role: external ? "external" : "responder",
  phone: "",
  push_enabled: !external,
  sms_enabled: true,
  is_external: external,
  owner_key: "",
});

export function buildAccountOptions(
  profiles: readonly UserProfile[],
  currentMe: { profile?: UserProfile | null } | null | undefined,
  currentOwnerKey?: string,
): { value: string; label: string }[] {
  const byKey = new Map<string, UserProfile>();
  for (const p of profiles) {
    if (p.owner_key.trim()) byKey.set(p.owner_key, p);
  }
  if (currentMe?.profile?.owner_key?.trim()) {
    byKey.set(currentMe.profile.owner_key, currentMe.profile);
  }
  const items = [...byKey.values()]
    .map((p) => {
      const display = p.display_name.trim();
      const actor = p.actor.trim();
      const label = display && actor && display.toLowerCase() !== actor.toLowerCase()
        ? `${display} (${actor})`
        : display || actor || p.owner_key;
      return { value: p.owner_key, label };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
  const current = currentOwnerKey?.trim();
  if (current && !byKey.has(current)) {
    items.push({ value: current, label: current });
  }
  return items;
}

function ContactSheet({ initial, onClose }: { initial: Contact; onClose: () => void }) {
  const isNew = !initial.id;
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const { contacts, groups, paths } = useDirectory();
  const profiles = useProfiles().data ?? [];
  const myProfile = useProfile().data;
  const { me } = useApi();
  const { locale, t } = useI18n();
  const patch = (p: Partial<Contact>) => setDraft({ ...draft, ...p });
  const id = isNew ? slugify(draft.name) : draft.id;
  const phone = draft.phone.replace(/[\s().-]/g, "");
  const accountOptions = buildAccountOptions(profiles, { profile: myProfile ?? me.profile }, draft.owner_key);

  const errors = {
    name: !draft.name.trim()
      ? t("common.enterName")
      : isNew && contacts.some((c) => c.id === id)
        ? t("contacts.nameTaken")
        : !id
          ? t("contacts.needLetterOrNumber")
          : undefined,
    phone:
      phone && !/^\+[1-9]\d{5,14}$/.test(phone)
        ? t("contacts.phoneFormatError")
        : draft.sms_enabled && !phone
          ? t("contacts.phoneRequiredForSms")
          : undefined,
  };
  const save = useCommand((c, contact: Contact) => saveRecord(c, "/api/contacts", contact, isNew), {
    success: () => t("contacts.savedToast"),
    refresh: ["contacts", "devices"],
    onDone: onClose,
  });
  const remove = useCommand((c) => c.command("DELETE", `/api/contacts/${encodeURIComponent(draft.id)}`), {
    success: () => t("contacts.deletedToast"),
    refresh: ["contacts"],
    onDone: onClose,
  });

  const usedBy = [
    ...groups.filter((g) => g.member_contact_ids.includes(draft.id)).map((g) => g.name),
    ...paths.filter((p) => p.steps.some((s) => s.target_contact_ids.includes(draft.id))).map((p) => p.name),
  ];

  return (
    <EditSheet
      open
      onOpenChange={(o) => !o && onClose()}
      title={isNew ? (draft.is_external ? t("contacts.addExternalTitle") : t("contacts.addResponderTitle")) : draft.name}
      onSubmit={() => {
        setSubmitted(true);
        if (!errors.name && !errors.phone) {
          save.mutate({ ...draft, id, name: draft.name.trim(), phone, owner_key: (draft.owner_key ?? "").trim() });
        }
      }}
      footer={
        <>
          <CommandButton scope="config:write" type="submit" pending={save.isPending}>
            {t("contacts.saveContact")}
          </CommandButton>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          {!isNew && (
            <ConfirmButton
              scope="config:write"
              type="button"
              variant="ghost"
              className="ml-auto text-destructive"
              icon={Trash2Icon}
              label={t("common.delete")}
              title={t("contacts.deleteTitle", { name: initial.name })}
              description={
                usedBy.length ? (
                  <p>{t("contacts.deleteUsedDesc", { targets: listOf(usedBy, locale) })}</p>
                ) : (
                  <p>{t("contacts.deleteUnusedDesc")}</p>
                )
              }
              confirm={t("contacts.deleteConfirm")}
              pending={remove.isPending}
              onConfirm={() => remove.mutate()}
            />
          )}
        </>
      }
    >
      <FieldGroup>
        <TextField
          id="contact-name"
          label={t("common.name")}
          autoFocus={isNew}
          value={draft.name}
          onChange={(name) => patch({ name })}
          error={submitted ? errors.name : undefined}
          description={id ? <>{t("contacts.idPrefix")} <code className="font-mono text-xs">{id}</code></> : undefined}
        />
        <TextField id="contact-role" label={t("contacts.roleLabel")} value={draft.role} onChange={(role) => patch({ role })} />
        <Field>
          <FieldLabel htmlFor="contact-account">{t("contacts.accountLabel")}</FieldLabel>
          <Picker
            id="contact-account"
            value={draft.owner_key ?? ""}
            onChange={(owner_key) => patch({ owner_key })}
            none={t("contacts.accountAuto")}
            options={accountOptions}
          />
          <FieldDescription>{t("contacts.accountDesc")}</FieldDescription>
        </Field>
        <TextField id="contact-phone" label={t("contacts.phoneLabel")} type="tel" inputMode="tel" placeholder="+15550100" value={draft.phone} onChange={(p) => patch({ phone: p })} error={submitted ? errors.phone : undefined} />
        <SwitchField id="contact-external" label={t("contacts.externalLabel")} description={t("contacts.externalDesc")} checked={draft.is_external} onChange={(is_external) => patch({ is_external })} />
        <SwitchField id="contact-push" label={t("contacts.pushLabel")} description={t("contacts.pushDesc")} checked={draft.push_enabled} onChange={(push_enabled) => patch({ push_enabled })} />
        <SwitchField id="contact-sms" label={t("contacts.smsLabel")} description={t("contacts.smsDesc")} checked={draft.sms_enabled} onChange={(sms_enabled) => patch({ sms_enabled })} />
      </FieldGroup>
    </EditSheet>
  );
}

function GroupSheet({ initial, onClose }: { initial: ContactGroup; onClose: () => void }) {
  const isNew = !initial.id;
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const { contacts, groups } = useDirectory();
  const { t } = useI18n();
  const id = isNew ? slugify(draft.name) : draft.id;
  const error = !id ? t("common.enterName") : isNew && groups.some((g) => g.id === id) ? t("contacts.groupNameTaken") : undefined;
  // The API saves new and existing groups through the same POST.
  const save = useCommand((c, group: ContactGroup) => c.command("POST", "/api/contact-groups", group), {
    success: () => t("contacts.groupSavedToast"),
    refresh: ["contact-groups"],
    onDone: onClose,
  });
  return (
    <EditSheet
      open
      onOpenChange={(o) => !o && onClose()}
      title={isNew ? t("contacts.addGroupTitle") : draft.name}
      description={t("contacts.groupDesc")}
      onSubmit={() => {
        setSubmitted(true);
        if (!error) save.mutate({ ...draft, id, name: draft.name.trim() });
      }}
      footer={
        <>
          <CommandButton scope="config:write" type="submit" pending={save.isPending}>
            {t("contacts.saveGroup")}
          </CommandButton>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
        </>
      }
    >
      <FieldGroup>
        <TextField id="group-name" label={t("common.name")} autoFocus={isNew} value={draft.name} onChange={(name) => setDraft({ ...draft, name })} error={submitted ? error : undefined} />
        <Field>
          <FieldLabel htmlFor="group-members">{t("contacts.membersLabel")}</FieldLabel>
          <PeoplePicker id="group-members" contacts={contacts} contactIds={draft.member_contact_ids} onChange={({ contactIds }) => setDraft({ ...draft, member_contact_ids: contactIds })} />
          <FieldDescription>{t("contacts.membersDesc")}</FieldDescription>
        </Field>
      </FieldGroup>
    </EditSheet>
  );
}

function Reach({ on, icon: On, off: Off, label, warning }: { on: boolean; icon: typeof BellIcon; off: typeof BellIcon; label: string; warning?: string }) {
  const { t } = useI18n();
  const Icon = on ? On : Off;
  return (
    <span className={`inline-flex items-center gap-1.5 text-sm ${!on ? "text-muted-foreground/70" : warning ? "text-warning" : ""}`} title={on ? warning : t("contacts.reachOff", { label })}>
      <Icon className="size-3.5" aria-hidden="true" />
      <span className={on ? "" : "line-through"}>{on ? (warning ?? label) : label}</span>
    </span>
  );
}

function ContactList({ contacts, onEdit }: { contacts: Contact[]; onEdit: (c: Contact) => void }) {
  const devices = useDevices().data;
  const { groups } = useDirectory();
  const profiles = useProfiles().data ?? [];
  const { me } = useApi();
  const { locale, t, tp } = useI18n();
  return (
    <Panel className="overflow-hidden">
      <ul className="divide-y">
        {contacts.map((c) => {
          const phones = devices?.filter((d) => d.contact_id === c.id).length;
          const memberOf = groups.filter((g) => g.member_contact_ids.includes(c.id)).map((g) => g.name);
          const profile = resolveContactProfile(c, profiles, me);
          const profileName = profile?.display_name?.trim();
          const displayName = profileName || c.name;
          const contactNamePrefix = profileName && profileName.toLowerCase() !== c.name.trim().toLowerCase() ? `${c.name} · ` : "";
          const linkedKey = c.owner_key?.trim();
          const linkedAccount = linkedKey ? (profile?.actor?.trim() || linkedKey) : undefined;
          return (
            <li key={c.id}>
              <button type="button" onClick={() => onEdit(c)} className="grid w-full grid-cols-1 items-center gap-x-6 gap-y-1.5 px-5 py-3.5 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]">
                <span className="flex min-w-0 items-center gap-3">
                  <UserAvatar name={displayName} avatarUrl={profile?.avatar_data_url} size="sm" />
                  <span className="flex min-w-0 flex-col">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-medium">{displayName}</span>
                      {linkedAccount && (
                        <span
                          className="inline-flex max-w-[160px] shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground"
                          title={t("contacts.linkedAccountTitle", { account: linkedAccount })}
                        >
                          <Link2Icon className="size-3 shrink-0" aria-hidden="true" />
                          <span className="truncate">{linkedAccount}</span>
                        </span>
                      )}
                    </span>
                    <span className="truncate text-sm text-muted-foreground">
                      {contactNamePrefix}
                      {sentence(c.role)}
                      {memberOf.length > 0 && t("contacts.inGroups", { groups: listOf(memberOf, locale) })}
                    </span>
                  </span>
                </span>
                <span className="text-sm">{c.phone || <span className="text-muted-foreground">{t("contacts.noPhone")}</span>}</span>
                <Reach
                  on={c.push_enabled}
                  icon={BellIcon}
                  off={BellOffIcon}
                  label={
                    phones
                      ? tp(phones, {
                          one: "contacts.pushToIphoneOne",
                          few: "contacts.pushToIphoneFew",
                          many: "contacts.pushToIphoneMany",
                        })
                      : t("channel.IosPush")
                  }
                  warning={phones === 0 ? t("contacts.noIphoneRegistered") : undefined}
                />
                <Reach
                  on={c.sms_enabled}
                  icon={MessageSquareTextIcon}
                  off={MessageSquareOffIcon}
                  label={t("contacts.texts")}
                  warning={c.phone ? undefined : t("contacts.textsNeedNumber")}
                />
              </button>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

export function ContactsPage() {
  const contacts = useContacts();
  const groups = useGroups();
  const { contactName } = useDirectory();
  const { locale, t } = useI18n();
  const [contact, setContact] = useState<Contact | null>(null);
  const [group, setGroup] = useState<ContactGroup | null>(null);
  const addButton = (external: boolean) => (
    <CommandButton scope="config:write" variant="outline" size="sm" onClick={() => setContact(newContact(external))}>
      <PlusIcon data-icon="inline-start" />
      {external ? t("contacts.addExternal") : t("contacts.addResponder")}
    </CommandButton>
  );
  return (
    <Page>
      <PageHeader title={t("contacts.title")} description={t("contacts.description")} />
      <Loaded query={contacts}>
        {(all) => (
          <>
            <Section title={t("contacts.respondersTitle")} description={t("contacts.respondersDesc")} actions={addButton(false)}>
              {all.some((c) => !c.is_external) ? (
                <ContactList contacts={all.filter((c) => !c.is_external)} onEdit={setContact} />
              ) : (
                <Panel><EmptyState title={t("contacts.noRespondersTitle")}>{t("contacts.noRespondersDesc")}</EmptyState></Panel>
              )}
            </Section>
            <Section title={t("contacts.externalTitle")} description={t("contacts.externalSectionDesc")} actions={addButton(true)}>
              {all.some((c) => c.is_external) ? (
                <ContactList contacts={all.filter((c) => c.is_external)} onEdit={setContact} />
              ) : (
                <Panel><EmptyState title={t("contacts.noExternalTitle")}>{t("contacts.noExternalDesc")}</EmptyState></Panel>
              )}
            </Section>
          </>
        )}
      </Loaded>
      <Section
        title={t("contacts.groupsTitle")}
        description={t("contacts.groupsDesc")}
        actions={
          <CommandButton scope="config:write" variant="outline" size="sm" onClick={() => setGroup({ id: "", name: "", member_contact_ids: [] })}>
            <PlusIcon data-icon="inline-start" />
            {t("contacts.addGroup")}
          </CommandButton>
        }
      >
        <Loaded query={groups} rows={2}>
          {(all) => (
            <Panel className="overflow-hidden">
              {all.length === 0 && <EmptyState title={t("contacts.noGroupsTitle")}>{t("contacts.noGroupsDesc")}</EmptyState>}
              <ul className="divide-y">
                {all.map((g) => (
                  <li key={g.id}>
                    <button type="button" onClick={() => setGroup(g)} className="flex w-full items-center gap-3 px-5 py-3.5 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
                      <UsersIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="font-medium">{g.name}</span>
                      <span className="truncate text-sm text-muted-foreground">{listOf(g.member_contact_ids.map(contactName), locale) || t("contacts.noMembers")}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </Loaded>
      </Section>
      {contact && <ContactSheet initial={contact} onClose={() => setContact(null)} />}
      {group && <GroupSheet initial={group} onClose={() => setGroup(null)} />}
    </Page>
  );
}
