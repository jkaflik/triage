import CryptoKit
import Foundation
import Network
import Security
import Testing
@testable import TriageKit

/// Runs tests in one language, whatever the machine speaks.
struct LanguageTrait: SuiteTrait, TestTrait, TestScoping {
    let language: String

    func provideScope(for test: Test, testCase: Test.Case?, performing function: @Sendable () async throws -> Void) async throws {
        try await Localization.$override.withValue(language) { try await function() }
    }
}

extension Trait where Self == LanguageTrait {
    static func language(_ language: String) -> Self { LanguageTrait(language: language) }
}

/// Records requests and answers them from a scripted queue.
final class MockTransport: HTTPTransport, @unchecked Sendable {
    enum Reply {
        case json(Int, String)
        case body(Int, Data, contentType: String)
        case failure(URLError.Code)
        /// Streams the chunks, then ends normally or with an error.
        case stream(Int, [String], contentType: String = "text/event-stream", then: URLError.Code? = nil)
    }

    private let lock = NSLock()
    private var replies: [Reply]
    private var recorded: [URLRequest] = []
    private var policies: [RedirectPolicy] = []

    init(_ replies: [Reply]) { self.replies = replies }

    var requests: [URLRequest] { lock.withLock { recorded } }
    var redirects: [RedirectPolicy] { lock.withLock { policies } }

    private func next(_ request: URLRequest, _ redirects: RedirectPolicy) throws -> Reply {
        try lock.withLock {
            recorded.append(request)
            policies.append(redirects)
            guard !replies.isEmpty else { throw URLError(.unsupportedURL) }
            return replies.removeFirst()
        }
    }

    private func head(_ request: URLRequest, _ status: Int, _ type: String) -> HTTPURLResponse {
        HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": type])!
    }

    func data(for request: URLRequest, maximumBytes: Int, redirects: RedirectPolicy) async throws -> (Data, HTTPURLResponse) {
        switch try next(request, redirects) {
        case .json(let status, let text): return (Data(text.utf8), head(request, status, "application/json"))
        case .body(let status, let data, let type):
            guard data.count <= maximumBytes else { throw ResponseTooLargeError() }
            return (data, head(request, status, type))
        case .failure(let code): throw URLError(code)
        case .stream: throw URLError(.unsupportedURL)
        }
    }

    func stream(for request: URLRequest, redirects: RedirectPolicy) async throws -> HTTPStream {
        switch try next(request, redirects) {
        case .stream(let status, let chunks, let type, let ending):
            let (body, continuation) = HTTPStream.Body.makeStream()
            chunks.forEach { continuation.yield(.data(Data($0.utf8))) }
            continuation.finish(throwing: ending.map { URLError($0) })
            return HTTPStream(response: head(request, status, type), body: body)
        case .json(let status, let text):
            let (body, continuation) = HTTPStream.Body.makeStream()
            continuation.yield(.data(Data(text.utf8)))
            continuation.finish()
            return HTTPStream(response: head(request, status, "application/json"), body: body)
        case .failure(let code): throw URLError(code)
        case .body: throw URLError(.unsupportedURL)
        }
    }
}

func makeClient(
    _ transport: MockTransport, token: String? = "test-token", server: String = "https://triage.example.com"
) throws -> TriageAPIClient {
    TriageAPIClient(
        server: try ServerConfiguration(userInput: server), tokens: StaticTokenProvider(token),
        transport: transport, retry: .init(delays: [.zero, .zero])
    )
}

func decode<T: Decodable>(_ json: String, as type: T.Type = T.self) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

/// Responses captured from a running `triage-server`.
enum Fixtures {
    static let ackedIncident = #"{"id":"inc_1798392250822_9","source_type":"frigate","source_id":"simulator","correlation_key":"front-entrance","title":"Person detected","summary":"Unrecognized person at front entrance","severity":"Critical","status":"Acked","activity_state":"Live","requires_ack":true,"is_test":true,"dry_run":false,"time_scale":1,"escalation_path_id":"path-default","routing_rule_id":"rule-default","grace_until_ms":null,"attributes":{"camera":"front-entrance","zone":"porch"},"evidence_refs":[],"signal_count":1,"created_at_ms":1798392250822,"updated_at_ms":1798392253363,"last_signal_at_ms":1798392250822,"acked_at_ms":1798392253363,"acked_by":"responder","closed_at_ms":null,"closed_by":null}"#

    static let falseAlarm = #"{"incident":{"id":"inc_1798392353268_9","source_type":"frigate","source_id":"simulator","correlation_key":"front-entrance","title":"Person detected","summary":"","severity":"Critical","status":"FalseAlarm","activity_state":"Quiet","requires_ack":true,"is_test":true,"dry_run":false,"time_scale":1,"escalation_path_id":"path-default","routing_rule_id":"rule-default","grace_until_ms":null,"attributes":{},"evidence_refs":[],"signal_count":1,"created_at_ms":1798392353268,"updated_at_ms":1798392355849,"last_signal_at_ms":1798392353268,"acked_at_ms":1798392355815,"acked_by":"responder","closed_at_ms":1798392355849,"closed_by":"responder"},"cancels_dispatched":1}"#

    static let detail = #"{"incident":\#(ackedIncident.replacingOccurrences(of: #""Acked""#, with: #""New""#)),"escalation_run":{"id":"run_1798392250822_10","incident_id":"inc_1798392250822_9","escalation_path_id":"path-default","status":"Active","current_step_index":2,"next_step_due_at_ms":1798392430822,"started_at_ms":1798392250822,"updated_at_ms":1798392252155},"delivery_attempts":[{"id":"del_1798392250822_13","incident_id":"inc_1798392250822_9","escalation_run_id":"run_1798392250822_10","step_index":0,"channel":"IosPush","contact_id":"owner","destination":"device-1","template_id":"tpl-push","cancel_template_id":null,"is_cancel":false,"status":"Sent","rendered_text":"Person detected. Open Triage to respond.","error_message":"","created_at_ms":1798392250822},{"id":"del_1798392252155_17","incident_id":"inc_1798392250822_9","escalation_run_id":"run_1798392250822_10","step_index":1,"channel":"HardwareSms","contact_id":"neighbor","destination":"sms-recipient","template_id":"tpl-sms","cancel_template_id":"tpl-cancel","is_cancel":false,"status":"Sent","rendered_text":"[TEST] Alert: Person detected. Please check.","error_message":"","created_at_ms":1798392252155}]}"#

    static let note = #"{"id":"ev_1798392253352_20","incident_id":"inc_1798392250822_9","event_type":"operator_note","actor":"responder","message":"Checking the camera","payload_json":"{}","created_at_ms":1798392253352}"#

    static let step = #"{"id":"ev_1798392252155_18","incident_id":"inc_1798392250822_9","event_type":"escalation_step_executed","actor":"system:escalation","message":"Executed step 1 (hardware_sms)","payload_json":"{\"step_index\":1,\"channel\":\"hardware_sms\",\"failed\":false}","created_at_ms":1798392252155}"#

    static let device = #"{"id":"device-1","contact_id":"owner","name":"Example iPhone","platform":"ios","apns_token":"00112233","environment":"production","critical_alerts_enabled":true,"live_activities_enabled":true,"push_to_start_token":"","registered_at_ms":1798392217094,"last_seen_at_ms":1798392217094}"#

    static let testPush = #"{"channel":"IosCritical","destination":"device-1","original_destination":"device-1","title":"[TEST] Triage Push Test","body":"[TEST] Triage test push notification","is_test":true,"is_cancel":false,"dry_run":true,"redirected":false,"status":"SkippedDryRun","error":""}"#
}

/// An identity provider's signing key, able to issue ID tokens good and bad.
struct TestSigner: Sendable {
    enum Key: @unchecked Sendable { case p256(P256.Signing.PrivateKey), rsa(SecKey) }
    let key: Key
    let kid: String

    static func es256(kid: String = "k1") -> TestSigner { TestSigner(key: .p256(P256.Signing.PrivateKey()), kid: kid) }

    static func rs256(bits: Int = 2048, kid: String = "k1") -> TestSigner {
        let attributes = [kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeySizeInBits: bits] as [CFString: Any]
        return TestSigner(key: .rsa(SecKeyCreateRandomKey(attributes as CFDictionary, nil)!), kid: kid)
    }

    var jwks: String {
        switch key {
        case .p256(let key):
            let point = key.publicKey.rawRepresentation
            return #"{"keys":[{"kty":"OKP","crv":"Ed25519"},{"kty":"EC","crv":"P-256","use":"sig","kid":"\#(kid)","x":"\#(point.prefix(32).base64URLEncodedString())","y":"\#(point.suffix(32).base64URLEncodedString())"}]}"#
        case .rsa(let key):
            // PKCS#1: SEQUENCE { INTEGER n, INTEGER e }. The exponent 65537 is always the last three bytes.
            let der = SecKeyCopyExternalRepresentation(SecKeyCopyPublicKey(key)!, nil)! as Data
            let size = SecKeyGetBlockSize(key)
            return #"{"keys":[{"kty":"RSA","alg":"RS256","kid":"\#(kid)","n":"\#(Data(der.dropLast(5).suffix(size)).base64URLEncodedString())","e":"AQAB"}]}"#
        }
    }

    func token(_ claims: [String: Any], alg: String? = nil) throws -> String {
        let isRSA = if case .rsa = key { true } else { false }
        let header = ["alg": alg ?? (isRSA ? "RS256" : "ES256"), "kid": kid]
        let signed = try [header, claims].map { try JSONSerialization.data(withJSONObject: $0).base64URLEncodedString() }.joined(separator: ".")
        let signature: Data = switch key {
        case .p256(let key): try key.signature(for: Data(signed.utf8)).rawRepresentation
        case .rsa(let key): SecKeyCreateSignature(key, .rsaSignatureMessagePKCS1v15SHA256, Data(signed.utf8) as CFData, nil)! as Data
        }
        return "\(signed).\(signature.base64URLEncodedString())"
    }
}

/// Holds tasks back until it is opened.
final class Gate: Sendable {
    private let stream: AsyncStream<Void>
    private let continuation: AsyncStream<Void>.Continuation
    init() { (stream, continuation) = AsyncStream<Void>.makeStream() }
    func open() { continuation.finish() }
    func wait() async { for await _ in stream {} }
}

/// Minimal HTTP server on 127.0.0.1 that answers each connection once and closes it.
final class LoopbackServer: Sendable {
    private let listener: NWListener
    private let ready: AsyncStream<UInt16>

    init(respond: @escaping @Sendable (_ path: String) -> Data) throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        let (ready, continuation) = AsyncStream<UInt16>.makeStream()
        self.ready = ready
        listener.stateUpdateHandler = { [listener] state in
            switch state {
            case .ready:
                continuation.yield(listener.port?.rawValue ?? 0)
                continuation.finish()
            case .failed, .cancelled: continuation.finish()
            default: break
            }
        }
        listener.newConnectionHandler = { connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { data, _, _, _ in
                let request = String(decoding: data ?? Data(), as: UTF8.self)
                let path = request.split(separator: " ").dropFirst().first.map(String.init) ?? "/"
                connection.send(content: respond(path), contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                    connection.cancel()
                })
            }
        }
        listener.start(queue: .global())
    }

    func port() async throws -> UInt16 {
        for await port in ready where port != 0 { return port }
        throw URLError(.cannotConnectToHost)
    }

    func stop() { listener.cancel() }
}
