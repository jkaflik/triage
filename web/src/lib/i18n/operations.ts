import type { Locale } from "./index";

export interface OperationCopy {
  label: string;
  description: string;
}

const OPERATIONS_EN = {
  incidents_list: {
    label: "List incidents",
    description: "List incidents filtered by optional status and test flag.",
  },
  incidents_get: {
    label: "Get incident",
    description: "Get full incident details including escalation run and delivery attempts.",
  },
  incidents_timeline: {
    label: "Get incident timeline",
    description: "Get ordered timeline events for an incident.",
  },
  incidents_ack: {
    label: "Acknowledge incident",
    description: "Acknowledge an active incident and stop further escalation steps.",
  },
  incidents_mark_false_alarm: {
    label: "Mark false alarm",
    description: "Mark an incident as a false alarm, trigger source callback, and dispatch exact-once cancellation notices.",
  },
  incidents_escalate_now: {
    label: "Escalate incident now",
    description: "Force immediate execution of the next pending escalation step for an incident.",
  },
  incidents_resolve: {
    label: "Resolve incident",
    description: "Resolve an incident and stop any remaining escalation.",
  },
  incidents_add_note: {
    label: "Add incident note",
    description: "Append an operator note to an incident timeline.",
  },
  devices_register: {
    label: "Register iPhone",
    description: "Register or update an iOS device APNs token and capabilities.",
  },
  devices_unregister: {
    label: "Remove iPhone",
    description: "Remove a registered iOS device.",
  },
  devices_list: {
    label: "List iPhones",
    description: "List registered iOS devices.",
  },
  devices_test_push: {
    label: "Send test push",
    description: "Send a test push or critical alert notification to a registered iOS device.",
  },
  contacts_list: {
    label: "List contacts",
    description: "List configured responder contacts.",
  },
  contacts_create: {
    label: "Create contact",
    description: "Create a responder contact.",
  },
  contacts_update: {
    label: "Update contact",
    description: "Update an existing responder contact.",
  },
  contacts_delete: {
    label: "Delete contact",
    description: "Delete a responder contact.",
  },
  contact_groups_list: {
    label: "List contact groups",
    description: "List contact groups.",
  },
  contact_groups_create: {
    label: "Save contact group",
    description: "Create or update a contact group.",
  },
  message_templates_list: {
    label: "List templates",
    description: "List text-only notification message templates.",
  },
  message_templates_create: {
    label: "Create template",
    description: "Create a text-only notification template.",
  },
  message_templates_update: {
    label: "Update template",
    description: "Update a text-only notification template.",
  },
  message_templates_delete: {
    label: "Delete template",
    description: "Delete a message template.",
  },
  escalation_paths_list: {
    label: "List escalation paths",
    description: "List configured multi-step escalation paths.",
  },
  escalation_paths_create: {
    label: "Create escalation path",
    description: "Create an escalation path with ordered steps.",
  },
  escalation_paths_update: {
    label: "Update escalation path",
    description: "Update an escalation path and its steps.",
  },
  escalation_paths_delete: {
    label: "Delete escalation path",
    description: "Delete an escalation path.",
  },
  routing_rules_list: {
    label: "List routing rules",
    description: "List signal routing rules ordered by priority.",
  },
  routing_rules_create: {
    label: "Create routing rule",
    description: "Create a signal routing rule.",
  },
  routing_rules_update: {
    label: "Update routing rule",
    description: "Update a signal routing rule.",
  },
  routing_rules_delete: {
    label: "Delete routing rule",
    description: "Delete a signal routing rule.",
  },
  sources_list: {
    label: "List sources",
    description: "List configured alert sources.",
  },
  sources_status: {
    label: "Get source health",
    description: "Get health status of configured alert sources.",
  },
  sources_config_get: {
    label: "Get source configuration",
    description: "Get configuration for a specific alert source.",
  },
  sources_config_update: {
    label: "Update source configuration",
    description: "Update configuration for an alert source.",
  },
  sources_config_delete: {
    label: "Delete source configuration",
    description: "Delete configuration for an alert source.",
  },
  sources_clickhouse_test: {
    label: "Test ClickHouse connection",
    description: "Probe a ClickHouse endpoint with the supplied connection settings without saving them.",
  },
  sources_clickhouse_schema: {
    label: "Inspect ClickHouse schema",
    description: "List databases, tables, columns, and SQL functions for a configured ClickHouse source.",
  },
  source_monitors_list: {
    label: "List source monitors",
    description: "List scheduled monitors configured for a specific alert source.",
  },
  source_monitors_get: {
    label: "Get source monitor",
    description: "Get a scheduled source monitor by id.",
  },
  source_monitors_create: {
    label: "Create source monitor",
    description: "Create a scheduled monitor for an alert source.",
  },
  source_monitors_update: {
    label: "Update source monitor",
    description: "Update a scheduled source monitor.",
  },
  source_monitors_delete: {
    label: "Delete source monitor",
    description: "Delete a scheduled source monitor.",
  },
  source_monitors_preview: {
    label: "Preview source monitor",
    description: "Run a source monitor once and evaluate which signals it would produce.",
  },
  incidents_clickhouse_context: {
    label: "Get incident ClickHouse context",
    description: "Fetch the ClickHouse query result linked to an incident, optionally rerunning it live.",
  },
  profile_get: {
    label: "Get profile",
    description: "Get the signed-in user's display name and avatar.",
  },
  profiles_list: {
    label: "List profiles",
    description: "List user profiles for showing display names and avatars.",
  },
  profile_update: {
    label: "Update profile",
    description: "Update the signed-in user's display name or profile photo.",
  },
  destinations_list: {
    label: "List destinations",
    description: "List configured notification destinations.",
  },
  destinations_create: {
    label: "Create destination",
    description: "Create a notification destination with its SMS gateway configuration.",
  },
  destinations_update: {
    label: "Update destination",
    description: "Update a notification destination and its SMS gateway configuration.",
  },
  destinations_delete: {
    label: "Delete destination",
    description: "Delete a notification destination.",
  },
  destinations_test: {
    label: "Send destination test SMS",
    description: "Send a test SMS through a destination, guarded by its test redirect phone.",
  },
  hardware_sms_status: {
    label: "Get SMS gateway status",
    description: "Get Hardware SMS gateway status and test safety guardrail configuration.",
  },
  hardware_sms_send_test: {
    label: "Send test SMS",
    description: "Send a test SMS strictly through the test_redirect_phone safety guardrail.",
  },
  alertmanager_create_silence: {
    label: "Create Alertmanager silence",
    description: "Create a Prometheus Alertmanager silence for an incident or explicit label matchers.",
  },
  alertmanager_troubleshoot: {
    label: "Open Alertmanager troubleshooting",
    description: "Generate a troubleshoot prompt and external provider link for an alert incident.",
  },
  test_incidents_start: {
    label: "Start drill",
    description: "Start a test incident (is_test=true) with dry_run and time_scale acceleration.",
  },
  test_incidents_inject_signal: {
    label: "Inject drill signal",
    description: "Inject a follow-up signal (UPDATE, CLEAR, SUPPRESS) into an active test incident.",
  },
  test_incidents_tick: {
    label: "Fast-forward drills",
    description: "Advance and run due escalations strictly for simulator test incidents (is_test=true).",
  },
  intelligence_replay: {
    label: "Replay intelligent triage",
    description: "Simulate alert grouping and paging over history or a synthetic scenario. Read-only: nothing is sent or changed.",
  },
  incidents_ungroup: {
    label: "Separate alert from group",
    description: "Make a grouped alert its own incident. It pages separately from now on.",
  },
  intelligence_status: {
    label: "Show live grouping status",
    description: "Show whether alerts are grouped, how fresh placement data is, and which decision model is active.",
  },
  intelligence_config_update: {
    label: "Update grouping settings",
    description: "Update live intelligent grouping settings, timing windows, and optional background advisor model.",
  },
  intelligence_config_reset: {
    label: "Reset grouping settings",
    description: "Clear stored intelligent grouping overrides and revert to server defaults.",
  },
} as const satisfies Record<string, OperationCopy>;

export type KnownOperationId = keyof typeof OPERATIONS_EN;

const OPERATIONS_PL: Record<KnownOperationId, OperationCopy> = {
  incidents_list: {
    label: "Lista incydentów",
    description: "Pobiera listę incydentów z opcjonalnym filtrem statusu i flagi testowej.",
  },
  incidents_get: {
    label: "Szczegóły incydentu",
    description: "Pobiera pełne szczegóły incydentu wraz z przebiegiem eskalacji i próbami dostarczenia.",
  },
  incidents_timeline: {
    label: "Oś czasu incydentu",
    description: "Pobiera uporządkowane zdarzenia na osi czasu incydentu.",
  },
  incidents_ack: {
    label: "Potwierdzenie incydentu",
    description: "Potwierdza aktywny incydent i zatrzymuje kolejne kroki eskalacji.",
  },
  incidents_mark_false_alarm: {
    label: "Oznaczenie fałszywego alarmu",
    description: "Oznacza incydent jako fałszywy alarm, wywołuje callback źródła i wysyła jednorazowe odwołania.",
  },
  incidents_escalate_now: {
    label: "Natychmiastowa eskalacja",
    description: "Wymusza natychmiastowe wykonanie kolejnego oczekującego kroku eskalacji.",
  },
  incidents_resolve: {
    label: "Rozwiązanie incydentu",
    description: "Zamyka incydent jako rozwiązany i zatrzymuje pozostałą eskalację.",
  },
  incidents_add_note: {
    label: "Dodanie notatki",
    description: "Dopisuje notatkę operatora do osi czasu incydentu.",
  },
  devices_register: {
    label: "Rejestracja iPhone'a",
    description: "Rejestruje lub aktualizuje token APNs i możliwości urządzenia iOS.",
  },
  devices_unregister: {
    label: "Usunięcie iPhone'a",
    description: "Usuwa zarejestrowane urządzenie iOS.",
  },
  devices_list: {
    label: "Lista iPhone'ów",
    description: "Zwraca listę zarejestrowanych urządzeń iOS.",
  },
  devices_test_push: {
    label: "Testowe powiadomienie push",
    description: "Wysyła testowe powiadomienie push lub alert krytyczny na zarejestrowane urządzenie iOS.",
  },
  contacts_list: {
    label: "Lista kontaktów",
    description: "Zwraca listę skonfigurowanych kontaktów.",
  },
  contacts_create: {
    label: "Utworzenie kontaktu",
    description: "Tworzy nowy kontakt.",
  },
  contacts_update: {
    label: "Aktualizacja kontaktu",
    description: "Aktualizuje istniejący kontakt.",
  },
  contacts_delete: {
    label: "Usunięcie kontaktu",
    description: "Usuwa kontakt.",
  },
  contact_groups_list: {
    label: "Lista grup kontaktów",
    description: "Zwraca listę grup kontaktów.",
  },
  contact_groups_create: {
    label: "Zapis grupy kontaktów",
    description: "Tworzy lub aktualizuje grupę kontaktów.",
  },
  message_templates_list: {
    label: "Lista szablonów",
    description: "Zwraca listę tekstowych szablonów powiadomień.",
  },
  message_templates_create: {
    label: "Utworzenie szablonu",
    description: "Tworzy tekstowy szablon powiadomienia.",
  },
  message_templates_update: {
    label: "Aktualizacja szablonu",
    description: "Aktualizuje tekstowy szablon powiadomienia.",
  },
  message_templates_delete: {
    label: "Usunięcie szablonu",
    description: "Usuwa szablon wiadomości.",
  },
  escalation_paths_list: {
    label: "Lista ścieżek eskalacji",
    description: "Zwraca listę wieloetapowych ścieżek eskalacji.",
  },
  escalation_paths_create: {
    label: "Utworzenie ścieżki eskalacji",
    description: "Tworzy ścieżkę eskalacji z uporządkowanymi krokami.",
  },
  escalation_paths_update: {
    label: "Aktualizacja ścieżki eskalacji",
    description: "Aktualizuje ścieżkę eskalacji oraz jej kroki.",
  },
  escalation_paths_delete: {
    label: "Usunięcie ścieżki eskalacji",
    description: "Usuwa ścieżkę eskalacji.",
  },
  routing_rules_list: {
    label: "Lista reguł routingu",
    description: "Zwraca listę reguł routingu uporządkowaną według priorytetu.",
  },
  routing_rules_create: {
    label: "Utworzenie reguły routingu",
    description: "Tworzy regułę routingu sygnałów.",
  },
  routing_rules_update: {
    label: "Aktualizacja reguły routingu",
    description: "Aktualizuje regułę routingu sygnałów.",
  },
  routing_rules_delete: {
    label: "Usunięcie reguły routingu",
    description: "Usuwa regułę routingu sygnałów.",
  },
  sources_list: {
    label: "Lista źródeł",
    description: "Zwraca listę skonfigurowanych źródeł alertów.",
  },
  sources_status: {
    label: "Stan źródeł",
    description: "Zwraca stan zdrowia skonfigurowanych źródeł alertów.",
  },
  sources_config_get: {
    label: "Pobranie konfiguracji źródła",
    description: "Zwraca konfigurację wskazanego źródła alertów.",
  },
  sources_config_update: {
    label: "Aktualizacja konfiguracji źródła",
    description: "Aktualizuje konfigurację źródła alertów.",
  },
  sources_config_delete: {
    label: "Usunięcie konfiguracji źródła",
    description: "Usuwa konfigurację wskazanego źródła alertów.",
  },
  sources_clickhouse_test: {
    label: "Test połączenia z ClickHouse",
    description: "Sprawdza punkt końcowy ClickHouse z podanymi ustawieniami połączenia bez ich zapisywania.",
  },
  sources_clickhouse_schema: {
    label: "Pobierz schemat ClickHouse",
    description: "Zwraca listę baz danych, tabel, kolumn i funkcji SQL dla skonfigurowanego źródła ClickHouse.",
  },
  source_monitors_list: {
    label: "Lista monitorów źródła",
    description: "Zwraca listę zaplanowanych monitorów skonfigurowanych dla wskazanego źródła alertów.",
  },
  source_monitors_get: {
    label: "Pobranie monitora źródła",
    description: "Zwraca zaplanowany monitor źródła według identyfikatora.",
  },
  source_monitors_create: {
    label: "Utworzenie monitora źródła",
    description: "Tworzy zaplanowany monitor dla źródła alertów.",
  },
  source_monitors_update: {
    label: "Aktualizacja monitora źródła",
    description: "Aktualizuje zaplanowany monitor źródła.",
  },
  source_monitors_delete: {
    label: "Usunięcie monitora źródła",
    description: "Usuwa zaplanowany monitor źródła.",
  },
  source_monitors_preview: {
    label: "Podgląd monitora źródła",
    description: "Uruchamia monitor źródła raz i ocenia, jakie sygnały by wygenerował.",
  },
  incidents_clickhouse_context: {
    label: "Kontekst ClickHouse incydentu",
    description: "Pobiera wynik zapytania ClickHouse powiązany z incydentem, opcjonalnie uruchamiając je ponownie na żywo.",
  },
  profile_get: {
    label: "Pobranie profilu",
    description: "Zwraca nazwę wyświetlaną i zdjęcie zalogowanego użytkownika.",
  },
  profiles_list: {
    label: "Lista profili",
    description: "Zwraca profile użytkowników do wyświetlania nazw i zdjęć.",
  },
  profile_update: {
    label: "Aktualizacja profilu",
    description: "Aktualizuje nazwę wyświetlaną lub zdjęcie profilowe zalogowanego użytkownika.",
  },
  destinations_list: {
    label: "Lista kanałów dostarczania",
    description: "Zwraca skonfigurowane kanały dostarczania powiadomień.",
  },
  destinations_create: {
    label: "Utworzenie kanału dostarczania",
    description: "Tworzy kanał dostarczania z konfiguracją bramki SMS.",
  },
  destinations_update: {
    label: "Aktualizacja kanału dostarczania",
    description: "Aktualizuje kanał dostarczania i konfigurację jego bramki SMS.",
  },
  destinations_delete: {
    label: "Usunięcie kanału dostarczania",
    description: "Usuwa kanał dostarczania powiadomień.",
  },
  destinations_test: {
    label: "Wysłanie testowego SMS-a przez kanał",
    description: "Wysyła testowego SMS-a przez wybrany kanał z zabezpieczeniem numeru testowego.",
  },
  hardware_sms_status: {
    label: "Status bramki SMS",
    description: "Zwraca status sprzętowej bramki SMS oraz zabezpieczenia numeru testowego.",
  },
  hardware_sms_send_test: {
    label: "Wysłanie testowego SMS-a",
    description: "Wysyła testowy SMS wyłącznie przez zabezpieczenie test_redirect_phone.",
  },
  alertmanager_create_silence: {
    label: "Wyciszenie w Alertmanagerze",
    description: "Tworzy wyciszenie w Prometheus Alertmanagerze dla incydentu lub podanych etykiet.",
  },
  alertmanager_troubleshoot: {
    label: "Link diagnostyczny Alertmanagera",
    description: "Generuje prompt diagnostyczny i link do zewnętrznego narzędzia dla incydentu.",
  },
  test_incidents_start: {
    label: "Rozpoczęcie ćwiczenia",
    description: "Uruchamia incydent testowy (is_test=true) z opcją dry_run i przyspieszeniem czasu.",
  },
  test_incidents_inject_signal: {
    label: "Wstrzyknięcie sygnału ćwiczenia",
    description: "Wstrzykuje kolejny sygnał (UPDATE, CLEAR, SUPPRESS) do aktywnego incydentu testowego.",
  },
  test_incidents_tick: {
    label: "Przewinięcie czasu ćwiczeń",
    description: "Przesuwa czas i wykonuje zaplanowane kroki wyłącznie dla incydentów testowych (is_test=true).",
  },
  intelligence_replay: {
    label: "Odtworzenie inteligentnego triage'u",
    description: "Symuluje grupowanie alertów i powiadomienia na danych historycznych lub syntetycznych. Tylko odczyt: niczego nie wysyła ani nie zmienia.",
  },
  incidents_ungroup: {
    label: "Wydziel alert z grupy",
    description: "Zmienia alert z grupy w osobny incydent, który od teraz powiadamia osobno.",
  },
  intelligence_status: {
    label: "Stan grupowania alertów",
    description: "Pokazuje, czy alerty są grupowane, czy dane o rozmieszczeniu są aktualne i jaki model decyzyjny działa.",
  },
  intelligence_config_update: {
    label: "Aktualizacja ustawień grupowania",
    description: "Aktualizuje ustawienia inteligentnego grupowania na żywo, okna czasowe oraz opcjonalny model doradczy w tle.",
  },
  intelligence_config_reset: {
    label: "Przywrócenie domyślnego grupowania",
    description: "Usuwa zapisane nadpisania inteligentnego grupowania i przywraca wartości domyślne serwera.",
  },
};

export const OPERATIONS_COPY: Record<Locale, Record<KnownOperationId, OperationCopy>> = {
  en: OPERATIONS_EN,
  pl: OPERATIONS_PL,
};

export function operationLabel(operationId: string, locale: Locale, fallback: string): string {
  const entry = (OPERATIONS_COPY[locale] as Record<string, OperationCopy | undefined>)[operationId];
  return entry ? entry.label : fallback;
}

export function operationDescription(operationId: string, locale: Locale, fallback: string): string {
  const entry = (OPERATIONS_COPY[locale] as Record<string, OperationCopy | undefined>)[operationId];
  return entry ? entry.description : fallback;
}
