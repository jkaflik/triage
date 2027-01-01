import Foundation
import Testing
@testable import TriageKit

@Suite struct ModelTests {
    @Test func decodesIncident() throws {
        let incident: Incident = try decode(Fixtures.ackedIncident)
        #expect(incident.severity == .critical)
        #expect(incident.status == .acked)
        #expect(incident.activityState == .live)
        #expect(incident.isTest)
        #expect(incident.ackedBy == "responder")
        #expect(incident.closedAt == nil)
        #expect(incident.attributes == ["camera": "front-entrance", "zone": "porch"])
        #expect(incident.createdAt == Date(timeIntervalSince1970: 1_798_392_250.822))
    }

    @Test func decodesDetailWithEscalationAndDeliveries() throws {
        let detail: IncidentDetail = try decode(Fixtures.detail)
        #expect(detail.escalationRun?.currentStepIndex == 2)
        #expect(detail.escalationRun?.nextEscalationAt == Date(timeIntervalSince1970: 1_798_392_430.822))
        #expect(detail.deliveryAttempts.map(\.channel) == [.iosPush, .hardwareSms])
        #expect(detail.deliveryAttempts[1].cancelTemplateID == "tpl-cancel")
        #expect(detail.deliveryAttempts[1].maskedDestination == "sms-recipient")
        #expect(detail.deliveryAttempts[0].maskedDestination == "device-1")
    }

    @Test func masksAllButTheLastDigits() {
        func masked(_ destination: String, _ channel: ChannelKind = .hardwareSms) -> String {
            DeliveryAttempt(
                id: "d", incidentID: "i", escalationRunID: "r", stepIndex: 0, channel: channel, contactID: "c",
                destination: destination, status: .sent, createdAtMs: 0
            ).maskedDestination
        }
        #expect(masked("DEST-ALPHA-0042") == "••• 042")
        #expect(masked("DEST-ALPHA-0042", .iosPush) == "DEST-ALPHA-0042")
    }

    @Test func stepNumbersSurviveAnyIndex() throws {
        let cases = [(0, 1), (2, 3), (-5, 1), (.min, 1), (.max, 1000)]
        for (index, number) in cases {
            #expect(StepNumber(index: index).rawValue == number)
            let run: EscalationRun = try decode(#"{"id":"r","incident_id":"i","escalation_path_id":"p","status":"Active","current_step_index":\#(index),"started_at_ms":0,"updated_at_ms":0}"#)
            #expect(run.nextStepNumber == number)
        }
        #expect(StepNumber(rawValue: 0).rawValue == 1)
    }

    @Test func decodesRoleAndEligibleContacts() throws {
        func me(_ fields: String) throws -> Principal { try decode(#"{"actor":"a","auth_method":"bearer"\#(fields)}"#) }
        #expect(try me(#","scopes":["Admin"]"#).role == .admin)
        #expect(try me(#","scopes":["IncidentsRead"]"#).role == .responder)
        #expect(try me(#","scopes":["IncidentsRead"],"role":"admin""#).role == .admin)
        #expect(try me(#","scopes":["Admin"],"role":"something-new""#).role == .admin)
        #expect(try me("").eligibleContacts == nil) // an older server
        #expect(try me(#","eligible_contacts":null"#).eligibleContacts == nil)
        #expect(try me(#","eligible_contacts":[]"#).eligibleContacts == [])
        #expect(try me(#","eligible_contacts":[{"id":"a","name":"A"}]"#).eligibleContacts?.first?.pushEnabled == false)
        let contacts = try me(#","role":"responder","eligible_contacts":[{"id":"a","name":"A","push_enabled":false}]"#).eligibleContacts
        #expect(contacts == [Contact(id: "a", name: "A", pushEnabled: false)])
    }

    @Test func tokenExchangeIsDirectUnlessTheServerSaysOtherwise() throws {
        for (field, mode) in [("", TokenExchangeMode.direct), (#","token_exchange_mode":"direct""#, .direct), (#","token_exchange_mode":"server""#, .server)] {
            #expect(try decode(#"{"enabled":true\#(field)}"#, as: OidcPublicConfig.self).tokenExchangeMode == mode)
        }
    }

    @Test func decodesRemainingResponses() throws {
        #expect(try decode(Fixtures.falseAlarm, as: FalseAlarmResult.self).cancelsDispatched == 1)
        #expect(try decode(Fixtures.note, as: IncidentEvent.self).message == "Checking the camera")
        #expect(try decode(Fixtures.device, as: DeviceRecord.self).criticalAlertsEnabled)
        #expect(try decode(Fixtures.testPush, as: TestPushResult.self).status == .skippedDryRun)

        let config: OidcPublicConfig = try decode(#"{"enabled":true,"issuer_url":"https://auth.example.com","client_id":"triage-ios","scopes":"openid profile","proxy_auth_enabled":false}"#)
        #expect(config.isUsable)
        let me: Principal = try decode(#"{"actor":"responder","email":"","groups":[],"scopes":["Admin"],"auth_method":"bearer"}"#)
        #expect(me.has(.incidentsWrite))
        let viewer: Principal = try decode(#"{"actor":"viewer","scopes":["IncidentsRead"],"auth_method":"bearer"}"#)
        #expect(viewer.has(.incidentsRead) && !viewer.has(.incidentsWrite))
    }

    @Test func roundTripsThroughJSON() throws {
        func check<T: Codable & Equatable>(_ json: String, _: T.Type) throws {
            let value: T = try decode(json)
            #expect(try JSONDecoder().decode(T.self, from: JSONEncoder().encode(value)) == value)
        }
        try check(Fixtures.ackedIncident, Incident.self)
        try check(Fixtures.detail, IncidentDetail.self)
        try check(Fixtures.note, IncidentEvent.self)
        try check(Fixtures.device, DeviceRecord.self)
        try check(#"{"kind":"camera_live","id":"front-entrance","label":"Front","local_path":"/sources/x"}"#, EvidenceRef.self)
    }

    @Test func encodesServerSpelling() throws {
        let incident: Incident = try decode(Fixtures.ackedIncident)
        let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(incident)) as? [String: Any]
        #expect(object?["severity"] as? String == "Critical")
        #expect(object?["activity_state"] as? String == "Live")
        #expect(object?["created_at_ms"] as? Int64 == 1_798_392_250_822)
    }

    @Test func enumsAcceptBothSpellingsAndSurviveNewValues() throws {
        #expect(try decode(#"["FalseAlarm","false_alarm","SomethingNew"]"#, as: [IncidentStatus].self) == [.falseAlarm, .falseAlarm, .unknown])
        #expect(IncidentStatus.autoSuppressed.snakeCaseValue == "auto_suppressed")
        #expect(IncidentStatus.new.snakeCaseValue == "new")
        #expect(DeliveryStatus.skippedDryRun.snakeCaseValue == "skipped_dry_run")
        #expect(try decode(#"["Delivered","delivered"]"#, as: [DeliveryStatus].self) == [.delivered, .delivered])
        #expect(DeliveryStatus.delivered.snakeCaseValue == "delivered")
    }

    @Test func decodesDeliveredAtTimestampOnDeliveryAttempt() throws {
        func attempt(_ extra: String) throws -> DeliveryAttempt {
            try decode(#"{"id":"d","incident_id":"i","channel":"IosPush","status":"Delivered"\#(extra),"created_at_ms":1000}"#)
        }
        let delivered = try attempt(#","delivered_at_ms":2500"#)
        #expect(delivered.status == .delivered)
        #expect(delivered.deliveredAtMs == 2500)
        #expect(delivered.deliveredAt == Date(timeIntervalSince1970: 2.5))
        let legacy = try attempt("")
        #expect(legacy.status == .delivered)
        #expect(legacy.deliveredAtMs == nil)
        #expect(legacy.deliveredAt == nil)
    }

    @Test func terminalStates() {
        #expect(IncidentStatus.allCases.filter(\.isTerminal) == [.resolved, .falseAlarm, .autoSuppressed])
    }

    @Test func stoppedEscalationHasNoDeadline() {
        let run = EscalationRun(id: "r", incidentID: "i", escalationPathID: "p", status: .cancelled, nextStepDueAtMs: 1, startedAtMs: 0, updatedAtMs: 0)
        #expect(run.nextEscalationAt == nil)
    }

    @Test func findsCamerasOnceInOrder() {
        let incident = Incident(
            id: "i", sourceType: "frigate", title: "t", severity: .high,
            attributes: ["camera": "front-entrance", "cameras": "front-entrance, side_gate,../etc"],
            evidenceRefs: [
                EvidenceRef(kind: "camera_live", id: "back-door", label: "Back door"),
                EvidenceRef(kind: "alert", id: "a", label: "Alert"),
                EvidenceRef(kind: "camera_snapshot", id: "1", label: "Now", localPath: "/sources/frigate/cameras/back-door/snapshot.jpg"),
                EvidenceRef(kind: "camera_snapshot", id: "2", label: "Then", localPath: "/sources/frigate/cameras/garage/snapshot.jpg"),
                EvidenceRef(kind: "camera_snapshot", id: "3", label: "Elsewhere", localPath: "/sources/frigate/events/3/snapshot.jpg"),
            ],
            createdAtMs: 0
        )
        #expect(incident.cameras.map(\.id) == ["front-entrance", "side_gate", "back-door"])
        #expect(incident.cameras.map(\.name) == ["Front entrance", "Side gate", "Back door"])
        #expect(incident.snapshotEvidence.map(\.id) == ["2", "3"]) // 1 repeats the back door tile; 3 is an event snapshot
    }

    @Test func keepsEventSnapshotsBesideLiveCameras() {
        let incident = Incident(
            id: "i", sourceType: "frigate", title: "t", severity: .high,
            attributes: ["camera": "backyard", "cameras": "front-entrance, driveway,backyard, front-entrance,not valid"],
            evidenceRefs: [
                EvidenceRef(kind: "camera_live", id: "front-entrance", label: "Front live"),
                EvidenceRef(kind: "camera_snapshot", id: "camera-still", label: "Current", localPath: "/sources/frigate/cameras/front-entrance/snapshot.jpg"),
                EvidenceRef(kind: "camera_snapshot", id: "other-still", label: "Other", localPath: "/sources/frigate/cameras/garage/snapshot.jpg"),
                EvidenceRef(
                    kind: "camera_snapshot", id: "1798417759.920268-vel5tb", label: "Person detected",
                    localPath: "/sources/frigate/events/1798417759.920268-vel5tb/snapshot.jpg"
                ),
                EvidenceRef(kind: "camera_snapshot", id: "unsafe", label: "Nope", localPath: "/sources/frigate/events/../snapshot.jpg"),
            ],
            createdAtMs: 0
        )
        #expect(incident.cameras.map(\.id) == ["front-entrance", "driveway", "backyard"])
        #expect(incident.snapshotEvidence.map(\.id) == ["other-still", "1798417759.920268-vel5tb"])
    }

    @Test func readsTimeAndCameraOfEventSnapshotsAndSortsByTime() {
        func ref(_ id: String, _ label: String) -> EvidenceRef {
            EvidenceRef(kind: "camera_snapshot", id: id, label: label, localPath: "/sources/frigate/events/\(id)/snapshot.jpg")
        }
        let late = ref("1767200030.5-b", "Camera front_gate snapshot"), early = ref("1767200001.25-a", "Camera driveway snapshot")
        #expect(early.eventStartedAt == Date(timeIntervalSince1970: 1_767_200_001.25))
        #expect(late.snapshotCamera == CameraInfo(id: "front_gate"))
        for id in ["evt-20417", "12345-a", "17672000011.5-a", "1767200001.5"] { #expect(ref(id, "").eventStartedAt == nil, "\(id)") }
        for label in ["", "Best frame", "Camera a/b snapshot", "Camera front gate snapshot"] { #expect(ref("1", label).snapshotCamera == nil, "\(label)") }

        func order(_ refs: [EvidenceRef]) -> [String] {
            Incident(id: "i", sourceType: "frigate", title: "t", severity: .high, evidenceRefs: refs, createdAtMs: 0).snapshotsInOrder.map(\.id)
        }
        #expect(order([late, early]) == [early.id, late.id])
        #expect(order([late, ref("evt-1", ""), early]) == [late.id, "evt-1", early.id])
    }

    @Test func decodesAutoResolveOnClearWithLegacyDefault() throws {
        #expect(try decode(Fixtures.ackedIncident, as: Incident.self).autoResolveOnClear == false)
        let enabled = Fixtures.ackedIncident.replacingOccurrences(
            of: #""dry_run":false"#, with: #""dry_run":false,"auto_resolve_on_clear":true"#
        )
        #expect(try decode(enabled, as: Incident.self).autoResolveOnClear)
        let nullValue = Fixtures.ackedIncident.replacingOccurrences(
            of: #""dry_run":false"#, with: #""dry_run":false,"auto_resolve_on_clear":null"#
        )
        #expect(try decode(nullValue, as: Incident.self).autoResolveOnClear == false)
    }

    @Test func hexEncodesDeviceToken() {
        #expect(DeviceRegistration.hexToken(Data([0x00, 0x0F, 0xAB])) == "000fab")
    }

    @Test func groupStateIsReadFromReservedAttributesAndHidden() {
        let alert = Incident(
            id: "a", sourceType: "alertmanager", title: "a", severity: .warning,
            attributes: ["namespace": "shop", "triage.group_id": "root", "triage.group_silent": "1", "triage.group_active": "x"],
            createdAtMs: 1
        )
        #expect(alert.group == IncidentGroup(rootID: "root", isSilent: true, isCause: false, total: 0, active: 0))
        #expect(!alert.needsResponse)
        #expect(alert.sourceAttributes == ["namespace": "shop"])
    }
}
