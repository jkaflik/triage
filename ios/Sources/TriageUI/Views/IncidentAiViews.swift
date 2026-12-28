import Foundation
import Observation
import SwiftUI
import TriageKit

/// Manages optional BYO AI state, brief artifacts, approvals, and live Copilot streaming for one incident.
///
/// Degrades silently when AI is disabled on the server, unsupported (404), or unreachable — never blocks
/// core incident actions or surfaces error banners for optional AI availability.
@MainActor @Observable
public final class IncidentAiModel {
    public let incidentID: String
    private let api: TriageAPIClient

    public private(set) var isLoaded = false
    public private(set) var isLoading = false
    public private(set) var enabled = false
    public private(set) var profileID = ""
    public private(set) var permissionPolicy: AiPermissionPolicy = .readOnly
    public private(set) var session: IncidentAiSession?
    public private(set) var messages: [OpenCodeMessage] = []
    public private(set) var streamingText = ""
    public private(set) var pendingApprovals: [AiPendingApproval] = []
    public private(set) var brief: AiArtifact?
    public private(set) var postmortem: AiArtifact?
    public private(set) var snapshotAnalysis: AiArtifact?

    public private(set) var isRefreshingBrief = false
    public private(set) var isSendingPrompt = false
    public private(set) var isAborting = false
    public private(set) var isResetting = false
    public private(set) var respondingApprovalIDs: Set<String> = []
    public var actionError: String?

    @ObservationIgnored private var loadSequence = 0
    @ObservationIgnored private var appliedLoad = 0
    @ObservationIgnored private var highestSessionGeneration: Int64 = 0
    @ObservationIgnored private var closedSessionGeneration: Int64 = 0
    @ObservationIgnored private var closedSessionIDs: Set<String> = []

    public init(incidentID: String, api: TriageAPIClient) {
        self.incidentID = incidentID
        self.api = api
    }

    public var isVisible: Bool {
        enabled || brief != nil || !pendingApprovals.isEmpty || session != nil
    }

    public var activePendingApprovals: [AiPendingApproval] {
        pendingApprovals.filter { $0.status == .pending }
    }

    public var isSessionRunning: Bool {
        session?.status == .running || !streamingText.isEmpty
    }

    public var isBusy: Bool {
        isSendingPrompt || isAborting || isResetting
    }

    public var canApprovePermissions: Bool {
        permissionPolicy == .approvalRequired
    }

    public func load() async {
        loadSequence += 1
        let request = loadSequence
        isLoading = true
        defer {
            if request == loadSequence { isLoading = false }
        }

        do {
            let view = try await api.fetchIncidentAiSession(incidentID: incidentID)
            guard !Task.isCancelled, request > appliedLoad else { return }
            appliedLoad = request
            isLoaded = true
            enabled = view.enabled
            profileID = view.profileID
            permissionPolicy = view.permissionPolicy
            session = view.session
            recordLoadedSession(view.session)
            messages = view.messages
            pendingApprovals = view.pendingApprovals
            brief = view.brief
            postmortem = view.postmortem
            snapshotAnalysis = view.snapshotAnalysis
            if view.session?.status != .running {
                streamingText = ""
            }
        } catch is CancellationError {
            return
        } catch {
            // Optional feature: hide silently when disabled, missing (404), or offline.
            return
        }
    }

    @discardableResult
    public func refreshBrief() async -> Bool {
        guard !isRefreshingBrief else { return false }
        isRefreshingBrief = true
        actionError = nil
        defer { isRefreshingBrief = false }

        do {
            brief = try await api.refreshIncidentAiBrief(incidentID: incidentID)
            return true
        } catch is CancellationError {
            return false
        } catch {
            actionError = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func sendPrompt(_ text: String) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isSendingPrompt, !isResetting else { return false }
        isSendingPrompt = true
        actionError = nil
        streamingText = ""
        defer { isSendingPrompt = false }

        do {
            let result = try await api.sendIncidentAiPrompt(incidentID: incidentID, prompt: trimmed)
            session = result.session
            recordLoadedSession(result.session)
            messages = result.messages
            pendingApprovals = result.pendingApprovals
            return true
        } catch is CancellationError {
            return false
        } catch {
            actionError = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func abort() async -> Bool {
        guard !isAborting, !isResetting else { return false }
        isAborting = true
        actionError = nil
        defer { isAborting = false }

        do {
            let result = try await api.abortIncidentAiSession(incidentID: incidentID)
            if let next = result.session {
                session = next
                recordLoadedSession(next)
            }
            if result.aborted && result.session?.status != .running {
                streamingText = ""
            }
            if let warning = result.warning?.trimmingCharacters(in: .whitespacesAndNewlines), !warning.isEmpty {
                actionError = warning
            }
            return result.aborted
        } catch is CancellationError {
            return false
        } catch {
            actionError = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func reset() async -> Bool {
        guard !isResetting else { return false }
        isResetting = true
        actionError = nil
        defer { isResetting = false }

        do {
            let result = try await api.resetIncidentAiSession(incidentID: incidentID)
            if result.reset {
                let prevGen = max(highestSessionGeneration, session?.sessionGeneration ?? 0)
                highestSessionGeneration = max(highestSessionGeneration, prevGen)
                closedSessionGeneration = max(closedSessionGeneration, prevGen)
                if let prevSid = session?.opencodeSessionID, !prevSid.isEmpty {
                    closedSessionIDs.insert(prevSid)
                }
                session = nil
                messages = []
                streamingText = ""
                pendingApprovals = []
            }
            if let warning = result.warning?.trimmingCharacters(in: .whitespacesAndNewlines), !warning.isEmpty {
                actionError = warning
            }
            return result.reset
        } catch is CancellationError {
            return false
        } catch {
            actionError = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func respondApproval(
        _ approval: AiPendingApproval,
        decision: String,
        note: String = "",
        answersJSON: String = "{}"
    ) async -> Bool {
        guard !respondingApprovalIDs.contains(approval.id) else { return false }
        let normalizedDecision = decision.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let isApproveDecision = normalizedDecision == "approve" || normalizedDecision == "approve_always"
        if approval.kind == .permission, normalizedDecision != "reject", !canApprovePermissions {
            return false
        }
        if isApproveDecision, !hasActionableApprovalDetails(approval) {
            return false
        }
        let effectiveAnswersJSON = (approval.kind == .question && normalizedDecision == "reject")
            ? "{}"
            : answersJSON
        respondingApprovalIDs.insert(approval.id)
        actionError = nil
        defer { respondingApprovalIDs.remove(approval.id) }

        do {
            let updated = try await api.respondIncidentAiApproval(
                incidentID: incidentID,
                approvalID: approval.id,
                decision: decision,
                note: note,
                answersJSON: effectiveAnswersJSON
            )
            upsertApproval(updated)
            return true
        } catch is CancellationError {
            return false
        } catch {
            actionError = error.localizedDescription
            return false
        }
    }

    /// Applies one live SSE event for this incident.
    /// Returns `true` when the caller should reload the session view to pick up persisted messages.
    @discardableResult
    public func apply(_ event: TriageLiveEvent) -> Bool {
        guard event.incidentID == incidentID else { return false }
        switch event {
        case .aiBriefUpdated(let payload):
            switch payload.artifact.kind {
            case .brief: brief = payload.artifact
            case .postmortem: postmortem = payload.artifact
            case .snapshotAnalysis: snapshotAnalysis = payload.artifact
            default: break
            }
            return false
        case .aiSessionStatus(let payload):
            let incoming = payload.session
            let incGen = incoming.sessionGeneration
            let incSid = incoming.opencodeSessionID
            let minGen = max(highestSessionGeneration, session?.sessionGeneration ?? 0)
            if incGen > 0, incGen < minGen {
                return false
            }
            if incoming.status != .closed {
                if incGen > 0, incGen <= closedSessionGeneration {
                    return false
                }
                if !incSid.isEmpty, closedSessionIDs.contains(incSid) {
                    return false
                }
                if let cur = session, cur.status == .closed, incGen == 0,
                   incSid.isEmpty || incSid == cur.opencodeSessionID
                {
                    return false
                }
            }
            if incGen > 0 {
                highestSessionGeneration = max(highestSessionGeneration, incGen)
            }
            if incoming.status == .closed {
                closedSessionGeneration = max(closedSessionGeneration, max(incGen, session?.sessionGeneration ?? 0))
                if !incSid.isEmpty {
                    closedSessionIDs.insert(incSid)
                }
            }
            let hadActiveState = session?.status == .running
                || session?.status == .waitingApproval
                || !streamingText.isEmpty
                || !pendingApprovals.isEmpty
            let nextStatus = incoming.status
            session = incoming
            if nextStatus != .running {
                streamingText = ""
            }
            if nextStatus == .closed {
                messages = []
                pendingApprovals = []
            }
            switch nextStatus {
            case .idle, .closed, .error:
                return hadActiveState
            default:
                return false
            }
        case .aiMessageDelta(let payload):
            guard let session,
                  session.status != .closed,
                  !session.opencodeSessionID.isEmpty,
                  !payload.sessionID.isEmpty,
                  payload.sessionID == session.opencodeSessionID
            else {
                return false
            }
            if payload.sessionGeneration > 0,
               session.sessionGeneration > 0,
               payload.sessionGeneration != session.sessionGeneration
            {
                return false
            }
            if !payload.delta.isEmpty && (payload.role.isEmpty || payload.role.lowercased() == "assistant") {
                streamingText.append(payload.delta)
            }
            return false
        case .aiApprovalRequested(let payload):
            upsertApproval(payload.approval)
            return true
        case .aiApprovalResolved(let payload):
            upsertApproval(payload.approval)
            return false
        default:
            return false
        }
    }

    static func questionAnswersJSON(_ answer: String, detailJSON: String = "{}") -> String {
        let fieldKey = parseAiFormFields(detailJSON: detailJSON).first?.key ?? "response"
        let payload: [String: Any] = ["answer": [fieldKey: answer]]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
              let encoded = String(data: data, encoding: .utf8)
        else {
            return "{}"
        }
        return encoded
    }

    private func recordLoadedSession(_ loaded: IncidentAiSession?) {
        guard let loaded else { return }
        if loaded.sessionGeneration > 0 {
            highestSessionGeneration = max(highestSessionGeneration, loaded.sessionGeneration)
        }
        if loaded.status == .closed {
            closedSessionGeneration = max(closedSessionGeneration, loaded.sessionGeneration)
            if !loaded.opencodeSessionID.isEmpty {
                closedSessionIDs.insert(loaded.opencodeSessionID)
            }
        }
    }

    private func upsertApproval(_ approval: AiPendingApproval) {
        if let idx = pendingApprovals.firstIndex(where: { $0.id == approval.id }) {
            pendingApprovals[idx] = approval
        } else {
            pendingApprovals.append(approval)
        }
    }
}

// MARK: - AI Brief Card

/// Compact AI brief card tuned for a 2-second scan right after a Critical Alert.
public struct IncidentAiBriefCard: View {
    @Bindable private var model: IncidentAiModel
    private let openCopilot: () -> Void

    public init(model: IncidentAiModel, openCopilot: @escaping () -> Void) {
        self.model = model
        self.openCopilot = openCopilot
    }

    public var body: some View {
        Card(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                headerRow
                if let error = model.actionError {
                    Notice(message: error, tint: TriageTheme.accentText)
                }
                briefBody
            }
        }
    }

    private var headerRow: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "sparkles")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(TriageTheme.accentText)
                Text(L("AI Brief"))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(TriageTheme.text)
            }
            if let brief = model.brief {
                briefStatusPill(brief)
            }
            Spacer(minLength: 4)
            Button {
                Task { await model.refreshBrief() }
            } label: {
                Group {
                    if model.isRefreshingBrief {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.subheadline.weight(.medium))
                    }
                }
                .foregroundStyle(TriageTheme.textSecondary)
                .frame(width: 30, height: 30)
                .background(TriageTheme.surfaceRaised, in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(model.isRefreshingBrief || model.brief?.status == .running)
            .accessibilityLabel(L("Refresh brief"))

            Button(action: openCopilot) {
                HStack(spacing: 5) {
                    Image(systemName: "bubble.left.and.text.bubble.right")
                        .imageScale(.small)
                    Text(L("Copilot"))
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(TriageTheme.text)
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(TriageTheme.surfaceRaised, in: .capsule)
                .overlay(Capsule().strokeBorder(TriageTheme.border, lineWidth: 1))
            }
            .buttonStyle(.plain)
        }
    }

    @ViewBuilder
    private func briefStatusPill(_ brief: AiArtifact) -> some View {
        switch brief.status {
        case .running, .pending:
            HStack(spacing: 4) {
                ProgressView().controlSize(.mini).tint(TriageTheme.caution)
                Text(L("Running"))
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(TriageTheme.caution)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(TriageTheme.caution.opacity(0.11), in: .capsule)
            .fixedSize()
        case .ready:
            HStack(spacing: 5) {
                Badge(text: L("Ready"), symbol: "checkmark.circle.fill", tint: TriageTheme.positive)
                RelativeTime(date: brief.updatedAt, isCompact: true)
                    .font(.caption)
                    .foregroundStyle(TriageTheme.textSecondary)
            }
        case .failed:
            Badge(text: L("Failed"), symbol: "exclamationmark.triangle.fill", tint: TriageTheme.accentText)
        case .unknown:
            EmptyView()
        }
    }

    @ViewBuilder
    private var briefBody: some View {
        if let brief = model.brief {
            if !brief.contentMarkdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                AiMarkdownText(markdown: brief.contentMarkdown)
            } else if brief.status == .running || brief.status == .pending {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(L("Generating brief…"))
                        .font(.subheadline)
                        .foregroundStyle(TriageTheme.textSecondary)
                }
            } else if brief.status == .failed {
                let message = brief.error.trimmingCharacters(in: .whitespacesAndNewlines)
                Text(message.isEmpty ? L("Couldn’t generate a brief.") : message)
                    .font(.subheadline)
                    .foregroundStyle(TriageTheme.accentText)
            }
        } else if model.enabled {
            Text(L("No brief yet. Generate one or open Copilot."))
                .font(.subheadline)
                .foregroundStyle(TriageTheme.textSecondary)
        }
    }
}

// MARK: - OpenCode V2 Form & Approval Detail Helpers

struct AiFormFieldOption: Equatable, Hashable, Sendable {
    let value: String
    let label: String
}

enum AiFormDraftValue: Equatable, Sendable {
    case text(String)
    case bool(Bool)
    case multi([String])
}

struct ParsedAiFormField: Identifiable, Equatable, Sendable {
    let key: String
    let title: String?
    let description: String?
    let required: Bool
    let hidden: Bool
    let type: String
    let options: [AiFormFieldOption]
    let defaultValue: AiFormDraftValue?

    var id: String { key }
}

private func isJSONBoolean(_ value: Any) -> Bool {
    guard let number = value as? NSNumber else { return false }
    return CFGetTypeID(number) == CFBooleanGetTypeID()
}

private func nonEmptyTrimmed(_ value: Any?) -> String? {
    guard let string = value as? String else { return nil }
    let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

private func parseJSONObject(from rawJSON: String) -> [String: Any]? {
    let trimmed = rawJSON.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed != "{}", let data = trimmed.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return nil }
    return object
}

private func parseFormFieldOptions(_ raw: Any?) -> [AiFormFieldOption] {
    guard let items = raw as? [Any] else { return [] }
    var parsed: [AiFormFieldOption] = []
    for item in items {
        if let text = nonEmptyTrimmed(item) {
            parsed.append(AiFormFieldOption(value: text, label: text))
        } else if let dict = item as? [String: Any] {
            let value: String?
            if let str = nonEmptyTrimmed(dict["value"]) {
                value = str
            } else if let number = dict["value"] as? NSNumber, !isJSONBoolean(number) {
                value = number.stringValue
            } else {
                value = nil
            }
            guard let cleanValue = value else { continue }
            let label = nonEmptyTrimmed(dict["label"]) ?? nonEmptyTrimmed(dict["title"]) ?? cleanValue
            parsed.append(AiFormFieldOption(value: cleanValue, label: label))
        }
    }
    return parsed
}

private func parseFormFieldDefault(_ raw: Any?, type: String) -> AiFormDraftValue? {
    guard let raw, !(raw is NSNull) else { return nil }
    switch type {
    case "boolean":
        if isJSONBoolean(raw), let boolValue = raw as? Bool {
            return .bool(boolValue)
        }
        if let text = nonEmptyTrimmed(raw)?.lowercased() {
            if text == "true" { return .bool(true) }
            if text == "false" { return .bool(false) }
        }
        return nil
    case "multiselect":
        if let array = raw as? [Any] {
            let values = array.compactMap { nonEmptyTrimmed($0) }
            return values.isEmpty ? nil : .multi(values)
        }
        if let text = nonEmptyTrimmed(raw) {
            let values = text
                .split(separator: ",")
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
            return values.isEmpty ? nil : .multi(values)
        }
        return nil
    case "integer", "number":
        if let number = raw as? NSNumber, !isJSONBoolean(number) {
            return .text(number.stringValue)
        }
        return nonEmptyTrimmed(raw).map(AiFormDraftValue.text)
    default:
        if let text = nonEmptyTrimmed(raw) {
            return .text(text)
        }
        if let number = raw as? NSNumber, !isJSONBoolean(number) {
            return .text(number.stringValue)
        }
        return nil
    }
}

/// Decodes visible (`hidden != true`) OpenCode V2 `Form.Field` entries from an approval's `detail_json`.
func parseAiFormFields(detailJSON: String) -> [ParsedAiFormField] {
    guard let object = parseJSONObject(from: detailJSON),
          let rawFields = object["fields"] as? [Any]
    else { return [] }

    var fields: [ParsedAiFormField] = []
    for raw in rawFields {
        guard let dict = raw as? [String: Any] else { continue }
        let hidden = (dict["hidden"] as? Bool) ?? false
        if hidden { continue }
        guard let key = nonEmptyTrimmed(dict["key"]) ?? nonEmptyTrimmed(dict["id"]) else { continue }
        let title = nonEmptyTrimmed(dict["title"]) ?? nonEmptyTrimmed(dict["label"])
        let description = nonEmptyTrimmed(dict["description"])
        let required = (dict["required"] as? Bool) ?? false
        let type = nonEmptyTrimmed(dict["type"])?.lowercased() ?? "string"
        let options = parseFormFieldOptions(dict["options"])
        let defaultValue = parseFormFieldDefault(dict["default"], type: type)

        fields.append(ParsedAiFormField(
            key: key,
            title: title,
            description: description,
            required: required,
            hidden: hidden,
            type: type,
            options: options,
            defaultValue: defaultValue
        ))
    }
    return fields
}

private func resolvedDraftValue(for field: ParsedAiFormField, in values: [String: AiFormDraftValue]) -> AiFormDraftValue? {
    if let explicit = values[field.key] { return explicit }
    return field.defaultValue
}

private func parseMultiselectValues(from value: AiFormDraftValue?) -> [String] {
    switch value {
    case .multi(let items):
        var seen = Set<String>()
        var result: [String] = []
        for item in items {
            let clean = item.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty, seen.insert(clean).inserted {
                result.append(clean)
            }
        }
        return result
    case .text(let raw):
        var seen = Set<String>()
        var result: [String] = []
        for part in raw.split(separator: ",") {
            let clean = part.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty, seen.insert(clean).inserted {
                result.append(clean)
            }
        }
        return result
    case .bool, nil:
        return []
    }
}

func formFieldValidationError(for field: ParsedAiFormField, value: AiFormDraftValue?) -> String? {
    switch field.type {
    case "number":
        guard case .text(let raw) = value else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard let parsed = Double(trimmed), parsed.isFinite else {
            return "Enter a valid number."
        }
        return nil
    case "integer":
        guard case .text(let raw) = value else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard Int(trimmed) != nil else {
            return "Enter a whole number."
        }
        return nil
    default:
        return nil
    }
}

/// Validates and encodes a typed OpenCode V2 `Form.Reply` JSON object (`{"answer":{...}}`).
/// Returns `nil` when any required field is blank or any numeric/integer value is malformed.
func buildFormReplyJSON(
    fields: [ParsedAiFormField],
    values: [String: AiFormDraftValue]
) -> String? {
    var answer: [String: Any] = [:]

    for field in fields {
        let value = resolvedDraftValue(for: field, in: values)
        switch field.type {
        case "boolean":
            if case .bool(let flag) = value {
                answer[field.key] = flag
            } else {
                answer[field.key] = false
            }
        case "integer":
            let raw: String
            if case .text(let text) = value { raw = text } else { raw = "" }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                if field.required { return nil }
                continue
            }
            guard let parsed = Int(trimmed) else { return nil }
            answer[field.key] = parsed
        case "number":
            let raw: String
            if case .text(let text) = value { raw = text } else { raw = "" }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                if field.required { return nil }
                continue
            }
            guard let parsed = Double(trimmed), parsed.isFinite else { return nil }
            answer[field.key] = parsed
        case "multiselect":
            let items = parseMultiselectValues(from: value)
            if items.isEmpty {
                if field.required { return nil }
                continue
            }
            answer[field.key] = items
        default: // "string", "external", etc.
            let raw: String
            if case .text(let text) = value { raw = text } else { raw = "" }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                if field.required { return nil }
                continue
            }
            answer[field.key] = trimmed
        }
    }

    let payload: [String: Any] = ["answer": answer]
    guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
          let encoded = String(data: data, encoding: .utf8)
    else { return nil }
    return encoded
}

/// Returns `true` only when `approval.detailJSON` contains substantive, hydrated request details.
func hasActionableApprovalDetails(_ approval: AiPendingApproval) -> Bool {
    guard let object = parseJSONObject(from: approval.detailJSON) else { return false }
    for key in ["action", "message", "description", "title", "tool", "command", "summary"] {
        if nonEmptyTrimmed(object[key]) != nil {
            return true
        }
    }
    if let resources = object["resources"] as? [Any],
       resources.contains(where: { nonEmptyTrimmed($0) != nil }) {
        return true
    }
    if let fields = object["fields"] as? [Any], !fields.isEmpty {
        return true
    }
    return false
}

/// Extracts a concise single-line preview from OpenCode V2 `Permission.Request` / `Form.Request` details.
func extractApprovalPreview(from rawJSON: String) -> String? {
    guard let object = parseJSONObject(from: rawJSON) else { return nil }

    let action = nonEmptyTrimmed(object["action"])
    let resources: [String] = (object["resources"] as? [Any])?.compactMap { nonEmptyTrimmed($0) } ?? []
    if let action, !resources.isEmpty {
        return "\(action) — \(resources.joined(separator: ", "))"
    }
    if let action {
        return action
    }
    if !resources.isEmpty {
        return resources.joined(separator: ", ")
    }

    for key in ["command", "description", "question", "prompt", "tool", "message", "title", "summary"] {
        if let value = nonEmptyTrimmed(object[key]) {
            return value
        }
    }
    return nil
}

// MARK: - Pending Approvals Banner

/// Prominent decision banner rendered immediately whenever the AI session awaits human input.
public struct IncidentAiApprovalsBanner: View {
    @Bindable private var model: IncidentAiModel
    @ViewState private var draftAnswers: [String: String] = [:]
    @ViewState private var draftFormValues: [String: [String: AiFormDraftValue]] = [:]

    public init(model: IncidentAiModel) {
        self.model = model
    }

    public var body: some View {
        let items = model.activePendingApprovals
        if !items.isEmpty {
            Card(isUrgent: true, padding: 14) {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 6) {
                        Image(systemName: "hand.raised.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(TriageTheme.accentText)
                        Text(items.count == 1 ? L("AI approval needed") : L("AI approvals needed (\(items.count))"))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(TriageTheme.text)
                        Spacer(minLength: 0)
                        if model.permissionPolicy == .readOnly {
                            Badge(text: L("Read-only"), symbol: "lock.fill", tint: TriageTheme.slate)
                        }
                    }

                    ForEach(items) { approval in
                        approvalRow(approval)
                        if approval.id != items.last?.id {
                            Divider().overlay(TriageTheme.accentBorder)
                        }
                    }
                }
            }
        }
    }

    private func approvalRow(_ approval: AiPendingApproval) -> some View {
        let isBusy = model.respondingApprovalIDs.contains(approval.id)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                kindBadge(approval.kind)
                Spacer(minLength: 0)
            }
            Text(approval.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                 ? L("Pending AI request") : approval.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(TriageTheme.text)
            if let detail = Self.detailPreview(from: approval.detailJSON) {
                Text(detail)
                    .font(.caption.monospaced())
                    .foregroundStyle(TriageTheme.textSecondary)
                    .lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(8)
                    .background(TriageTheme.surface.opacity(0.85), in: .rect(cornerRadius: 8, style: .continuous))
            }

            if approval.kind == .question {
                questionControls(approval, isBusy: isBusy)
            } else {
                permissionControls(approval, isBusy: isBusy, canApprove: model.canApprovePermissions)
            }
        }
    }

    private func kindBadge(_ kind: AiApprovalKind) -> some View {
        switch kind {
        case .permission:
            Badge(text: L("Permission"), symbol: "lock.shield.fill", tint: TriageTheme.accentText)
        case .question:
            Badge(text: L("Question"), symbol: "questionmark.bubble.fill", tint: TriageTheme.caution)
        case .unknown:
            Badge(text: L("Request"), symbol: "bell.badge", tint: TriageTheme.slate)
        }
    }

    private func permissionControls(_ approval: AiPendingApproval, isBusy: Bool, canApprove: Bool) -> some View {
        let hasDetails = hasActionableApprovalDetails(approval)

        return VStack(alignment: .leading, spacing: 6) {
            if !hasDetails {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text("Loading details…")
                        .font(.caption)
                        .foregroundStyle(TriageTheme.textSecondary)
                }
            }
            HStack(spacing: 8) {
                Button {
                    Task { await model.respondApproval(approval, decision: "approve") }
                } label: {
                    BusyLabel(title: L("Approve"), symbol: "checkmark", isBusy: isBusy, tint: .white)
                }
                .buttonStyle(PrimaryButtonStyle(fill: TriageTheme.accent, label: .white))
                .frame(height: 44)
                .clipShape(.rect(cornerRadius: TriageTheme.controlRadius, style: .continuous))
                .disabled(isBusy || !canApprove || !hasDetails)

                Button {
                    Task { await model.respondApproval(approval, decision: "reject") }
                } label: {
                    BusyLabel(title: L("Reject"), symbol: "xmark", isBusy: false, tint: TriageTheme.text)
                }
                .buttonStyle(SecondaryButtonStyle(minHeight: 44, label: TriageTheme.text, fill: TriageTheme.surface, border: TriageTheme.border))
                .disabled(isBusy)
            }
        }
    }

    @ViewBuilder
    private func questionControls(_ approval: AiPendingApproval, isBusy: Bool) -> some View {
        let fields = parseAiFormFields(detailJSON: approval.detailJSON)
        if fields.isEmpty {
            legacyQuestionControls(approval, isBusy: isBusy)
        } else {
            structuredQuestionControls(approval, fields: fields, isBusy: isBusy)
        }
    }

    private func legacyQuestionControls(_ approval: AiPendingApproval, isBusy: Bool) -> some View {
        let binding = Binding<String>(
            get: { draftAnswers[approval.id] ?? "" },
            set: { draftAnswers[approval.id] = $0 }
        )
        let trimmed = (draftAnswers[approval.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        return VStack(alignment: .leading, spacing: 8) {
            TextField(L("Type your answer…"), text: binding)
                .textFieldStyle(.plain)
                .font(.subheadline)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(TriageTheme.surface, in: .rect(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(TriageTheme.border))
                .disabled(isBusy)

            HStack(spacing: 8) {
                Button {
                    let answer = trimmed
                    guard !answer.isEmpty else { return }
                    let json = IncidentAiModel.questionAnswersJSON(answer, detailJSON: "{}")
                    Task {
                        if await model.respondApproval(approval, decision: "answer", note: answer, answersJSON: json) {
                            draftAnswers.removeValue(forKey: approval.id)
                            draftFormValues.removeValue(forKey: approval.id)
                        }
                    }
                } label: {
                    BusyLabel(title: L("Send Answer"), symbol: "paperplane.fill", isBusy: isBusy, tint: .white)
                }
                .buttonStyle(PrimaryButtonStyle(fill: TriageTheme.text, label: TriageTheme.background))
                .frame(height: 44)
                .clipShape(.rect(cornerRadius: TriageTheme.controlRadius, style: .continuous))
                .disabled(isBusy || trimmed.isEmpty)

                dismissQuestionButton(approval, isBusy: isBusy)
            }
        }
    }

    private func structuredQuestionControls(
        _ approval: AiPendingApproval,
        fields: [ParsedAiFormField],
        isBusy: Bool
    ) -> some View {
        let values = draftFormValues[approval.id] ?? [:]
        let replyJSON = buildFormReplyJSON(fields: fields, values: values)

        return VStack(alignment: .leading, spacing: 10) {
            ForEach(fields) { field in
                formFieldControl(approvalID: approval.id, field: field, isBusy: isBusy)
            }

            HStack(spacing: 8) {
                Button {
                    guard let json = replyJSON else { return }
                    Task {
                        if await model.respondApproval(approval, decision: "answer", note: "", answersJSON: json) {
                            draftAnswers.removeValue(forKey: approval.id)
                            draftFormValues.removeValue(forKey: approval.id)
                        }
                    }
                } label: {
                    BusyLabel(title: L("Send Answer"), symbol: "paperplane.fill", isBusy: isBusy, tint: .white)
                }
                .buttonStyle(PrimaryButtonStyle(fill: TriageTheme.text, label: TriageTheme.background))
                .frame(height: 44)
                .clipShape(.rect(cornerRadius: TriageTheme.controlRadius, style: .continuous))
                .disabled(isBusy || replyJSON == nil)

                dismissQuestionButton(approval, isBusy: isBusy)
            }
        }
    }

    private func dismissQuestionButton(_ approval: AiPendingApproval, isBusy: Bool) -> some View {
        Button {
            Task {
                if await model.respondApproval(approval, decision: "reject", answersJSON: "{}") {
                    draftAnswers.removeValue(forKey: approval.id)
                    draftFormValues.removeValue(forKey: approval.id)
                }
            }
        } label: {
            Text(L("Dismiss")).lineLimit(1)
        }
        .buttonStyle(SecondaryButtonStyle(minHeight: 44, label: TriageTheme.text, fill: TriageTheme.surface, border: TriageTheme.border))
        .disabled(isBusy)
    }

    @ViewBuilder
    private func formFieldControl(approvalID: String, field: ParsedAiFormField, isBusy: Bool) -> some View {
        let currentValue = resolvedDraftValue(for: field, in: draftFormValues[approvalID] ?? [:])
        let errorMessage = formFieldValidationError(for: field, value: currentValue)

        VStack(alignment: .leading, spacing: 4) {
            if field.type == "boolean" {
                Toggle(isOn: boolBinding(approvalID: approvalID, field: field)) {
                    fieldHeaderLabel(field)
                }
                .disabled(isBusy)
                if let description = field.description {
                    Text(description)
                        .font(.caption)
                        .foregroundStyle(TriageTheme.textSecondary)
                }
            } else {
                fieldHeaderLabel(field)
                if let description = field.description {
                    Text(description)
                        .font(.caption)
                        .foregroundStyle(TriageTheme.textSecondary)
                }

                switch field.type {
                case "multiselect":
                    if field.options.isEmpty {
                        TextField("Comma-separated values", text: multiTextBinding(approvalID: approvalID, field: field))
                            .textFieldStyle(.plain)
                            .font(.subheadline)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .background(TriageTheme.surface, in: .rect(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(TriageTheme.border))
                            .disabled(isBusy)
                    } else {
                        let selected = Set(parseMultiselectValues(from: currentValue))
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 110), spacing: 6)], alignment: .leading, spacing: 6) {
                            ForEach(field.options, id: \.self) { option in
                                let isSelected = selected.contains(option.value)
                                optionChip(label: option.label, isSelected: isSelected, isDisabled: isBusy) {
                                    toggleMultiOption(approvalID: approvalID, field: field, value: option.value)
                                }
                            }
                        }
                    }
                case "number", "integer":
                    let fieldView = TextField(
                        field.type == "integer" ? "Enter a whole number" : "Enter a number",
                        text: textBinding(approvalID: approvalID, field: field)
                    )
                    .textFieldStyle(.plain)
                    .font(.subheadline)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(TriageTheme.surface, in: .rect(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(errorMessage == nil ? TriageTheme.border : TriageTheme.accentBorder))
                    .disabled(isBusy)
                    #if os(iOS)
                    fieldView.keyboardType(.numbersAndPunctuation)
                    #else
                    fieldView
                    #endif
                default: // "string", "external"
                    if !field.options.isEmpty {
                        let selectedValue: String? = {
                            if case .text(let text) = currentValue { return nonEmptyTrimmed(text) }
                            return nil
                        }()
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 110), spacing: 6)], alignment: .leading, spacing: 6) {
                            ForEach(field.options, id: \.self) { option in
                                let isSelected = selectedValue == option.value
                                optionChip(label: option.label, isSelected: isSelected, isDisabled: isBusy) {
                                    setDraftValue(
                                        approvalID: approvalID,
                                        key: field.key,
                                        value: .text(isSelected && !field.required ? "" : option.value)
                                    )
                                }
                            }
                        }
                    } else {
                        TextField(field.title ?? field.key, text: textBinding(approvalID: approvalID, field: field))
                            .textFieldStyle(.plain)
                            .font(.subheadline)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .background(TriageTheme.surface, in: .rect(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(TriageTheme.border))
                            .disabled(isBusy)
                    }
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.caption2)
                        .foregroundStyle(TriageTheme.accentText)
                }
            }
        }
    }

    private func fieldHeaderLabel(_ field: ParsedAiFormField) -> some View {
        HStack(spacing: 4) {
            Text(field.title ?? field.key)
                .font(.caption.weight(.semibold))
                .foregroundStyle(TriageTheme.text)
            if field.required {
                Text("*")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(TriageTheme.accentText)
            }
        }
    }

    private func optionChip(label: String, isSelected: Bool, isDisabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.caption.weight(.medium))
                .lineLimit(1)
                .foregroundStyle(isSelected ? TriageTheme.background : TriageTheme.text)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity)
                .background(
                    isSelected ? TriageTheme.text : TriageTheme.surface,
                    in: .rect(cornerRadius: 8, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(isSelected ? TriageTheme.text : TriageTheme.border, lineWidth: 1)
                )
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
    }

    private func setDraftValue(approvalID: String, key: String, value: AiFormDraftValue) {
        var dict = draftFormValues[approvalID] ?? [:]
        dict[key] = value
        draftFormValues[approvalID] = dict
    }

    private func textBinding(approvalID: String, field: ParsedAiFormField) -> Binding<String> {
        Binding(
            get: {
                let value = resolvedDraftValue(for: field, in: draftFormValues[approvalID] ?? [:])
                if case .text(let text) = value { return text }
                return ""
            },
            set: { setDraftValue(approvalID: approvalID, key: field.key, value: .text($0)) }
        )
    }

    private func boolBinding(approvalID: String, field: ParsedAiFormField) -> Binding<Bool> {
        Binding(
            get: {
                let value = resolvedDraftValue(for: field, in: draftFormValues[approvalID] ?? [:])
                if case .bool(let flag) = value { return flag }
                return false
            },
            set: { setDraftValue(approvalID: approvalID, key: field.key, value: .bool($0)) }
        )
    }

    private func multiTextBinding(approvalID: String, field: ParsedAiFormField) -> Binding<String> {
        Binding(
            get: {
                let value = resolvedDraftValue(for: field, in: draftFormValues[approvalID] ?? [:])
                switch value {
                case .text(let raw): return raw
                case .multi(let items): return items.joined(separator: ", ")
                case .bool, nil: return ""
                }
            },
            set: { setDraftValue(approvalID: approvalID, key: field.key, value: .text($0)) }
        )
    }

    private func toggleMultiOption(approvalID: String, field: ParsedAiFormField, value: String) {
        let current = resolvedDraftValue(for: field, in: draftFormValues[approvalID] ?? [:])
        var selected = parseMultiselectValues(from: current)
        if let idx = selected.firstIndex(of: value) {
            selected.remove(at: idx)
        } else {
            selected.append(value)
        }
        setDraftValue(approvalID: approvalID, key: field.key, value: .multi(selected))
    }

    static func detailPreview(from rawJSON: String) -> String? {
        extractApprovalPreview(from: rawJSON)
    }
}

// MARK: - Copilot Sheet

/// Lightweight conversational Copilot sheet launched from `IncidentDetailView`.
public struct IncidentAiCopilotSheet: View {
    private let incident: Incident
    @Bindable private var model: IncidentAiModel
    @ViewState private var draft = ""
    @ViewState private var confirmsReset = false
    @Environment(\.dismiss) private var dismiss

    public init(incident: Incident, model: IncidentAiModel) {
        self.incident = incident
        self.model = model
    }

    private var trimmedDraft: String {
        draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                statusBar
                Divider().overlay(TriageTheme.border)
                transcript
                if !model.activePendingApprovals.isEmpty {
                    IncidentAiApprovalsBanner(model: model)
                        .padding(.horizontal, TriageTheme.gutter)
                        .padding(.vertical, 8)
                }
                Divider().overlay(TriageTheme.border)
                composer
            }
            .background(TriageTheme.background)
            .inlineNavigationTitle(L("Copilot"))
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(L("Done")) { dismiss() }
                }
            }
            .alert(L("Reset AI session?"), isPresented: $confirmsReset) {
                Button(L("Reset"), role: .destructive) {
                    Task { await model.reset() }
                }
                Button(L("Cancel"), role: .cancel) {}
            } message: {
                Text(L("This clears the conversation history and expires any pending requests."))
            }
        }
        #if os(iOS)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        #else
        .frame(minWidth: 440, minHeight: 540)
        #endif
    }

    private var statusBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                sessionStatusBadge
                if model.permissionPolicy == .readOnly {
                    Badge(text: L("Read-only"), symbol: "lock.fill", tint: TriageTheme.slate)
                }
                Spacer(minLength: 4)
                if model.isSessionRunning {
                    Button {
                        Task { await model.abort() }
                    } label: {
                        Label(L("Stop"), systemImage: "stop.fill")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(TriageTheme.accentText)
                            .padding(.horizontal, 10)
                            .frame(height: 28)
                            .background(TriageTheme.accentWash, in: .capsule)
                            .overlay(Capsule().strokeBorder(TriageTheme.accentBorder, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(model.isAborting || model.isResetting)
                }
                if model.session != nil || !model.messages.isEmpty {
                    Button {
                        confirmsReset = true
                    } label: {
                        Label(L("Reset"), systemImage: "arrow.counterclockwise")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(TriageTheme.textSecondary)
                            .padding(.horizontal, 10)
                            .frame(height: 28)
                            .background(TriageTheme.surfaceRaised, in: .capsule)
                    }
                    .buttonStyle(.plain)
                    .disabled(model.isResetting)
                }
            }

            if incident.isTest {
                Notice(
                    message: L("Test drill incident. AI responses stay isolated to this drill."),
                    symbol: "flask.fill",
                    tint: TriageTheme.slate
                )
            }
            if let error = model.actionError {
                Notice(message: error, tint: TriageTheme.accentText)
            }
        }
        .padding(.horizontal, TriageTheme.gutter)
        .padding(.vertical, 10)
        .background(TriageTheme.surface)
    }

    @ViewBuilder
    private var sessionStatusBadge: some View {
        let status = model.session?.status ?? .idle
        switch status {
        case .running:
            HStack(spacing: 5) {
                ProgressView().controlSize(.mini).tint(TriageTheme.caution)
                Text(L("Running"))
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(TriageTheme.caution)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(TriageTheme.caution.opacity(0.11), in: .capsule)
            .fixedSize()
        case .waitingApproval:
            Badge(text: L("Waiting approval"), symbol: "hand.raised.fill", tint: TriageTheme.accentText)
        case .error:
            Badge(text: L("Error"), symbol: "exclamationmark.triangle.fill", tint: TriageTheme.accentText)
        case .closed:
            Badge(text: L("Closed"), symbol: "lock.fill", tint: TriageTheme.slate)
        case .idle:
            Badge(text: L("Idle"), symbol: "sparkles", tint: TriageTheme.positive)
        case .unknown:
            Badge(text: L("Unknown"), symbol: "questionmark.circle", tint: TriageTheme.slate)
        }
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if model.messages.isEmpty && model.streamingText.isEmpty {
                        emptyPromptState
                    } else {
                        ForEach(model.messages) { message in
                            messageBubble(message).id(message.id)
                        }
                        if !model.streamingText.isEmpty {
                            streamingBubble(model.streamingText).id("streaming-assistant")
                        } else if model.isSendingPrompt || model.session?.status == .running {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text(L("Thinking…"))
                                    .font(.subheadline)
                                    .foregroundStyle(TriageTheme.textSecondary)
                            }
                            .padding(.horizontal, 4)
                            .id("thinking-indicator")
                        }
                    }
                }
                .padding(TriageTheme.gutter)
            }
            .onChange(of: model.messages.count) { _, _ in
                if let last = model.messages.last?.id {
                    withAnimation(.snappy(duration: 0.2)) { proxy.scrollTo(last, anchor: .bottom) }
                }
            }
            .onChange(of: model.streamingText) { _, newValue in
                guard !newValue.isEmpty else { return }
                proxy.scrollTo("streaming-assistant", anchor: .bottom)
            }
        }
    }

    private var emptyPromptState: some View {
        VStack(spacing: 10) {
            Image(systemName: "sparkles")
                .font(.title2)
                .foregroundStyle(TriageTheme.accentText)
            Text(L("Ask Copilot about this incident"))
                .font(.headline)
                .foregroundStyle(TriageTheme.text)
                .multilineTextAlignment(.center)
            Text(L("Summarize signals, explore likely causes, or ask what to check next."))
                .font(.subheadline)
                .foregroundStyle(TriageTheme.textSecondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
        .padding(.horizontal, 16)
    }

    private func messageBubble(_ message: OpenCodeMessage) -> some View {
        let isUser = message.role.lowercased() == "user"
        return VStack(alignment: isUser ? .trailing : .leading, spacing: 4) {
            Text(isUser ? L("You") : L("Assistant"))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(TriageTheme.textSecondary)
            Group {
                if isUser {
                    Text(message.text)
                        .font(.subheadline)
                        .foregroundStyle(TriageTheme.text)
                        .textSelection(.enabled)
                } else {
                    AiMarkdownText(markdown: message.text)
                }
            }
            .padding(12)
            .background(
                isUser ? TriageTheme.surfaceRaised : TriageTheme.surface,
                in: .rect(cornerRadius: 14, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(TriageTheme.border, lineWidth: 1)
            )
        }
        .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
    }

    private func streamingBubble(_ text: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                PulsingDot(color: TriageTheme.accentText, isActive: true)
                Text(L("Assistant"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(TriageTheme.textSecondary)
            }
            AiMarkdownText(markdown: text)
                .padding(12)
                .background(TriageTheme.surface, in: .rect(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(TriageTheme.accentBorder, lineWidth: 1)
                )
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 10) {
            TextField(L("Ask Copilot…"), text: $draft, axis: .vertical)
                .textFieldStyle(.plain)
                .font(.subheadline)
                .lineLimit(1...5)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(TriageTheme.surface, in: .rect(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(TriageTheme.border))

            Button {
                let text = trimmedDraft
                guard !text.isEmpty else { return }
                Task {
                    if await model.sendPrompt(text) {
                        draft = ""
                    }
                }
            } label: {
                Group {
                    if model.isSendingPrompt {
                        ProgressView().controlSize(.small).tint(.white)
                    } else {
                        Image(systemName: "arrow.up")
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(.white)
                    }
                }
                .frame(width: 36, height: 36)
                .background(TriageTheme.accent, in: Circle())
                .opacity(trimmedDraft.isEmpty || model.isSendingPrompt || model.isResetting ? 0.45 : 1)
            }
            .buttonStyle(.plain)
            .disabled(trimmedDraft.isEmpty || model.isSendingPrompt || model.isResetting)
            .accessibilityLabel(L("Send"))
        }
        .padding(.horizontal, TriageTheme.gutter)
        .padding(.vertical, 10)
        .background(TriageTheme.background)
    }
}

// MARK: - Markdown Helper

private struct AiMarkdownText: View {
    let markdown: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            let blocks = markdown.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, line in
                lineView(line)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }

    @ViewBuilder
    private func lineView(_ raw: String) -> some View {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty {
            Spacer().frame(height: 2)
        } else if trimmed.hasPrefix("### ") {
            inlineText(String(trimmed.dropFirst(4)))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(TriageTheme.text)
        } else if trimmed.hasPrefix("## ") {
            inlineText(String(trimmed.dropFirst(3)))
                .font(.subheadline.weight(.bold))
                .foregroundStyle(TriageTheme.text)
        } else if trimmed.hasPrefix("# ") {
            inlineText(String(trimmed.dropFirst(2)))
                .font(.headline)
                .foregroundStyle(TriageTheme.text)
        } else if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("•")
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(TriageTheme.textSecondary)
                inlineText(String(trimmed.dropFirst(2)))
                    .font(.subheadline)
                    .foregroundStyle(TriageTheme.text)
            }
        } else {
            inlineText(raw)
                .font(.subheadline)
                .foregroundStyle(TriageTheme.text)
        }
    }

    private func inlineText(_ value: String) -> Text {
        if let attributed = try? AttributedString(
            markdown: value,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            return Text(attributed)
        }
        return Text(value)
    }
}
