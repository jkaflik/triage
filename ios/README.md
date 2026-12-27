# Triage iOS

Native SwiftUI iOS client for Triage.

## Planned Capabilities

- Direct APNs delivery (`time-sensitive` and Critical Alerts)
- Lock-screen notification actions (`Acknowledge`, `False Alarm`, `Silence`)
- Live Activities / Dynamic Island countdowns for active escalations
- Local-only authenticated live camera and snapshot viewing (zero media over APNs)

## Shared Package

`TriageKit` (`Package.swift`) holds the typed API client, SSE event stream, and domain models shared across the app target and extensions.

```sh
swift test
```
