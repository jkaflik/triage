import Foundation
import Testing
@testable import TriageKit

@Suite struct PromqlTests {
    static let sampleResponseJSON = #"""
    {
      "ok": true,
      "configured": true,
      "incident_id": "inc_123",
      "expr": "kube_daemonset_status_number_unavailable > 0",
      "generator_url": "https://prometheus.example.com/graph?g0.expr=kube_daemonset_status_number_unavailable+%3E+0",
      "range": "1h",
      "window_mode": "live",
      "start_ms": 1798418400000,
      "end_ms": 1798422000000,
      "step_sec": 30,
      "opened_at_ms": 1798421000000,
      "resolved_at_ms": null,
      "truncated_series": 2,
      "series": [
        {
          "id": "0",
          "label": "monitoring · otel-collector",
          "metric": { "namespace": "monitoring", "daemonset": "otel-collector" },
          "matched_incident": true,
          "match_score": 6,
          "latest_value": 3.0,
          "latest_at_ms": 1798422000000,
          "points": [
            { "ts_ms": 1798421000000, "value": 2.0 },
            { "ts_ms": 1798421030000, "value": 3.0 }
          ]
        }
      ],
      "instant": [
        {
          "label": "monitoring · otel-collector",
          "metric": { "namespace": "monitoring", "daemonset": "otel-collector" },
          "matched_incident": true,
          "match_score": 6,
          "value": 3.0,
          "timestamp_ms": 1798422000000
        }
      ],
      "error": ""
    }
    """#

    @Test func decodesFullPromqlIncidentResponse() throws {
        let result: PromqlIncidentResponse = try decode(Self.sampleResponseJSON)
        #expect(result.ok == true)
        #expect(result.configured == true)
        #expect(result.incidentID == "inc_123")
        #expect(result.expr == "kube_daemonset_status_number_unavailable > 0")
        #expect(result.range == "1h")
        #expect(result.windowMode == "live")
        #expect(result.stepSec == 30)
        #expect(result.openedAtMs == 1_798_421_000_000)
        #expect(result.resolvedAtMs == nil)
        #expect(result.truncatedSeries == 2)
        #expect(result.series.count == 1)
        #expect(result.series[0].matchedIncident == true)
        #expect(result.series[0].matchScore == 6)
        #expect(result.series[0].latestValue == 3.0)
        #expect(result.series[0].points.count == 2)
        #expect(result.instant.count == 1)
        #expect(result.instant[0].value == 3.0)
        #expect(result.safeGeneratorURL?.host() == "prometheus.example.com")
    }

    @Test func decodesMinimalUnconfiguredResponseWithDefaults() throws {
        let result: PromqlIncidentResponse = try decode(#"{"ok":true,"configured":false,"expr":"up == 0"}"#)
        #expect(result.configured == false)
        #expect(result.expr == "up == 0")
        #expect(result.series.isEmpty)
        #expect(result.instant.isEmpty)
        #expect(result.stepSec == 30)
        #expect(result.safeGeneratorURL == nil)
    }

    @Test func rejectsUnsafeGeneratorURLSchemes() {
        #expect(PromqlFormatting.safeHTTPURL("javascript:alert(1)") == nil)
        #expect(PromqlFormatting.safeHTTPURL("data:text/html,hi") == nil)
        #expect(PromqlFormatting.safeHTTPURL("ftp://prometheus.example.com/graph") == nil)
        #expect(PromqlFormatting.safeHTTPURL("https://prometheus.example.com/graph?g0.expr=up") != nil)
        #expect(PromqlFormatting.safeHTTPURL("http://prometheus.example.com:9090/graph") != nil)
    }

    @Test func detectsHasPromqlTrigger() {
        func makeIncident(sourceType: String = "alertmanager", attributes: [String: String]) -> Incident {
            Incident(id: "inc_1", sourceType: sourceType, title: "Test", severity: .warning, attributes: attributes, createdAtMs: 0)
        }

        #expect(makeIncident(attributes: ["promql": "up == 0"]).hasPromqlTrigger)
        #expect(makeIncident(attributes: ["expr": "rate(errors_total[5m]) > 0"]).hasPromqlTrigger)
        #expect(makeIncident(attributes: ["generator_url": "https://prometheus.example.com/graph?g0.expr=up%20%3D%3D%200&g0.tab=1"]).hasPromqlTrigger)
        #expect(makeIncident(attributes: ["generator_url": "https://prometheus.example.com/graph?expr=cpu_usage"]).hasPromqlTrigger)
        #expect(makeIncident(attributes: ["generator_url": "https://prometheus.example.com/graph?g0.expr=   "]).hasPromqlTrigger == false)
        #expect(makeIncident(attributes: ["promql": "  "]).hasPromqlTrigger == false)
        #expect(makeIncident(attributes: ["alertname": "DiskFull"]).hasPromqlTrigger == false)
        #expect(makeIncident(sourceType: "frigate", attributes: ["promql": "up == 0"]).hasPromqlTrigger == false)
    }

    @Test func handlesMalformedGeneratorURLsSafely() {
        func makeIncident(generatorURL: String) -> Incident {
            Incident(id: "inc_1", sourceType: "alertmanager", title: "Test", severity: .warning, attributes: ["generator_url": generatorURL], createdAtMs: 0)
        }

        #expect(makeIncident(generatorURL: "https://[?").hasPromqlTrigger == false)
        #expect(makeIncident(generatorURL: "https://[?g0.expr=up").hasPromqlTrigger == true)
        #expect(makeIncident(generatorURL: "https://prometheus.example.com/graph?").hasPromqlTrigger == false)
        #expect(makeIncident(generatorURL: "https://[?#g0.expr=up").hasPromqlTrigger == false)
        #expect(makeIncident(generatorURL: "https://[::1:bad?expr=rate(up[5m])").hasPromqlTrigger == true)
        #expect(makeIncident(generatorURL: "https://bad host/graph?g0.expr=up").hasPromqlTrigger == true)
        #expect(makeIncident(generatorURL: "http://exa mple.com?").hasPromqlTrigger == false)
    }

    @Test func splitsSegmentsOnGapsAndFiltersNonFinitePoints() {
        let base: Int64 = 1_798_420_000_000
        let series = PromqlSeries(
            id: "0",
            label: "test",
            points: [
                PromqlPoint(tsMs: base + 30_000, value: 2),
                PromqlPoint(tsMs: base, value: 1),
                PromqlPoint(tsMs: base + 100_000, value: 3), // 70s gap <= max(30*2.5, 60) = 75s -> same segment
                PromqlPoint(tsMs: base + 180_000, value: 4), // 80s gap > 75s -> new segment
                PromqlPoint(tsMs: base + 210_000, value: .nan), // dropped
                PromqlPoint(tsMs: base + 290_000, value: 5), // 110s gap from 180s -> new single-point segment
            ]
        )

        let segments = series.segments(stepSec: 30)
        #expect(segments.count == 3)
        #expect(segments[0].map(\.value) == [1, 2, 3])
        #expect(segments[1].map(\.value) == [4])
        #expect(segments[2].map(\.value) == [5])

        // For stepSec 10, minimum threshold is 60s (max(25, 60) = 60).
        let shortStepSegments = series.segments(stepSec: 10)
        #expect(shortStepSegments.count == 4)
        #expect(shortStepSegments[0].map(\.value) == [1, 2])
        #expect(shortStepSegments[1].map(\.value) == [3])
        #expect(shortStepSegments[2].map(\.value) == [4])
        #expect(shortStepSegments[3].map(\.value) == [5])

        #expect(PromqlSeries(id: "empty", label: "empty").segments(stepSec: 30).isEmpty)
    }

    @Test func formatsValuesCleanly() {
        #expect(PromqlFormatting.formatValue(.nan) == "—")
        #expect(PromqlFormatting.formatValue(.infinity) == "—")
        #expect(PromqlFormatting.formatValue(-0.0) == "0")
        #expect(PromqlFormatting.formatValue(0) == "0")
        #expect(PromqlFormatting.formatValue(3.0) == "3")
        #expect(PromqlFormatting.formatValue(42.5) == "42.5")
        #expect(PromqlFormatting.formatValue(42.567) == "42.57")
        #expect(PromqlFormatting.formatValue(123.4) == "123.4")
        #expect(PromqlFormatting.formatValue(0.25) == "0.25")
        #expect(PromqlFormatting.formatValue(0.0045) == "0.0045")
        #expect(PromqlFormatting.formatValue(1_000) == "1K")
        #expect(PromqlFormatting.formatValue(1_500) == "1.5K")
        #expect(PromqlFormatting.formatValue(125_000) == "125K")
        #expect(PromqlFormatting.formatValue(2_500_000) == "2.5M")
        #expect(PromqlFormatting.formatValue(3_200_000_000) == "3.2B")
        #expect(PromqlFormatting.formatValue(-1_500) == "-1.5K")
    }

    @Test func fetchIncidentPromqlBuildsEscapedURLAndDecodes() async throws {
        let transport = MockTransport([.json(200, Self.sampleResponseJSON)])
        let api = try makeClient(transport)

        let result = try await api.fetchIncidentPromql(incidentID: "inc/123 ?", range: .h6)
        #expect(result.incidentID == "inc_123")
        #expect(result.series.count == 1)

        #expect(transport.requests.count == 1)
        let request = transport.requests[0]
        #expect(request.httpMethod == "GET")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token")
        #expect(request.url?.absoluteString == "https://triage.example.com/sources/alertmanager/incidents/inc%2F123%20%3F/promql?range=6h")
        #expect(request.value(forHTTPHeaderField: "Idempotency-Key") == nil)
    }
}
