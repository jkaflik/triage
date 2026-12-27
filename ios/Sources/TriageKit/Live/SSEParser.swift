import Foundation

public struct SSEFrame: Hashable, Sendable {
    public var event: String
    /// Last event id seen on the stream when this frame was dispatched.
    public var id: String
    public var data: String

    public init(event: String = "message", id: String = "", data: String) {
        self.event = event
        self.id = id
        self.data = data
    }
}

/// Incremental parser for `text/event-stream` following the WHATWG rules.
///
/// Feed it network chunks of any size: lines, CRLF pairs, and UTF-8 sequences may be split anywhere.
public struct SSEParser: Sendable {
    /// The event being received outgrew the limit. The parser is spent; reconnect with a new one.
    public struct EventTooLargeError: Error, Equatable { public init() {} }

    /// Far more than any incident takes, so a stream without line or event ends cannot exhaust memory.
    public static let maximumEventSize = 1024 * 1024

    /// Most recent `id:` value, replayed as `Last-Event-ID` when reconnecting.
    public private(set) var lastEventID: String
    /// Reconnect delay requested by the server through `retry:`.
    public private(set) var retryDelay: Duration?

    private var line: [UInt8] = []
    private var event = ""
    private var data: [String] = []
    /// Memory held by `data`, including the array element each line takes even when it is empty.
    private var dataSize = 0
    private var previousWasCR = false
    private var isFirstLine = true

    public init(lastEventID: String = "") { self.lastEventID = lastEventID }

    /// Throws ``EventTooLargeError`` once a single event exceeds ``maximumEventSize``.
    public mutating func feed(_ chunk: some Sequence<UInt8>) throws -> [SSEFrame] {
        var frames: [SSEFrame] = []
        for byte in chunk {
            switch byte {
            case 0x0A where previousWasCR: // second half of CRLF
                previousWasCR = false
            case 0x0A, 0x0D:
                previousWasCR = byte == 0x0D
                if let frame = endLine() { frames.append(frame) }
            default:
                previousWasCR = false
                guard line.count + dataSize < Self.maximumEventSize else { throw EventTooLargeError() }
                line.append(byte)
            }
        }
        return frames
    }

    public mutating func feed(_ text: String) throws -> [SSEFrame] { try feed(text.utf8) }

    private mutating func endLine() -> SSEFrame? {
        if isFirstLine {
            isFirstLine = false
            if line.starts(with: [0xEF, 0xBB, 0xBF]) { line.removeFirst(3) }
        }
        let text = String(decoding: line, as: UTF8.self)
        line.removeAll(keepingCapacity: true)

        if text.isEmpty { return dispatch() }
        if text.hasPrefix(":") { return nil }

        let field: Substring
        var value: Substring
        if let colon = text.firstIndex(of: ":") {
            field = text[..<colon]
            value = text[text.index(after: colon)...]
            if value.hasPrefix(" ") { value = value.dropFirst() }
        } else {
            field = text[...]
            value = ""
        }

        switch field {
        case "event": event = String(value)
        case "data":
            data.append(String(value))
            dataSize += value.utf8.count + MemoryLayout<String>.stride
        case "id" where !value.utf8.contains(0): lastEventID = String(value)
        case "retry":
            if !value.isEmpty, value.utf8.allSatisfy({ (0x30...0x39).contains($0) }), let ms = Int(value) {
                retryDelay = .milliseconds(ms)
            }
        default: break
        }
        return nil
    }

    private mutating func dispatch() -> SSEFrame? {
        defer {
            event = ""
            data.removeAll()
            dataSize = 0
        }
        guard !data.isEmpty else { return nil }
        return SSEFrame(event: event.isEmpty ? "message" : event, id: lastEventID, data: data.joined(separator: "\n"))
    }
}
