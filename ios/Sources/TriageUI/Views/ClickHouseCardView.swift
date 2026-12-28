import SwiftUI
import TriageKit
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// Native ClickHouse query result card for incidents raised by the ClickHouse source.
public struct ClickHouseCardView: View {
    private struct ResolvedColumn: Identifiable {
        let id: Int
        let name: String
        let type: String
        let width: CGFloat
        let isNumeric: Bool

        var stackAlignment: HorizontalAlignment { isNumeric ? .trailing : .leading }
        var frameAlignment: Alignment { isNumeric ? .trailing : .leading }
    }

    private let incident: Incident
    private let api: TriageAPIClient

    @ViewState private var response: ClickHouseIncidentContext?
    @ViewState private var isLoading = true
    @ViewState private var loadError: String?
    @ViewState private var reloadToken = 0
    @ViewState private var isRefreshingLive = false
    @ViewState private var liveRefreshGeneration = 0
    @ViewState private var showsQuery = false
    @ViewState private var didCopy = false

    private struct SnapshotLoadKey: Equatable {
        let incidentID: String
        let status: String
        let closedAtMs: Int64?
        let reloadToken: Int
    }

    private var snapshotLoadKey: SnapshotLoadKey {
        SnapshotLoadKey(
            incidentID: incident.id,
            status: incident.status.rawValue,
            closedAtMs: incident.closedAtMs,
            reloadToken: reloadToken
        )
    }

    private var isBusy: Bool { isLoading || isRefreshingLive }

    public init(incident: Incident, api: TriageAPIClient) {
        self.incident = incident
        self.api = api
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let response {
                configuredView(response)
            } else if isLoading {
                loadingView
            } else if let loadError {
                errorView(loadError)
            } else {
                loadingView
            }
        }
        .task(id: snapshotLoadKey) {
            await loadSnapshot()
        }
        .task(id: didCopy) {
            guard didCopy else { return }
            try? await Task.sleep(for: .seconds(1.6))
            if !Task.isCancelled { didCopy = false }
        }
    }

    // MARK: - States

    private var loadingView: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("ClickHouse"))
            Card(padding: 14) {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(alignment: .center, spacing: 8) {
                        SkeletonBar(width: 168, height: 15)
                        Spacer(minLength: 8)
                        SkeletonBar(width: 66, height: 20, cornerRadius: 10)
                    }
                    HStack(spacing: 6) {
                        SkeletonBar(width: 64, height: 18, cornerRadius: 9)
                        SkeletonBar(width: 72, height: 18, cornerRadius: 9)
                        SkeletonBar(width: 56, height: 18, cornerRadius: 9)
                    }
                    Divider().overlay(TriageTheme.border.opacity(0.7))
                    VStack(spacing: 0) {
                        HStack(spacing: 14) {
                            SkeletonBar(width: 72, height: 11)
                            SkeletonBar(width: 58, height: 11)
                            SkeletonBar(width: 80, height: 11)
                        }
                        .padding(.vertical, 8)
                        ForEach(0..<3, id: \.self) { _ in
                            Divider().overlay(TriageTheme.border.opacity(0.55))
                            HStack(spacing: 14) {
                                SkeletonBar(width: 72, height: 11)
                                SkeletonBar(width: 58, height: 11)
                                SkeletonBar(width: 80, height: 11)
                            }
                            .padding(.vertical, 8)
                        }
                    }
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(L("Loading query results"))
    }

    private func errorView(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("ClickHouse"))
            Card(padding: 14) {
                VStack(alignment: .leading, spacing: 10) {
                    Notice(message: message)
                    Button(L("Try Again")) { retry() }
                        .buttonStyle(.triageSecondary)
                }
            }
        }
    }

    private func configuredView(_ response: ClickHouseIncidentContext) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            headerBar
            Card(padding: 14) {
                VStack(alignment: .leading, spacing: 14) {
                    querySummary(response)

                    if let loadError {
                        VStack(alignment: .leading, spacing: 8) {
                            Notice(message: loadError)
                            Button(L("Try Again")) { retry() }
                                .buttonStyle(.triageSecondary)
                        }
                    } else if !response.error.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Notice(message: response.error)
                    }

                    resultContent(response)
                        .opacity(isBusy ? 0.65 : 1)
                        .animation(.easeInOut(duration: 0.15), value: isBusy)

                    if !response.sql.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Divider().overlay(TriageTheme.border.opacity(0.8))
                        queryDisclosure(sql: response.sql)
                    }
                }
            }
        }
    }

    // MARK: - Header & Summary

    private var headerBar: some View {
        let busy = isBusy
        return HStack(spacing: 10) {
            SectionTitle(L("ClickHouse"))

            Button {
                refreshLive()
            } label: {
                HStack(spacing: 5) {
                    ZStack {
                        Image(systemName: "arrow.clockwise")
                            .font(.caption.weight(.semibold))
                            .opacity(busy ? 0 : 1)
                        if busy {
                            ProgressView().controlSize(.mini)
                        }
                    }
                    Text(L("Refresh Live"))
                        .font(.caption.weight(.semibold))
                }
                .foregroundStyle(TriageTheme.textSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(TriageTheme.surface, in: .capsule)
                .overlay(Capsule().strokeBorder(TriageTheme.border, lineWidth: 1))
                .contentShape(.capsule)
            }
            .buttonStyle(.plain)
            .disabled(busy)
            .accessibilityLabel(L("Refresh Live"))
        }
    }

    private func querySummary(_ response: ClickHouseIncidentContext) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(queryTitle(response))
                    .font(.headline)
                    .foregroundStyle(TriageTheme.text)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 8)
                modePill(response.mode)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    let database = response.database.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !database.isEmpty {
                        metadataPill(symbol: "cylinder", text: database)
                            .accessibilityLabel(L("Database: \(database)"))
                    }
                    metadataPill(symbol: "tablecells", text: L("Rows: \(displayedRowCount(response))"))
                    metadataPill(symbol: "stopwatch", text: L("\(Int(response.durationMs)) ms"))
                }
            }
        }
    }

    private func queryTitle(_ response: ClickHouseIncidentContext) -> String {
        let name = response.queryName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty { return name }
        let id = response.queryID.trimmingCharacters(in: .whitespacesAndNewlines)
        if !id.isEmpty { return id }
        return L("ClickHouse query")
    }

    private func displayedRowCount(_ response: ClickHouseIncidentContext) -> Int {
        response.rowCount > 0 ? response.rowCount : response.rows.count
    }

    private func modePill(_ mode: ClickHouseContextMode) -> some View {
        let isLive = mode == .live
        let label = isLive ? L("Live [query]") : L("Snapshot [query]")
        return HStack(spacing: 5) {
            Circle()
                .fill(isLive ? TriageTheme.positive : TriageTheme.textSecondary)
                .frame(width: 6, height: 6)
            Text(label)
                .font(.caption2.weight(.semibold))
        }
        .foregroundStyle(isLive ? TriageTheme.positive : TriageTheme.textSecondary)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(isLive ? TriageTheme.positive.opacity(0.12) : TriageTheme.surfaceRaised, in: .capsule)
        .fixedSize()
        .accessibilityElement(children: .combine)
        .accessibilityLabel(label)
    }

    private func metadataPill(symbol: String, text: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: symbol)
                .font(.caption2.weight(.medium))
            Text(text)
                .font(.caption2.weight(.medium).monospacedDigit())
                .lineLimit(1)
        }
        .foregroundStyle(TriageTheme.textSecondary)
        .padding(.horizontal, 7)
        .padding(.vertical, 4)
        .background(TriageTheme.surfaceRaised, in: .capsule)
        .fixedSize()
    }

    // MARK: - Results

    @ViewBuilder
    private func resultContent(_ response: ClickHouseIncidentContext) -> some View {
        if response.hasRows {
            resultTable(response)
        } else {
            emptyState
        }
    }

    private func resultTable(_ response: ClickHouseIncidentContext) -> some View {
        let columns = resolvedColumns(response)

        return VStack(alignment: .leading, spacing: 8) {
            ScrollView(.horizontal, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 0) {
                    headerRow(columns)

                    Divider().overlay(TriageTheme.border.opacity(0.8))

                    ForEach(Array(response.rows.enumerated()), id: \.offset) { index, row in
                        if index > 0 {
                            Divider().overlay(TriageTheme.border.opacity(0.55))
                        }
                        dataRow(row, columns: columns)
                            .background(index.isMultiple(of: 2) ? Color.clear : TriageTheme.surfaceRaised.opacity(0.35))
                    }
                }
            }
            .background(TriageTheme.background.opacity(0.35))
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(TriageTheme.border.opacity(0.85), lineWidth: 1)
            )

            if response.truncated {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.circle")
                    Text(L("Results truncated"))
                }
                .font(.caption2)
                .foregroundStyle(TriageTheme.caution)
            }
        }
    }

    private func resolvedColumns(_ response: ClickHouseIncidentContext) -> [ResolvedColumn] {
        let rawColumns: [ClickHouseColumn]
        if response.columns.isEmpty {
            let count = response.rows.map(\.count).max() ?? 0
            rawColumns = (0..<count).map { ClickHouseColumn(name: "\($0 + 1)", type: "") }
        } else {
            rawColumns = response.columns
        }

        return rawColumns.enumerated().map { index, column in
            ResolvedColumn(
                id: index,
                name: column.name,
                type: column.type,
                width: columnWidth(index: index, column: column, rows: response.rows),
                isNumeric: isNumericType(column.type)
            )
        }
    }

    private func columnWidth(index: Int, column: ClickHouseColumn, rows: [[String]]) -> CGFloat {
        var maxCharacters = max(column.name.count, min(column.type.count, 18))
        for row in rows where index < row.count {
            maxCharacters = max(maxCharacters, min(row[index].count, 32))
        }
        let measured = CGFloat(min(maxCharacters, 32)) * 7.4 + 24
        return min(max(measured, 78), 264)
    }

    private func isNumericType(_ type: String) -> Bool {
        type.contains("Int") || type.contains("UInt") || type.contains("Float") || type.contains("Decimal")
    }

    private func headerRow(_ columns: [ResolvedColumn]) -> some View {
        HStack(alignment: .top, spacing: 0) {
            ForEach(columns) { column in
                VStack(alignment: column.stackAlignment, spacing: 2) {
                    Text(column.name.isEmpty ? "—" : column.name)
                        .font(.caption.weight(.semibold).monospaced())
                        .foregroundStyle(TriageTheme.text)
                        .lineLimit(1)
                    if !column.type.isEmpty {
                        Text(column.type)
                            .font(.caption2.monospaced())
                            .foregroundStyle(TriageTheme.textSecondary)
                            .lineLimit(1)
                    }
                }
                .frame(width: column.width - 20, alignment: column.frameAlignment)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
            }
        }
        .background(TriageTheme.surfaceRaised.opacity(0.7))
    }

    private func dataRow(_ row: [String], columns: [ResolvedColumn]) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            ForEach(columns) { column in
                let raw = column.id < row.count ? row[column.id] : ""
                let text = raw.isEmpty ? "—" : raw.replacingOccurrences(of: "\n", with: " ")
                Text(text)
                    .font(.caption.monospaced())
                    .foregroundStyle(raw.isEmpty ? TriageTheme.textSecondary : TriageTheme.text)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(width: column.width - 20, alignment: column.frameAlignment)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
            }
        }
    }

    private var emptyState: some View {
        VStack(spacing: 8) {
            Image(systemName: "tablecells")
                .font(.title3)
                .foregroundStyle(TriageTheme.textSecondary)
            Text(L("No rows returned"))
                .font(.subheadline)
                .foregroundStyle(TriageTheme.textSecondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 26)
        .background(TriageTheme.surfaceRaised.opacity(0.35), in: .rect(cornerRadius: 10, style: .continuous))
    }

    // MARK: - Query Footer

    private func queryDisclosure(sql: String) -> some View {
        DisclosureGroup(isExpanded: $showsQuery) {
            sqlBlock(sql)
                .padding(.top, 8)
        } label: {
            Text(L("SQL query"))
                .font(.caption.weight(.medium))
                .foregroundStyle(TriageTheme.textSecondary)
        }
        .tint(TriageTheme.textSecondary)
    }

    private func sqlBlock(_ sql: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(sql)
                .font(.caption.monospaced())
                .foregroundStyle(TriageTheme.text)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(TriageTheme.surfaceRaised, in: .rect(cornerRadius: 10, style: .continuous))

            HStack(spacing: 12) {
                Button {
                    copyToPasteboard(sql)
                    didCopy = true
                } label: {
                    Label(didCopy ? L("Copied") : L("Copy"), systemImage: didCopy ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(didCopy ? TriageTheme.positive : TriageTheme.textSecondary)
                }
                .buttonStyle(.plain)

                Spacer(minLength: 0)
            }
        }
    }

    // MARK: - Helpers

    private func refreshLive() {
        liveRefreshGeneration &+= 1
        let generation = liveRefreshGeneration
        let incidentID = incident.id
        isRefreshingLive = true
        loadError = nil

        Task {
            await loadLive(incidentID: incidentID, generation: generation)
        }
    }

    private func retry() {
        reloadToken += 1
    }

    private func copyToPasteboard(_ text: String) {
        #if canImport(UIKit)
        UIPasteboard.general.string = text
        #elseif canImport(AppKit)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #endif
    }

    private func loadSnapshot() async {
        liveRefreshGeneration &+= 1
        isRefreshingLive = false
        isLoading = true
        loadError = nil
        defer {
            if !Task.isCancelled {
                isLoading = false
            }
        }

        do {
            let result = try await api.fetchClickHouseContext(incidentID: incident.id, refresh: false)
            guard !Task.isCancelled else { return }
            response = result
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            loadError = (error as? LocalizedError)?.errorDescription ?? L("Couldn’t load query results.")
        }
    }

    private func loadLive(incidentID: String, generation: Int) async {
        defer {
            if generation == liveRefreshGeneration {
                isRefreshingLive = false
            }
        }

        do {
            let result = try await api.fetchClickHouseContext(incidentID: incidentID, refresh: true)
            guard !Task.isCancelled,
                  generation == liveRefreshGeneration,
                  incidentID == incident.id,
                  result.incidentID.isEmpty || result.incidentID == incidentID
            else { return }
            response = result
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled,
                  generation == liveRefreshGeneration,
                  incidentID == incident.id
            else { return }
            loadError = (error as? LocalizedError)?.errorDescription ?? L("Couldn’t load query results.")
        }
    }
}

private struct SkeletonBar: View {
    let width: CGFloat
    let height: CGFloat
    var cornerRadius: CGFloat?
    @ViewState private var isDimmed = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        RoundedRectangle(cornerRadius: cornerRadius ?? 5, style: .continuous)
            .fill(TriageTheme.surfaceRaised)
            .frame(width: width, height: height)
            .opacity(isDimmed ? 0.5 : 1)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) {
                    isDimmed = true
                }
            }
            .accessibilityHidden(true)
    }
}
