#if canImport(Charts)
import Charts
#endif
import SwiftUI
import TriageKit
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// Native Alertmanager PromQL metric card with Swift Charts visualization and tabular inspection.
public struct PromqlCardView: View {
    private enum DisplayMode: String, CaseIterable, Identifiable {
        case chart
        case table
        var id: String { rawValue }
    }

    private struct TableRow: Identifiable {
        let id: String
        let label: String
        let metric: [String: String]
        let matchedIncident: Bool
        let matchScore: Int
        let value: Double
    }

    private let incident: Incident
    private let api: TriageAPIClient

    @ViewState private var range: PromqlRange = .h1
    @ViewState private var mode: DisplayMode = .chart
    @ViewState private var response: PromqlIncidentResponse?
    @ViewState private var isLoading = true
    @ViewState private var loadError: String?
    @ViewState private var reloadToken = 0
    @ViewState private var showsQuery = false
    @ViewState private var didCopy = false

    private struct LoadKey: Equatable {
        let incidentID: String
        let status: String
        let closedAtMs: Int64?
        let generatorURL: String?
        let promql: String?
        let expr: String?
        let range: PromqlRange
        let reloadToken: Int
    }

    private var loadKey: LoadKey {
        LoadKey(
            incidentID: incident.id,
            status: incident.status.rawValue,
            closedAtMs: incident.closedAtMs,
            generatorURL: incident.attributes["generator_url"],
            promql: incident.attributes["promql"],
            expr: incident.attributes["expr"],
            range: range,
            reloadToken: reloadToken
        )
    }

    public init(incident: Incident, api: TriageAPIClient) {
        self.incident = incident
        self.api = api
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let response {
                if !response.configured {
                    unconfiguredView(response)
                } else {
                    configuredView(response)
                }
            } else if isLoading {
                loadingView
            } else if let loadError {
                errorView(loadError)
            } else {
                loadingView
            }
        }
        .task(id: loadKey) {
            await loadAndPoll()
        }
        .task(id: didCopy) {
            guard didCopy else { return }
            try? await Task.sleep(for: .seconds(1.6))
            if !Task.isCancelled { didCopy = false }
        }
    }

    // MARK: - States

    @ViewBuilder
    private func unconfiguredView(_ response: PromqlIncidentResponse) -> some View {
        let expr = response.expr.trimmingCharacters(in: .whitespacesAndNewlines)
        if !expr.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                SectionTitle(L("Metric"))
                Card(padding: 14) {
                    expressionBlock(expr: expr, generatorURL: response.safeGeneratorURL)
                }
            }
        } else {
            EmptyView()
        }
    }

    private var loadingView: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("Metric"))
            Card {
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small)
                    Spacer()
                }
                .frame(height: 120)
            }
        }
    }

    private func errorView(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(L("Metric"))
            Card(padding: 14) {
                VStack(alignment: .leading, spacing: 10) {
                    Notice(message: message)
                    Button(L("Try Again")) { reloadToken += 1 }
                        .buttonStyle(.triageSecondary)
                }
            }
        }
    }

    private func configuredView(_ response: PromqlIncidentResponse) -> some View {
        let headlineSeries = sortedSeries(response.series).first
        let isHistoric = response.windowMode == "frozen"
        let isShowingDifferentRange = response.range != range.rawValue

        return VStack(alignment: .leading, spacing: 10) {
            headerBar

            Card(padding: 14) {
                VStack(alignment: .leading, spacing: 14) {
                    summaryRow(headlineSeries: headlineSeries, isHistoric: isHistoric)
                    rangePills(displayedRange: response.range, hasRangeMismatch: isShowingDifferentRange)

                    if let loadError {
                        let message = isShowingDifferentRange
                            ? L("\(loadError) Showing \(response.range) data instead.")
                            : loadError
                        Notice(message: message)
                    } else if !response.error.isEmpty {
                        Notice(message: response.error)
                    }

                    Group {
                        switch mode {
                        case .chart:
                            #if canImport(Charts)
                            chartContent(response)
                            #else
                            tableContent(response)
                            #endif
                        case .table:
                            tableContent(response)
                        }
                    }
                    .opacity(isLoading ? 0.65 : 1)
                    .animation(.easeInOut(duration: 0.15), value: isLoading)

                    if !response.expr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Divider().overlay(TriageTheme.border.opacity(0.8))
                        queryDisclosure(expr: response.expr, generatorURL: response.safeGeneratorURL)
                    }
                }
            }
        }
    }

    // MARK: - Header & Controls

    private var headerBar: some View {
        HStack(spacing: 10) {
            SectionTitle(L("Metric"))

            Picker(L("Display mode"), selection: $mode) {
                Text(L("Chart")).tag(DisplayMode.chart)
                Text(L("Table")).tag(DisplayMode.table)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(maxWidth: 152)

            Button {
                reloadToken += 1
            } label: {
                ZStack {
                    Image(systemName: "arrow.clockwise")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(TriageTheme.textSecondary)
                        .opacity(isLoading ? 0 : 1)
                    if isLoading {
                        ProgressView().controlSize(.mini)
                    }
                }
                .frame(width: 28, height: 28)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(isLoading)
            .accessibilityLabel(L("Refresh metric"))
        }
    }

    private func summaryRow(headlineSeries: PromqlSeries?, isHistoric: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            if let series = headlineSeries,
               let latest = series.latestValue ?? series.points.last(where: { $0.value.isFinite })?.value {
                Text(PromqlFormatting.formatValue(latest))
                    .font(.title2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(series.matchedIncident ? TriageTheme.accentText : TriageTheme.text)
                    .contentTransition(.numericText())
            } else {
                Text("—")
                    .font(.title2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(TriageTheme.textSecondary)
            }

            if let series = headlineSeries {
                Text(series.displayLabel)
                    .font(.caption)
                    .foregroundStyle(TriageTheme.textSecondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer(minLength: 4)

            if isHistoric {
                Text(L("Alert window"))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(TriageTheme.textSecondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(TriageTheme.surfaceRaised, in: .capsule)
            }
        }
    }

    private func rangePills(displayedRange: String, hasRangeMismatch: Bool) -> some View {
        HStack(spacing: 6) {
            ForEach(PromqlRange.allCases) { item in
                let isDisplayed = item.rawValue == displayedRange
                let isRequested = item == range
                let isFailedSelection = hasRangeMismatch && isRequested && loadError != nil
                let isPendingSelection = hasRangeMismatch && isRequested && loadError == nil

                Button {
                    if item == range {
                        if loadError != nil { reloadToken += 1 }
                    } else {
                        range = item
                    }
                } label: {
                    Text(item.label)
                        .font(.caption.weight(isDisplayed ? .semibold : .medium).monospacedDigit())
                        .foregroundStyle(
                            isFailedSelection
                                ? TriageTheme.accentText
                                : (isDisplayed ? TriageTheme.text : TriageTheme.textSecondary)
                        )
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(
                            isDisplayed ? TriageTheme.surfaceRaised : Color.clear,
                            in: .rect(cornerRadius: 8, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(
                                    isFailedSelection
                                        ? TriageTheme.accent.opacity(0.65)
                                        : (isDisplayed || isPendingSelection ? TriageTheme.border : Color.clear),
                                    style: StrokeStyle(
                                        lineWidth: 1,
                                        dash: (isFailedSelection || isPendingSelection) ? [3, 2] : []
                                    )
                                )
                        )
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isDisplayed ? .isSelected : [])
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L("Time range"))
    }

    // MARK: - Chart Mode

    #if canImport(Charts)
    private struct ChartSegment: Identifiable {
        let id: String
        let seriesID: String
        let matchedIncident: Bool
        let points: [PromqlPoint]
    }

    @ViewBuilder
    private func chartContent(_ response: PromqlIncidentResponse) -> some View {
        let segments = buildSegments(from: response.series, stepSec: response.stepSec)
        let sorted = sortedSeries(response.series)

        if segments.isEmpty {
            emptyState
        } else {
            VStack(alignment: .leading, spacing: 12) {
                Chart {
                    // Paint secondary series first so the matched series stays crisp on top.
                    ForEach(segments.filter { !$0.matchedIncident }) { segment in
                        segmentMarks(segment)
                    }
                    ForEach(segments.filter(\.matchedIncident)) { segment in
                        segmentMarks(segment)
                    }

                    if let openedAt = response.openedAt, isWithinWindow(openedAt, response: response) {
                        RuleMark(x: .value("Opened", openedAt))
                            .foregroundStyle(TriageTheme.accentText.opacity(0.65))
                            .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 3]))
                            .annotation(
                                position: .top,
                                alignment: .leading,
                                spacing: 3,
                                overflowResolution: .init(x: .fit(to: .chart), y: .fit(to: .chart))
                            ) {
                                Text(L("Opened"))
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(TriageTheme.accentText)
                            }
                    }

                    if let resolvedAt = response.resolvedAt, isWithinWindow(resolvedAt, response: response) {
                        RuleMark(x: .value("Resolved", resolvedAt))
                            .foregroundStyle(TriageTheme.positive.opacity(0.75))
                            .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 3]))
                            .annotation(
                                position: .top,
                                alignment: .trailing,
                                spacing: 3,
                                overflowResolution: .init(x: .fit(to: .chart), y: .fit(to: .chart))
                            ) {
                                Text(L("Resolved [event]"))
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(TriageTheme.positive)
                            }
                    }
                }
                .chartLegend(.hidden)
                .chartXScale(domain: xDomain(response))
                .chartYAxis {
                    AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { value in
                        AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5, dash: [3, 3]))
                            .foregroundStyle(TriageTheme.border.opacity(0.7))
                        AxisValueLabel {
                            if let num = value.as(Double.self) {
                                Text(PromqlFormatting.formatValue(num))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(TriageTheme.textSecondary)
                            }
                        }
                    }
                }
                .chartXAxis {
                    AxisMarks(values: .automatic(desiredCount: 4)) { value in
                        AxisValueLabel {
                            if let date = value.as(Date.self) {
                                Text(date.formatted(axisTimeFormat(for: response)))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(TriageTheme.textSecondary)
                            }
                        }
                    }
                }
                .frame(height: 196)
                .accessibilityLabel(L("Metric chart, \(response.series.count) series"))

                seriesSummaryList(sorted, truncatedSeries: response.truncatedSeries)
            }
        }
    }

    @ChartContentBuilder
    private func segmentMarks(_ segment: ChartSegment) -> some ChartContent {
        let color = segment.matchedIncident ? TriageTheme.accent : TriageTheme.slate.opacity(0.45)
        if segment.points.count == 1, let only = segment.points.first {
            PointMark(
                x: .value("Time", only.date),
                y: .value("Value", only.value)
            )
            .symbolSize(segment.matchedIncident ? 28 : 14)
            .foregroundStyle(color)
        } else {
            ForEach(segment.points, id: \.tsMs) { point in
                LineMark(
                    x: .value("Time", point.date),
                    y: .value("Value", point.value),
                    series: .value("Segment", segment.id)
                )
                .interpolationMethod(.linear)
                .lineStyle(
                    StrokeStyle(
                        lineWidth: segment.matchedIncident ? 2.2 : 1.25,
                        lineCap: .round,
                        lineJoin: .round
                    )
                )
                .foregroundStyle(color)
            }
        }
    }

    private func buildSegments(from seriesList: [PromqlSeries], stepSec: Int) -> [ChartSegment] {
        var result: [ChartSegment] = []
        for series in seriesList {
            for (index, segmentPoints) in series.segments(stepSec: stepSec).enumerated() where !segmentPoints.isEmpty {
                result.append(
                    ChartSegment(
                        id: "\(series.id)-seg-\(index)",
                        seriesID: series.id,
                        matchedIncident: series.matchedIncident,
                        points: segmentPoints
                    )
                )
            }
        }
        return result
    }

    private func xDomain(_ response: PromqlIncidentResponse) -> ClosedRange<Date> {
        if response.endMs > response.startMs {
            return response.startDate...response.endDate
        }
        let dates = response.series.flatMap(\.points).map(\.date)
        if let minDate = dates.min(), let maxDate = dates.max(), maxDate > minDate {
            return minDate...maxDate
        }
        let now = Date()
        return now.addingTimeInterval(-3600)...now
    }

    private func isWithinWindow(_ date: Date, response: PromqlIncidentResponse) -> Bool {
        let domain = xDomain(response)
        return domain.contains(date)
    }

    private func axisTimeFormat(for response: PromqlIncidentResponse) -> Date.FormatStyle {
        let spanSec = response.endMs > response.startMs ? Double(response.endMs - response.startMs) / 1000.0 : 3600
        if spanSec > 36 * 3600 {
            return .dateTime.month(.abbreviated).day().hour(.twoDigits(amPM: .omitted)).minute(.twoDigits)
        }
        return .dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits)
    }
    #endif

    private func seriesSummaryList(_ sorted: [PromqlSeries], truncatedSeries: Int) -> some View {
        let visible = Array(sorted.prefix(5))
        let hidden = max(sorted.count - visible.count, 0) + max(truncatedSeries, 0)

        return VStack(alignment: .leading, spacing: 6) {
            ForEach(visible) { series in
                HStack(spacing: 8) {
                    Circle()
                        .fill(series.matchedIncident ? TriageTheme.accent : TriageTheme.slate.opacity(0.5))
                        .frame(width: 7, height: 7)

                    Text(series.displayLabel)
                        .font(.caption.weight(series.matchedIncident ? .semibold : .regular))
                        .foregroundStyle(series.matchedIncident ? TriageTheme.text : TriageTheme.textSecondary)
                        .lineLimit(1)
                        .truncationMode(.middle)

                    if series.matchedIncident {
                        Text(L("Matched"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(TriageTheme.accentText)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(TriageTheme.accentWash, in: .capsule)
                    }

                    Spacer(minLength: 6)

                    Text(
                        (series.latestValue ?? series.points.last(where: { $0.value.isFinite })?.value)
                            .map(PromqlFormatting.formatValue) ?? "—"
                    )
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .foregroundStyle(series.matchedIncident ? TriageTheme.text : TriageTheme.textSecondary)
                }
            }

            if hidden > 0 {
                Text(L("+\(hidden) more"))
                    .font(.caption2)
                    .foregroundStyle(TriageTheme.textSecondary)
                    .padding(.top, 2)
            }
        }
    }

    // MARK: - Table Mode

    @ViewBuilder
    private func tableContent(_ response: PromqlIncidentResponse) -> some View {
        let rows = buildTableRows(response)
        if rows.isEmpty {
            emptyState
        } else {
            VStack(spacing: 0) {
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                    if index > 0 {
                        Divider().overlay(TriageTheme.border.opacity(0.7))
                    }
                    HStack(alignment: .center, spacing: 10) {
                        RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                            .fill(row.matchedIncident ? TriageTheme.accent : Color.clear)
                            .frame(width: 3)
                            .padding(.vertical, 4)

                        VStack(alignment: .leading, spacing: 4) {
                            Text(row.label)
                                .font(.subheadline.weight(row.matchedIncident ? .semibold : .regular))
                                .foregroundStyle(TriageTheme.text)
                                .lineLimit(2)

                            let pills = metricPills(row.metric)
                            if !pills.isEmpty {
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 4) {
                                        ForEach(pills, id: \.self) { pill in
                                            Text(pill)
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(TriageTheme.textSecondary)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(TriageTheme.surfaceRaised, in: .rect(cornerRadius: 5, style: .continuous))
                                        }
                                    }
                                }
                            }
                        }

                        Spacer(minLength: 8)

                        Text(PromqlFormatting.formatValue(row.value))
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                            .foregroundStyle(row.matchedIncident ? TriageTheme.accentText : TriageTheme.text)
                            .fixedSize()
                    }
                    .padding(.vertical, 8)
                }

                if response.truncatedSeries > 0 {
                    Divider().overlay(TriageTheme.border.opacity(0.7))
                    Text(L("+\(response.truncatedSeries) more"))
                        .font(.caption2)
                        .foregroundStyle(TriageTheme.textSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 8)
                }
            }
        }
    }

    private func buildTableRows(_ response: PromqlIncidentResponse) -> [TableRow] {
        let rows: [TableRow]
        if !response.instant.isEmpty {
            rows = response.instant.enumerated().map { index, row in
                TableRow(
                    id: "inst-\(index)-\(row.displayLabel)",
                    label: row.displayLabel,
                    metric: row.metric,
                    matchedIncident: row.matchedIncident,
                    matchScore: row.matchScore,
                    value: row.value
                )
            }
        } else {
            rows = response.series.compactMap { series in
                guard let value = series.latestValue ?? series.points.last(where: { $0.value.isFinite })?.value else {
                    return nil
                }
                return TableRow(
                    id: "ser-\(series.id)",
                    label: series.displayLabel,
                    metric: series.metric,
                    matchedIncident: series.matchedIncident,
                    matchScore: series.matchScore,
                    value: value
                )
            }
        }

        return rows.sorted { lhs, rhs in
            if lhs.matchedIncident != rhs.matchedIncident { return lhs.matchedIncident }
            if lhs.matchScore != rhs.matchScore { return lhs.matchScore > rhs.matchScore }
            if lhs.value != rhs.value { return lhs.value > rhs.value }
            return lhs.label < rhs.label
        }
    }

    private func metricPills(_ metric: [String: String]) -> [String] {
        metric
            .filter { $0.key != "__name__" && !$0.value.isEmpty }
            .sorted { $0.key < $1.key }
            .prefix(5)
            .map { "\($0.key)=\($0.value)" }
    }

    private var emptyState: some View {
        Text(L("No data points in this range."))
            .font(.subheadline)
            .foregroundStyle(TriageTheme.textSecondary)
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.vertical, 28)
    }

    // MARK: - Query Footer

    private func queryDisclosure(expr: String, generatorURL: URL?) -> some View {
        DisclosureGroup(isExpanded: $showsQuery) {
            expressionBlock(expr: expr, generatorURL: generatorURL)
                .padding(.top, 8)
        } label: {
            Text(L("PromQL query"))
                .font(.caption.weight(.medium))
                .foregroundStyle(TriageTheme.textSecondary)
        }
        .tint(TriageTheme.textSecondary)
    }

    private func expressionBlock(expr: String, generatorURL: URL?) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(expr)
                .font(.caption.monospaced())
                .foregroundStyle(TriageTheme.text)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(TriageTheme.surfaceRaised, in: .rect(cornerRadius: 10, style: .continuous))

            HStack(spacing: 12) {
                Button {
                    copyToPasteboard(expr)
                    didCopy = true
                } label: {
                    Label(didCopy ? L("Copied") : L("Copy"), systemImage: didCopy ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(didCopy ? TriageTheme.positive : TriageTheme.textSecondary)
                }
                .buttonStyle(.plain)

                if let generatorURL {
                    Link(destination: generatorURL) {
                        Label(L("Open in Prometheus"), systemImage: "arrow.up.right.square")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(TriageTheme.accentText)
                    }
                }

                Spacer(minLength: 0)
            }
        }
    }

    // MARK: - Helpers

    private func sortedSeries(_ series: [PromqlSeries]) -> [PromqlSeries] {
        series.sorted { lhs, rhs in
            if lhs.matchedIncident != rhs.matchedIncident { return lhs.matchedIncident }
            if lhs.matchScore != rhs.matchScore { return lhs.matchScore > rhs.matchScore }
            let lVal = lhs.latestValue ?? lhs.points.last?.value ?? -.infinity
            let rVal = rhs.latestValue ?? rhs.points.last?.value ?? -.infinity
            if lVal != rVal { return lVal > rVal }
            return lhs.displayLabel < rhs.displayLabel
        }
    }

    private func copyToPasteboard(_ text: String) {
        #if canImport(UIKit)
        UIPasteboard.general.string = text
        #elseif canImport(AppKit)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #endif
    }

    private func loadAndPoll() async {
        await load()
        while !Task.isCancelled,
              let current = response,
              current.configured,
              current.windowMode == "live" {
            do {
                try await Task.sleep(for: .seconds(30))
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            await load()
        }
    }

    private func load() async {
        isLoading = true
        loadError = nil
        defer {
            if !Task.isCancelled {
                isLoading = false
            }
        }

        do {
            let result = try await api.fetchIncidentPromql(incidentID: incident.id, range: range)
            guard !Task.isCancelled else { return }
            response = result
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            loadError = (error as? LocalizedError)?.errorDescription ?? L("Couldn’t load metric data.")
        }
    }
}
