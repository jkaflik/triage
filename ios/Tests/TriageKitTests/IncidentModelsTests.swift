import Testing
@testable import TriageKit

@Test func incidentTerminalStates() {
    #expect(!IncidentState.new.isTerminal)
    #expect(!IncidentState.escalating.isTerminal)
    #expect(!IncidentState.acknowledged.isTerminal)
    #expect(IncidentState.falseAlarm.isTerminal)
    #expect(IncidentState.resolved.isTerminal)
}
