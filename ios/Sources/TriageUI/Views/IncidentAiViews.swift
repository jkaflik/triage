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

    /// Everything in the header keeps its ideal width. When large text or a long translation runs out of room,
    /// the actions move below the title instead of squeezing it.
    private var headerRow: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 4) {
                titleBlock
                Spacer(minLength: 4)
                refreshButton
                copilotButton
            }
            VStack(alignment: .leading, spacing: 6) {
                titleBlock
                HStack(spacing: 6) {
                    copilotButton
                    refreshButton
                }
            }
        }
    }

    private var titleBlock: some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Image(systemName: "sparkles")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(TriageTheme.accentText)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(L("AI Brief"))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(TriageTheme.text)
                    .accessibilityAddTraits(.isHeader)
                if let brief = model.brief { statusLine(brief) }
            }
        }
        .lineLimit(1)
        .fixedSize()
    }

    @ViewBuilder
    private func statusLine(_ brief: AiArtifact) -> some View {
        Group {
            switch brief.status {
            case .running, .pending:
                HStack(spacing: 5) {
                    PulsingDot(color: TriageTheme.caution, isActive: true)
                    Text(L("Running"))
                }
                .foregroundStyle(TriageTheme.caution)
            case .ready:
                HStack(spacing: 4) {
                    Text(L("Ready")).foregroundStyle(TriageTheme.positive)
                    Text(verbatim: "·")
                    RelativeTime(date: brief.updatedAt, isCompact: true)
                }
                .foregroundStyle(TriageTheme.textSecondary)
            case .failed:
                Text(L("Failed")).foregroundStyle(TriageTheme.accentText)
            case .unknown:
                EmptyView()
            }
        }
        .font(.caption.weight(.medium))
        .accessibilityElement(children: .combine)
    }

    private var refreshButton: some View {
        Button {
            Task { await model.refreshBrief() }
        } label: {
            ZStack {
                Image(systemName: "arrow.clockwise")
                    .font(.subheadline.weight(.medium))
                    .opacity(model.isRefreshingBrief ? 0 : 1)
                if model.isRefreshingBrief { ProgressView().controlSize(.mini) }
            }
            .foregroundStyle(TriageTheme.textSecondary)
            .frame(width: 40, height: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(model.isRefreshingBrief || model.brief?.status == .running)
        .accessibilityLabel(L("Refresh brief"))
        .padding(.vertical, -4)
    }

    private var copilotButton: some View {
        Button(action: openCopilot) {
            AiPillLabel(
                title: L("Copilot"), symbol: "bubble.left.and.text.bubble.right",
                tint: TriageTheme.text, fill: TriageTheme.surface, border: TriageTheme.border
            )
        }
        .buttonStyle(.plain)
        .padding(.vertical, -4)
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
                    .fixedSize(horizontal: false, vertical: true)
            }
        } else if model.enabled {
            Text(L("No brief yet. Generate one or open Copilot."))
                .font(.subheadline)
                .foregroundStyle(TriageTheme.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

// MARK: - Shared AI Controls

/// Small capsule control that never wraps. It looks 32pt tall and takes touches across 44pt.
private struct AiPillLabel: View {
    let title: String
    let symbol: String
    var tint = TriageTheme.textSecondary
    var fill = TriageTheme.surfaceRaised
    var border = Color.clear

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: symbol).imageScale(.small)
            Text(title).lineLimit(1)
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(tint)
        .padding(.horizontal, 11)
        .frame(minHeight: 32)
        .background(fill, in: .capsule)
        .overlay(Capsule().strokeBorder(border, lineWidth: 1))
        .fixedSize()
        .frame(minHeight: 44)
        .contentShape(.rect)
    }
}

/// 44pt decision button. The filled one is neutral: crimson fill stays with the incident's own primary action.
private struct AiDecisionButtonStyle: ButtonStyle {
    var isProminent = false
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        configuration.label
            .font(.subheadline.weight(.semibold))
            .padding(.horizontal, 8)
            .frame(maxWidth: .infinity, minHeight: 44)
            .foregroundStyle(isProminent ? TriageTheme.background : TriageTheme.text)
            .background(isProminent ? TriageTheme.text : TriageTheme.surface, in: shape)
            .overlay(shape.strokeBorder(isProminent ? Color.clear : TriageTheme.border, lineWidth: 1))
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.45)
            .contentShape(.rect)
    }
}

extension View {
    /// Shared look of every answer field.
    fileprivate func aiFieldChrome(isInvalid: Bool = false) -> some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        return textFieldStyle(.plain)
            .font(.subheadline)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(minHeight: 44)
            .background(TriageTheme.surface, in: shape)
            .overlay(shape.strokeBorder(isInvalid ? TriageTheme.accentText : TriageTheme.border, lineWidth: 1))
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
            return L("Enter a valid number.")
        }
        return nil
    case "integer":
        guard case .text(let raw) = value else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard Int(trimmed) != nil else {
            return L("Enter a whole number.")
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
    for key in ["action", "permission", "message", "description", "title", "tool", "command", "summary", "reason"] {
        if nonEmptyTrimmed(object[key]) != nil {
            return true
        }
    }
    if let resources = object["resources"] as? [Any],
       resources.contains(where: { item in
           if nonEmptyTrimmed(item) != nil { return true }
           if let dict = item as? [String: Any], !dict.isEmpty { return true }
           return false
       }) {
        return true
    }
    if let fields = object["fields"] as? [Any], !fields.isEmpty {
        return true
    }
    return false
}

/// Structured representation of an OpenCode V2 approval payload so responders see every
/// consequential field (tool, command, resources, message, reason) plus a full raw-JSON disclosure.
struct AiApprovalDetails: Equatable, Sendable {
    let tool: String?
    let command: String?
    let resources: [String]
    let message: String?
    let reason: String?
    let rawPrettyJSON: String?
    let hasUnshownDetails: Bool

    var isShellTool: Bool {
        guard let tool else { return false }
        return ["bash", "sh", "shell", "zsh"].contains(tool.lowercased())
    }

    var requestLines: [String] {
        var lines: [String] = []
        if let command { lines.append(command) }
        lines.append(contentsOf: resources)
        return lines
    }

    var isEmpty: Bool {
        tool == nil && command == nil && resources.isEmpty && message == nil && reason == nil && rawPrettyJSON == nil
    }

    static func parse(from rawJSON: String, title: String = "", isPermission: Bool = true) -> AiApprovalDetails {
        let trimmed = rawJSON.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != "{}" else {
            return AiApprovalDetails(
                tool: nil,
                command: nil,
                resources: [],
                message: nil,
                reason: nil,
                rawPrettyJSON: nil,
                hasUnshownDetails: false
            )
        }
        guard let data = trimmed.data(using: .utf8),
              let parsed = try? JSONSerialization.jsonObject(with: data)
        else {
            return AiApprovalDetails(
                tool: nil,
                command: nil,
                resources: [],
                message: nil,
                reason: nil,
                rawPrettyJSON: trimmed,
                hasUnshownDetails: true
            )
        }

        let pretty: String
        if let prettyData = try? JSONSerialization.data(
            withJSONObject: parsed,
            options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        ),
           let prettyString = String(data: prettyData, encoding: .utf8) {
            pretty = prettyString
        } else {
            pretty = trimmed
        }

        guard let object = parsed as? [String: Any] else {
            let nonEmpty = (parsed as? [Any]).map { !$0.isEmpty } ?? true
            return AiApprovalDetails(
                tool: nil,
                command: nil,
                resources: [],
                message: nil,
                reason: nil,
                rawPrettyJSON: nonEmpty ? pretty : nil,
                hasUnshownDetails: nonEmpty
            )
        }

        let tool = nonEmptyTrimmed(object["action"])
            ?? nonEmptyTrimmed(object["permission"])
            ?? nonEmptyTrimmed(object["tool"])
        let command = nonEmptyTrimmed(object["command"])
        let resources: [String] = (object["resources"] as? [Any])?.compactMap { nonEmptyTrimmed($0) } ?? []
        let message = nonEmptyTrimmed(object["message"])
            ?? nonEmptyTrimmed(object["description"])
            ?? nonEmptyTrimmed(object["question"])
            ?? nonEmptyTrimmed(object["prompt"])
            ?? nonEmptyTrimmed(object["summary"])
        let rawReason = nonEmptyTrimmed(object["reason"])
        let reason = (rawReason != nil && rawReason != message) ? rawReason : nil

        let shownTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let shownReason = reason ?? message
        var unshown = false

        for (key, value) in object {
            if value is NSNull { continue }
            if let s = value as? String, s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
            if (key == "resources" || key == "fields"), let arr = value as? [Any], arr.isEmpty { continue }

            switch key {
            case "action", "permission", "tool":
                guard let trimmed = nonEmptyTrimmed(value), trimmed == tool else {
                    unshown = true
                    break
                }
            case "command":
                guard let trimmed = nonEmptyTrimmed(value), trimmed == command else {
                    unshown = true
                    break
                }
            case "resources":
                guard let arr = value as? [Any] else {
                    unshown = true
                    break
                }
                for item in arr {
                    guard let s = item as? String else {
                        unshown = true
                        break
                    }
                    let itemTrimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !itemTrimmed.isEmpty && !resources.contains(itemTrimmed) {
                        unshown = true
                        break
                    }
                }
            case "message", "description", "question", "prompt", "summary":
                guard let trimmed = nonEmptyTrimmed(value), trimmed == message else {
                    unshown = true
                    break
                }
            case "reason":
                guard let trimmed = nonEmptyTrimmed(value), trimmed == shownReason else {
                    unshown = true
                    break
                }
            case "title":
                guard let trimmed = nonEmptyTrimmed(value), !shownTitle.isEmpty, trimmed == shownTitle else {
                    unshown = true
                    break
                }
            case "fields":
                // Structured question forms render `fields`; on permission requests they are unrepresented.
                if isPermission { unshown = true }
            default:
                unshown = true
            }
            if unshown { break }
        }

        return AiApprovalDetails(
            tool: tool,
            command: command,
            resources: resources,
            message: message,
            reason: reason,
            rawPrettyJSON: object.isEmpty ? nil : pretty,
            hasUnshownDetails: unshown
        )
    }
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

/// What the agent asks to run or know: tool, command/resources, plus a complete Raw request disclosure
/// that auto-expands whenever the payload holds fields not shown in the summary.
private struct AiRequestDetail: View {
    let details: AiApprovalDetails
    let isPermission: Bool
    @ViewState private var isCommandExpanded = false
    @ViewState private var isRawExpanded: Bool

    private static let collapsedLines = 4

    init(details: AiApprovalDetails, isPermission: Bool) {
        self.details = details
        self.isPermission = isPermission
        self._isRawExpanded = ViewState(initialValue: details.hasUnshownDetails)
    }

    private var formattedLines: String {
        let prefix = details.isShellTool ? "$ " : ""
        return details.requestLines.map { "\(prefix)\($0)" }.joined(separator: "\n")
    }

    private var isLongCommand: Bool {
        formattedLines.count > 140
            || formattedLines.split(separator: "\n", omittingEmptySubsequences: false).count > Self.collapsedLines
    }

    private var showsRawSection: Bool {
        details.rawPrettyJSON != nil && (isPermission || details.hasUnshownDetails)
    }

    private var showsBox: Bool {
        details.tool != nil || !details.requestLines.isEmpty || showsRawSection
    }

    var body: some View {
        if showsBox {
            let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
            VStack(alignment: .leading, spacing: 0) {
                if let tool = details.tool {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(L("Permission"))
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(TriageTheme.textSecondary)
                        Text(tool)
                            .font(.caption2.monospaced().weight(.medium))
                            .foregroundStyle(TriageTheme.text)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(TriageTheme.background, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 5, style: .continuous)
                                    .strokeBorder(TriageTheme.border, lineWidth: 1)
                            )
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    if !details.requestLines.isEmpty || showsRawSection {
                        Divider().overlay(TriageTheme.border)
                    }
                }

                if !details.requestLines.isEmpty {
                    Text(formattedLines)
                        .font(isPermission ? .caption.monospaced() : .caption)
                        .foregroundStyle(TriageTheme.text)
                        .lineLimit(isLongCommand && !isCommandExpanded ? Self.collapsedLines : nil)
                        .truncationMode(.middle)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                    if isLongCommand {
                        Divider().overlay(TriageTheme.border)
                        Button {
                            withAnimation(.snappy(duration: 0.2)) { isCommandExpanded.toggle() }
                        } label: {
                            HStack(spacing: 5) {
                                Text(isCommandExpanded ? L("Show less") : L("Show full request"))
                                Image(systemName: isCommandExpanded ? "chevron.up" : "chevron.down").imageScale(.small)
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(TriageTheme.textSecondary)
                            .frame(maxWidth: .infinity, minHeight: 40)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                    if showsRawSection {
                        Divider().overlay(TriageTheme.border)
                    }
                }

                if showsRawSection, let rawJSON = details.rawPrettyJSON {
                    Button {
                        withAnimation(.snappy(duration: 0.2)) { isRawExpanded.toggle() }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: isRawExpanded ? "chevron.down" : "chevron.right")
                                .font(.caption2.weight(.semibold))
                            Text(L("Raw request"))
                                .font(.caption2.weight(.medium))
                            Spacer(minLength: 0)
                        }
                        .foregroundStyle(TriageTheme.textSecondary)
                        .padding(.horizontal, 10)
                        .frame(maxWidth: .infinity, minHeight: 34)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)

                    if isRawExpanded {
                        Text(rawJSON)
                            .font(.caption2.monospaced())
                            .foregroundStyle(TriageTheme.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 10)
                            .padding(.bottom, 10)
                    }
                }
            }
            .background(TriageTheme.surface, in: shape)
            .overlay(shape.strokeBorder(TriageTheme.border, lineWidth: 1))
            .onChange(of: details.hasUnshownDetails) { _, hasUnshown in
                if hasUnshown { isRawExpanded = true }
            }
            .onChange(of: details.rawPrettyJSON) { _, _ in
                if details.hasUnshownDetails { isRawExpanded = true }
            }
        }
    }
}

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
                    header(items)
                    ForEach(items) { approval in
                        if approval.id != items.first?.id {
                            Divider().overlay(TriageTheme.accentBorder)
                        }
                        approvalRow(approval, showsKind: items.count > 1)
                    }
                }
            }
        }
    }

    private func header(_ items: [AiPendingApproval]) -> some View {
        let title = HStack(spacing: 7) {
            Image(systemName: "hand.raised.fill")
                .foregroundStyle(TriageTheme.accentText)
                .accessibilityHidden(true)
            Text(items.count == 1 ? L("AI approval needed") : L("AI approvals needed (\(items.count))"))
                .foregroundStyle(TriageTheme.text)
                .accessibilityAddTraits(.isHeader)
        }
        .font(.subheadline.weight(.semibold))

        let badges = HStack(spacing: 6) {
            if model.permissionPolicy == .readOnly {
                Badge(text: L("Read-only"), symbol: "lock.fill", tint: TriageTheme.slate)
            }
            if items.count == 1, let only = items.first { kindBadge(only.kind) }
        }

        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                title.lineLimit(1).fixedSize()
                Spacer(minLength: 0)
                badges
            }
            VStack(alignment: .leading, spacing: 8) {
                title
                badges
            }
        }
    }

    private func approvalRow(_ approval: AiPendingApproval, showsKind: Bool) -> some View {
        let isBusy = model.respondingApprovalIDs.contains(approval.id)
        let isPermission = approval.kind != .question
        let details = AiApprovalDetails.parse(
            from: approval.detailJSON,
            title: approval.title,
            isPermission: isPermission
        )

        return VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 6) {
                if showsKind { kindBadge(approval.kind) }
                Text(approval.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                     ? L("Pending AI request") : approval.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(TriageTheme.text)
                    .fixedSize(horizontal: false, vertical: true)
                if let message = details.message {
                    Text(message)
                        .font(.caption)
                        .foregroundStyle(TriageTheme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let reason = details.reason {
                    Text(reason)
                        .font(.caption)
                        .foregroundStyle(TriageTheme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if !details.isEmpty {
                    AiRequestDetail(details: details, isPermission: isPermission)
                }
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

        return VStack(alignment: .leading, spacing: 8) {
            if !hasDetails {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text(L("Loading details…"))
                        .font(.caption)
                        .foregroundStyle(TriageTheme.textSecondary)
                }
            }
            HStack(spacing: 8) {
                Button {
                    Task { await model.respondApproval(approval, decision: "approve") }
                } label: {
                    BusyLabel(title: L("Approve"), symbol: "checkmark", isBusy: isBusy, tint: TriageTheme.background)
                }
                .buttonStyle(AiDecisionButtonStyle(isProminent: true))
                .disabled(isBusy || !canApprove || !hasDetails)

                Button {
                    Task { await model.respondApproval(approval, decision: "reject") }
                } label: {
                    BusyLabel(title: L("Reject"), symbol: "xmark", isBusy: false, tint: TriageTheme.text)
                }
                .buttonStyle(AiDecisionButtonStyle())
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
                .aiFieldChrome()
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
                    BusyLabel(title: L("Send Answer"), symbol: "paperplane.fill", isBusy: isBusy, tint: TriageTheme.background)
                }
                .buttonStyle(AiDecisionButtonStyle(isProminent: true))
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
                    BusyLabel(title: L("Send Answer"), symbol: "paperplane.fill", isBusy: isBusy, tint: TriageTheme.background)
                }
                .buttonStyle(AiDecisionButtonStyle(isProminent: true))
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
        .buttonStyle(AiDecisionButtonStyle())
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
                .tint(TriageTheme.positive)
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
                        TextField(L("Comma-separated values"), text: multiTextBinding(approvalID: approvalID, field: field))
                            .aiFieldChrome()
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
                        field.type == "integer" ? L("Enter a whole number") : L("Enter a number"),
                        text: textBinding(approvalID: approvalID, field: field)
                    )
                    .aiFieldChrome(isInvalid: errorMessage != nil)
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
                            .aiFieldChrome()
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
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(
                    isSelected ? TriageTheme.text : TriageTheme.surface,
                    in: .rect(cornerRadius: 10, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(isSelected ? TriageTheme.text : TriageTheme.border, lineWidth: 1)
                )
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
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
    private static let transcriptEnd = "transcript-end"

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

    private var canSend: Bool {
        !trimmedDraft.isEmpty && !model.isSendingPrompt && !model.isResetting
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if incident.isTest { drillStrip }
                statusBar
                Divider().overlay(TriageTheme.border)
                transcript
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

    // MARK: Status

    /// Spans the full width above everything else, so a drill can't be mistaken for a real incident.
    private var drillStrip: some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Image(systemName: "flask.fill").imageScale(.small)
            Text(L("Test drill incident. AI responses stay isolated to this drill."))
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(TriageTheme.slate)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, TriageTheme.gutter)
        .padding(.vertical, 8)
        .background(TriageTheme.slate.opacity(0.12))
        .overlay(alignment: .bottom) { TriageTheme.border.frame(height: 1) }
        .accessibilityElement(children: .combine)
    }

    private var statusBar: some View {
        VStack(alignment: .leading, spacing: 4) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                    statusBadges
                    Spacer(minLength: 8)
                    sessionActions
                }
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 6) { statusBadges }.padding(.top, 8)
                    HStack(spacing: 6) { sessionActions }
                }
            }
            .frame(minHeight: 44)

            if let error = model.actionError {
                Notice(message: error, tint: TriageTheme.accentText).padding(.bottom, 8)
            }
        }
        .padding(.horizontal, TriageTheme.gutter)
        .padding(.vertical, 2)
        .background(TriageTheme.surface)
    }

    @ViewBuilder
    private var statusBadges: some View {
        sessionStatusBadge
        if model.permissionPolicy == .readOnly {
            Badge(text: L("Read-only"), symbol: "lock.fill", tint: TriageTheme.slate)
        }
    }

    @ViewBuilder
    private var sessionActions: some View {
        if model.isSessionRunning {
            Button {
                Task { await model.abort() }
            } label: {
                AiPillLabel(
                    title: L("Stop"), symbol: "stop.fill", tint: TriageTheme.accentText,
                    fill: TriageTheme.accentWash, border: TriageTheme.accentBorder
                )
            }
            .buttonStyle(.plain)
            .disabled(model.isAborting || model.isResetting)
        }
        if model.session != nil || !model.messages.isEmpty {
            Button {
                confirmsReset = true
            } label: {
                AiPillLabel(title: L("Reset"), symbol: "arrow.counterclockwise")
            }
            .buttonStyle(.plain)
            .disabled(model.isResetting)
        }
    }

    @ViewBuilder
    private var sessionStatusBadge: some View {
        let status = model.session?.status ?? .idle
        switch status {
        case .running:
            HStack(spacing: 6) {
                PulsingDot(color: TriageTheme.caution, isActive: true)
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

    // MARK: Transcript

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if !model.messages.isEmpty || !model.streamingText.isEmpty {
                        LazyVStack(alignment: .leading, spacing: 20) {
                            ForEach(model.messages) { message in
                                messageRow(message).id(message.id)
                            }
                            if !model.streamingText.isEmpty {
                                assistantRow(model.streamingText, isStreaming: true)
                            }
                        }
                    } else if model.activePendingApprovals.isEmpty, !isThinking {
                        emptyPromptState
                    }
                    if isThinking {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text(L("Thinking…"))
                                .font(.subheadline)
                                .foregroundStyle(TriageTheme.textSecondary)
                        }
                    }
                    // Part of the conversation, so a long form scrolls instead of being cut off by the keyboard.
                    // Kept out of the lazy stack to preserve half-written answers.
                    IncidentAiApprovalsBanner(model: model)
                }
                .padding(TriageTheme.gutter)
                Color.clear.frame(height: 1).id(Self.transcriptEnd)
            }
            #if os(iOS)
            .scrollDismissesKeyboard(.interactively)
            #endif
            .onAppear { proxy.scrollTo(Self.transcriptEnd, anchor: .bottom) }
            .onChange(of: model.messages.count) { _, _ in scrollToEnd(proxy) }
            .onChange(of: model.activePendingApprovals.count) { old, new in
                if new > old { scrollToEnd(proxy) }
            }
            .onChange(of: model.streamingText) { _, newValue in
                guard !newValue.isEmpty else { return }
                proxy.scrollTo(Self.transcriptEnd, anchor: .bottom)
            }
        }
    }

    private var isThinking: Bool {
        model.streamingText.isEmpty && (model.isSendingPrompt || model.session?.status == .running)
    }

    private func scrollToEnd(_ proxy: ScrollViewProxy) {
        withAnimation(.snappy(duration: 0.2)) { proxy.scrollTo(Self.transcriptEnd, anchor: .bottom) }
    }

    private var emptyPromptState: some View {
        VStack(spacing: 8) {
            Image(systemName: "sparkles")
                .font(.title3.weight(.semibold))
                .foregroundStyle(TriageTheme.accentText)
                .frame(width: 48, height: 48)
                .background(TriageTheme.accentWash, in: .circle)
                .overlay(Circle().strokeBorder(TriageTheme.accentBorder, lineWidth: 1))
                .padding(.bottom, 4)
                .accessibilityHidden(true)
            Text(L("Ask Copilot about this incident"))
                .font(.headline)
                .foregroundStyle(TriageTheme.text)
            Text(L("Summarize signals, explore likely causes, or ask what to check next."))
                .font(.subheadline)
                .foregroundStyle(TriageTheme.textSecondary)
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
        .padding(.horizontal, 16)
    }

    @ViewBuilder
    private func messageRow(_ message: OpenCodeMessage) -> some View {
        if message.role.lowercased() == "user" {
            userBubble(message.text)
        } else {
            assistantRow(message.text)
        }
    }

    private func userBubble(_ text: String) -> some View {
        HStack(spacing: 0) {
            Spacer(minLength: 48)
            Text(text)
                .font(.subheadline)
                .foregroundStyle(TriageTheme.text)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(TriageTheme.surfaceRaised, in: .rect(cornerRadius: 18, style: .continuous))
                .accessibilityLabel("\(L("You")): \(text)")
        }
    }

    /// Answers read like a document: full width, no box around them.
    private func assistantRow(_ text: String, isStreaming: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if isStreaming {
                    PulsingDot(color: TriageTheme.accentText, isActive: true)
                } else {
                    Image(systemName: "sparkles").foregroundStyle(TriageTheme.accentText).accessibilityHidden(true)
                }
                Text(L("Assistant")).foregroundStyle(TriageTheme.textSecondary)
            }
            .font(.caption.weight(.semibold))
            AiMarkdownText(markdown: text)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: Composer

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 4) {
            TextField(L("Ask Copilot…"), text: $draft, axis: .vertical)
                .textFieldStyle(.plain)
                .font(.subheadline)
                .lineLimit(1...5)
                .padding(.leading, 16)
                .padding(.vertical, 12)
                .frame(minHeight: 44)

            Button {
                let text = trimmedDraft
                guard !text.isEmpty else { return }
                Task {
                    if await model.sendPrompt(text) {
                        draft = ""
                    }
                }
            } label: {
                ZStack {
                    if model.isSendingPrompt {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.up")
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(canSend ? TriageTheme.background : TriageTheme.textSecondary)
                    }
                }
                .frame(width: 34, height: 34)
                .background(canSend ? TriageTheme.text : TriageTheme.surfaceRaised, in: .circle)
                .frame(width: 44, height: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .accessibilityLabel(L("Send"))
        }
        .background(TriageTheme.surface, in: .rect(cornerRadius: 22, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(TriageTheme.border, lineWidth: 1))
        .padding(.horizontal, TriageTheme.gutter)
        .padding(.vertical, 10)
        .background(TriageTheme.background)
        .overlay(alignment: .top) { TriageTheme.border.frame(height: 1) }
    }
}

// MARK: - Markdown

/// The Markdown that briefs and answers use, reduced to what a phone can show at a glance.
enum AiMarkdownBlock: Equatable {
    /// A heading, or a bold lead-in such as `**Summary:**`, which briefs use as one.
    case heading(String, isTitle: Bool)
    case paragraph(String)
    case item(marker: String, text: String, level: Int)
    case quote(String)
    case code(String)
    case divider

    static func parse(_ markdown: String) -> [AiMarkdownBlock] {
        var blocks: [AiMarkdownBlock] = []
        /// Whether the next plain line continues the block above it.
        var isOpen = false
        var fence: (marker: String, lines: [String])?

        for line in markdown.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n") {
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if let open = fence {
                if trimmed == open.marker {
                    blocks.append(.code(open.lines.joined(separator: "\n")))
                    fence = nil
                } else {
                    fence?.lines.append(line)
                }
                continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                fence = (String(trimmed.prefix(3)), [])
                isOpen = false
            } else if trimmed.isEmpty {
                isOpen = false
            } else if trimmed.hasPrefix("|") {
                // Tables keep their columns aligned as text.
                if isOpen, case .code(let table) = blocks.last {
                    blocks[blocks.count - 1] = .code(table + "\n" + trimmed)
                } else {
                    blocks.append(.code(trimmed))
                }
                isOpen = true
            } else if trimmed.wholeMatch(of: /(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}/) != nil {
                blocks.append(.divider)
                isOpen = false
            } else if let match = trimmed.wholeMatch(of: /(#{1,6})\s+(.+?)\s*#*/) {
                blocks.append(.heading(plainHeading(String(match.2)), isTitle: match.1.count == 1))
                isOpen = false
            } else if let match = line.wholeMatch(of: /(\s*)([-*+•]|\d{1,3}[.)])\s+(.+)/) {
                let indent = match.1.reduce(0) { $0 + ($1 == "\t" ? 4 : 1) }
                let marker = match.2.first?.isNumber == true ? "\(match.2.dropLast())." : "•"
                blocks.append(.item(marker: marker, text: String(match.3), level: min(indent / 2, 3)))
                isOpen = true
            } else if trimmed.hasPrefix(">") {
                let text = trimmed.drop { $0 == ">" || $0 == " " }
                if isOpen, case .quote(let previous) = blocks.last {
                    blocks[blocks.count - 1] = .quote(previous + "\n" + text)
                } else {
                    blocks.append(.quote(String(text)))
                }
                isOpen = true
            } else if let lead = leadIn(trimmed) {
                blocks.append(.heading(lead.label, isTitle: false))
                if !lead.rest.isEmpty { blocks.append(.paragraph(lead.rest)) }
                isOpen = !lead.rest.isEmpty
            } else {
                switch isOpen ? blocks.last : nil {
                case .paragraph(let previous): blocks[blocks.count - 1] = .paragraph(previous + "\n" + trimmed)
                case .quote(let previous): blocks[blocks.count - 1] = .quote(previous + "\n" + trimmed)
                case .item(let marker, let previous, let level):
                    blocks[blocks.count - 1] = .item(marker: marker, text: previous + "\n" + trimmed, level: level)
                default: blocks.append(.paragraph(trimmed))
                }
                isOpen = true
            }
        }
        // A fence stays open while an answer is still streaming in.
        if let fence, !fence.lines.isEmpty { blocks.append(.code(fence.lines.joined(separator: "\n"))) }
        return blocks
    }

    /// Splits `**Label:** text` and `**Label**: text`; a line that is only bold counts as a label too.
    private static func leadIn(_ line: String) -> (label: String, rest: String)? {
        guard let match = line.wholeMatch(of: /\*\*([^*]{1,48})\*\*(:?)\s*(.*)/) else { return nil }
        var label = match.1.trimmingCharacters(in: .whitespaces)
        let rest = String(match.3)
        guard label.hasSuffix(":") || !match.2.isEmpty || rest.isEmpty else { return nil }
        if label.hasSuffix(":") { label.removeLast() }
        return label.isEmpty ? nil : (label, rest)
    }

    private static func plainHeading(_ text: String) -> String {
        guard let lead = leadIn(text), lead.rest.isEmpty else { return text }
        return lead.label
    }

    /// Inline Markdown as styled text, or the text as it is when it can't be parsed.
    static func inline(_ markdown: String) -> AttributedString {
        guard var text = try? AttributedString(
            markdown: markdown, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) else {
            return AttributedString(markdown)
        }
        for run in text.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                text[run.range].font = .footnote.monospaced()
                text[run.range].backgroundColor = TriageTheme.surfaceRaised
            }
            // The text comes from a model that reads untrusted alerts: only web links may be opened.
            if let scheme = run.link?.scheme?.lowercased(), scheme == "https" || scheme == "http" { continue }
            if run.link != nil { text[run.range].link = nil }
        }
        return text
    }
}

private struct AiMarkdownText: View {
    let markdown: String

    var body: some View {
        let blocks = AiMarkdownBlock.parse(markdown)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                view(block).padding(.top, index == 0 ? 0 : Self.gap(from: blocks[index - 1], to: block))
            }
        }
        .font(.subheadline)
        .foregroundStyle(TriageTheme.text)
        .tint(TriageTheme.accentText)
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }

    /// Headings sit close to what they introduce, and sections stand apart.
    private static func gap(from previous: AiMarkdownBlock, to next: AiMarkdownBlock) -> CGFloat {
        switch (previous, next) {
        case (.heading, _): 4
        case (_, .heading): 12
        case (.item, .item): 5
        default: 8
        }
    }

    @ViewBuilder
    private func view(_ block: AiMarkdownBlock) -> some View {
        switch block {
        case .heading(let text, let isTitle):
            inline(text)
                .font(isTitle ? .subheadline.weight(.semibold) : .caption.weight(.semibold))
                .foregroundStyle(isTitle ? TriageTheme.text : TriageTheme.textSecondary)
                .accessibilityAddTraits(.isHeader)
        case .paragraph(let text):
            inline(text)
        case .item(let marker, let text, let level):
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Text(verbatim: marker)
                    .monospacedDigit()
                    .foregroundStyle(TriageTheme.textSecondary)
                    .fixedSize()
                inline(text)
            }
            .padding(.leading, CGFloat(level) * 14)
            .accessibilityElement(children: .combine)
        case .quote(let text):
            inline(text)
                .foregroundStyle(TriageTheme.textSecondary)
                .padding(.leading, 11)
                .overlay(alignment: .leading) { Capsule().fill(TriageTheme.border).frame(width: 3) }
        case .code(let text):
            let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(verbatim: text).font(.caption.monospaced()).fixedSize().padding(10)
            }
            .background(TriageTheme.surfaceRaised.opacity(0.6), in: shape)
            .clipShape(shape)
            .overlay(shape.strokeBorder(TriageTheme.border, lineWidth: 1))
        case .divider:
            Divider().overlay(TriageTheme.border)
        }
    }

    private func inline(_ text: String) -> some View {
        Text(AiMarkdownBlock.inline(text)).fixedSize(horizontal: false, vertical: true)
    }
}
