import { BellIcon, BellOffIcon, MessageSquareOffIcon, MessageSquareTextIcon, PlusIcon, Trash2Icon, UsersIcon } from "lucide-react";
import { useState } from "react";
import { EditSheet, PeoplePicker, saveRecord, SwitchField, TextField } from "@/components/forms";
import { CommandButton, ConfirmButton, EmptyState, Loaded, Page, PageHeader, Panel, Section } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { listOf, plural, sentence, slugify } from "@/lib/format";
import { useCommand, useContacts, useDevices, useDirectory, useGroups } from "@/lib/queries";
import type { Contact, ContactGroup } from "@/lib/types";

const newContact = (external: boolean): Contact => ({
  id: "",
  name: "",
  role: external ? "external" : "responder",
  phone: "",
  push_enabled: !external,
  sms_enabled: true,
  is_external: external,
});

function ContactSheet({ initial, onClose }: { initial: Contact; onClose: () => void }) {
  const isNew = !initial.id;
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const { contacts, groups, paths } = useDirectory();
  const patch = (p: Partial<Contact>) => setDraft({ ...draft, ...p });
  const id = isNew ? slugify(draft.name) : draft.id;
  const phone = draft.phone.replace(/[\s().-]/g, "");

  const errors = {
    name: !draft.name.trim() ? "Enter a name." : isNew && contacts.some((c) => c.id === id) ? "Another contact already uses this name." : !id ? "Use at least one letter or number." : undefined,
    phone: phone && !/^\+[1-9]\d{5,14}$/.test(phone) ? "Start with + and the country code, like +15550100." : draft.sms_enabled && !phone ? "Texts need a phone number." : undefined,
  };
  const save = useCommand((c, contact: Contact) => saveRecord(c, "/api/contacts", contact, isNew), { success: "Contact saved.", refresh: ["contacts"], onDone: onClose });
  const remove = useCommand((c) => c.command("DELETE", `/api/contacts/${encodeURIComponent(draft.id)}`), { success: "Contact deleted.", refresh: ["contacts"], onDone: onClose });

  const usedBy = [
    ...groups.filter((g) => g.member_contact_ids.includes(draft.id)).map((g) => g.name),
    ...paths.filter((p) => p.steps.some((s) => s.target_contact_ids.includes(draft.id))).map((p) => p.name),
  ];

  return (
    <EditSheet
      open
      onOpenChange={(o) => !o && onClose()}
      title={isNew ? (draft.is_external ? "Add an external contact" : "Add a responder") : draft.name}
      onSubmit={() => {
        setSubmitted(true);
        if (!errors.name && !errors.phone) save.mutate({ ...draft, id, name: draft.name.trim(), phone });
      }}
      footer={
        <>
          <CommandButton scope="config:write" type="submit" pending={save.isPending}>
            Save contact
          </CommandButton>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {!isNew && (
            <ConfirmButton
              scope="config:write"
              type="button"
              variant="ghost"
              className="ml-auto text-destructive"
              icon={Trash2Icon}
              label="Delete"
              title={`Delete ${initial.name}?`}
              description={usedBy.length ? <p>{listOf(usedBy)} will stop notifying this contact.</p> : <p>No group or path uses this contact.</p>}
              confirm="Delete contact"
              pending={remove.isPending}
              onConfirm={() => remove.mutate()}
            />
          )}
        </>
      }
    >
      <FieldGroup>
        <TextField id="contact-name" label="Name" autoFocus={isNew} value={draft.name} onChange={(name) => patch({ name })} error={submitted ? errors.name : undefined} description={id ? <>Id: <code className="font-mono text-xs">{id}</code></> : undefined} />
        <TextField id="contact-role" label="Role" value={draft.role} onChange={(role) => patch({ role })} />
        <TextField id="contact-phone" label="Phone" type="tel" inputMode="tel" placeholder="+15550100" value={draft.phone} onChange={(p) => patch({ phone: p })} error={submitted ? errors.phone : undefined} />
        <SwitchField id="contact-external" label="External contact" description="Someone outside your team, such as a neighbour or a guard company. They are texted, not asked to use the app." checked={draft.is_external} onChange={(is_external) => patch({ is_external })} />
        <SwitchField id="contact-push" label="Push notifications" description="Sent to every iPhone this contact has registered." checked={draft.push_enabled} onChange={(push_enabled) => patch({ push_enabled })} />
        <SwitchField id="contact-sms" label="Text messages" description="Sent through your SMS gateway, even without internet." checked={draft.sms_enabled} onChange={(sms_enabled) => patch({ sms_enabled })} />
      </FieldGroup>
    </EditSheet>
  );
}

function GroupSheet({ initial, onClose }: { initial: ContactGroup; onClose: () => void }) {
  const isNew = !initial.id;
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const { contacts, groups } = useDirectory();
  const id = isNew ? slugify(draft.name) : draft.id;
  const error = !id ? "Enter a name." : isNew && groups.some((g) => g.id === id) ? "Another group already uses this name." : undefined;
  // The API saves new and existing groups through the same POST.
  const save = useCommand((c, group: ContactGroup) => c.command("POST", "/api/contact-groups", group), { success: "Group saved.", refresh: ["contact-groups"], onDone: onClose });
  return (
    <EditSheet
      open
      onOpenChange={(o) => !o && onClose()}
      title={isNew ? "Add a group" : draft.name}
      description="Escalation steps can page a whole group at once."
      onSubmit={() => {
        setSubmitted(true);
        if (!error) save.mutate({ ...draft, id, name: draft.name.trim() });
      }}
      footer={
        <>
          <CommandButton scope="config:write" type="submit" pending={save.isPending}>
            Save group
          </CommandButton>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </>
      }
    >
      <FieldGroup>
        <TextField id="group-name" label="Name" autoFocus={isNew} value={draft.name} onChange={(name) => setDraft({ ...draft, name })} error={submitted ? error : undefined} />
        <Field>
          <FieldLabel htmlFor="group-members">Members</FieldLabel>
          <PeoplePicker id="group-members" contacts={contacts} contactIds={draft.member_contact_ids} onChange={({ contactIds }) => setDraft({ ...draft, member_contact_ids: contactIds })} />
          <FieldDescription>Everyone here is notified at the same moment.</FieldDescription>
        </Field>
      </FieldGroup>
    </EditSheet>
  );
}

function Reach({ on, icon: On, off: Off, label, warning }: { on: boolean; icon: typeof BellIcon; off: typeof BellIcon; label: string; warning?: string }) {
  const Icon = on ? On : Off;
  return (
    <span className={`inline-flex items-center gap-1.5 text-sm ${!on ? "text-muted-foreground/70" : warning ? "text-warning" : ""}`} title={on ? warning : `${label} is off`}>
      <Icon className="size-3.5" aria-hidden="true" />
      <span className={on ? "" : "line-through"}>{on ? (warning ?? label) : label}</span>
    </span>
  );
}

function ContactList({ contacts, onEdit }: { contacts: Contact[]; onEdit: (c: Contact) => void }) {
  const devices = useDevices().data;
  const { groups } = useDirectory();
  return (
    <Panel className="overflow-hidden">
      <ul className="divide-y">
        {contacts.map((c) => {
          const phones = devices?.filter((d) => d.contact_id === c.id).length;
          const memberOf = groups.filter((g) => g.member_contact_ids.includes(c.id)).map((g) => g.name);
          return (
            <li key={c.id}>
              <button type="button" onClick={() => onEdit(c)} className="grid w-full grid-cols-1 items-center gap-x-6 gap-y-1.5 px-5 py-3.5 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]">
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-medium">{c.name}</span>
                  <span className="truncate text-sm text-muted-foreground">{sentence(c.role)}{memberOf.length > 0 && `, in ${listOf(memberOf)}`}</span>
                </span>
                <span className="text-sm">{c.phone || <span className="text-muted-foreground">No phone number</span>}</span>
                <Reach on={c.push_enabled} icon={BellIcon} off={BellOffIcon} label={phones ? `Push to ${plural(phones, "iPhone")}` : "Push"} warning={phones === 0 ? "No iPhone registered" : undefined} />
                <Reach on={c.sms_enabled} icon={MessageSquareTextIcon} off={MessageSquareOffIcon} label="Texts" warning={c.phone ? undefined : "Texts need a number"} />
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
  const [contact, setContact] = useState<Contact | null>(null);
  const [group, setGroup] = useState<ContactGroup | null>(null);
  const addButton = (external: boolean) => (
    <CommandButton scope="config:write" variant="outline" size="sm" onClick={() => setContact(newContact(external))}>
      <PlusIcon data-icon="inline-start" />
      {external ? "Add external contact" : "Add responder"}
    </CommandButton>
  );
  return (
    <Page>
      <PageHeader title="Contacts" description="Everyone Triage can reach, and how." />
      <Loaded query={contacts}>
        {(all) => (
          <>
            <Section title="Responders" description="Your team. They get push and critical alerts, and can acknowledge." actions={addButton(false)}>
              {all.some((c) => !c.is_external) ? (
                <ContactList contacts={all.filter((c) => !c.is_external)} onEdit={setContact} />
              ) : (
                <Panel><EmptyState title="No responders yet">Add the person who should be paged first.</EmptyState></Panel>
              )}
            </Section>
            <Section title="External contacts" description="People outside your team, usually the last step of an escalation. Drills never text them." actions={addButton(true)}>
              {all.some((c) => c.is_external) ? (
                <ContactList contacts={all.filter((c) => c.is_external)} onEdit={setContact} />
              ) : (
                <Panel><EmptyState title="No external contacts">Add a neighbour, guard or building manager who could check in person.</EmptyState></Panel>
              )}
            </Section>
          </>
        )}
      </Loaded>
      <Section
        title="Groups"
        description="Page several people in one step."
        actions={
          <CommandButton scope="config:write" variant="outline" size="sm" onClick={() => setGroup({ id: "", name: "", member_contact_ids: [] })}>
            <PlusIcon data-icon="inline-start" />
            Add group
          </CommandButton>
        }
      >
        <Loaded query={groups} rows={2}>
          {(all) => (
            <Panel className="overflow-hidden">
              {all.length === 0 && <EmptyState title="No groups yet">Escalation steps can also target contacts one by one.</EmptyState>}
              <ul className="divide-y">
                {all.map((g) => (
                  <li key={g.id}>
                    <button type="button" onClick={() => setGroup(g)} className="flex w-full items-center gap-3 px-5 py-3.5 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
                      <UsersIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="font-medium">{g.name}</span>
                      <span className="truncate text-sm text-muted-foreground">{listOf(g.member_contact_ids.map(contactName)) || "No members"}</span>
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
