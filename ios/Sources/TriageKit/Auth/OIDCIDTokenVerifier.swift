import CryptoKit
import Foundation
import Security

/// Why an ID token was refused. Shown to nobody in detail; useful in tests and logs.
public enum IDTokenProblem: Hashable, Sendable {
    case missing, malformed, unsupportedAlgorithm, keysUnavailable, signature
    case issuer, audience, expired, issuedInFuture, nonce, subject
}

struct JSONWebKeySet: Decodable, Sendable { let keys: [JSONWebKey] }

/// The fields of RFC 7517 / 7518 needed for RS256 and ES256. All optional, so one exotic key cannot make
/// the whole set unreadable.
struct JSONWebKey: Decodable, Hashable, Sendable {
    var kty: String?
    var kid: String?
    var use: String?
    var alg: String?
    var crv: String?
    var n: String?
    var e: String?
    var x: String?
    var y: String?
}

/// Verifies the signature and claims of an OpenID Connect ID token (OpenID Connect Core 3.1.3.7).
enum OIDCIDTokenVerifier {
    enum Algorithm: String, Sendable { case rs256 = "RS256", es256 = "ES256" }

    enum NonceRule: Sendable {
        case required(String)
        /// Refresh replies may omit the nonce but must not change it.
        case ifPresent(String?)
    }

    /// Tolerated difference between the phone's clock and the provider's.
    static let clockSkew: TimeInterval = 120

    struct Claims: Decodable, Hashable, Sendable {
        let issuer: String
        let subject: String
        let audience: [String]
        let authorizedParty: String?
        let expiresAt: Double
        let issuedAt: Double
        let notBefore: Double?
        let nonce: String?

        enum CodingKeys: String, CodingKey {
            case iss, sub, aud, azp, exp, iat, nbf, nonce
        }

        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            issuer = try c.decode(String.self, forKey: .iss)
            subject = try c.decode(String.self, forKey: .sub)
            audience = try (try? c.decode([String].self, forKey: .aud)) ?? [c.decode(String.self, forKey: .aud)]
            authorizedParty = try c.decodeIfPresent(String.self, forKey: .azp)
            expiresAt = try c.decode(Double.self, forKey: .exp)
            issuedAt = try c.decode(Double.self, forKey: .iat)
            notBefore = try c.decodeIfPresent(Double.self, forKey: .nbf)
            nonce = try c.decodeIfPresent(String.self, forKey: .nonce)
        }
    }

    private struct Header: Decodable {
        let alg: String
        let kid: String?
        let crit: [String]?
    }

    static func parse(_ token: String) throws -> Token {
        let parts = token.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 3,
              let headerData = Data(base64URLEncoded: parts[0]), let payload = Data(base64URLEncoded: parts[1]),
              let signature = Data(base64URLEncoded: parts[2]),
              let header = try? JSONDecoder().decode(Header.self, from: headerData),
              header.crit == nil // extensions we would have to understand
        else { throw OIDCError.invalidIDToken(.malformed) }
        // An allowlist: "none" and the HMAC family never get this far.
        guard let algorithm = Algorithm(rawValue: header.alg) else { throw OIDCError.invalidIDToken(.unsupportedAlgorithm) }
        return Token(
            algorithm: algorithm, keyID: header.kid, payload: payload, signature: signature,
            signedData: Data("\(parts[0]).\(parts[1])".utf8)
        )
    }

    /// A decoded token. Its claims are out of reach until the signature has been checked by the caller.
    struct Token: Sendable {
        let algorithm: Algorithm
        let keyID: String?
        fileprivate let payload: Data
        fileprivate let signature: Data
        fileprivate let signedData: Data

        private func candidates(in keys: [JSONWebKey]) -> [JSONWebKey] {
            keys.filter { key in
                (keyID == nil || key.kid == keyID)
                    && (key.use ?? "sig") == "sig"
                    && (key.alg ?? algorithm.rawValue) == algorithm.rawValue
                    && key.kty == (algorithm == .rs256 ? "RSA" : "EC")
            }
        }

        func verifySignature(with keys: [JSONWebKey]) throws {
            let keys = candidates(in: keys)
            let isValid = switch algorithm {
            case .rs256: keys.contains(where: verifiesRSA)
            case .es256: keys.contains(where: verifiesP256)
            }
            guard isValid else { throw OIDCError.invalidIDToken(.signature) }
        }

        private func verifiesRSA(_ key: JSONWebKey) -> Bool {
            guard let modulus = key.n.flatMap({ Data(base64URLEncoded: $0) }).map({ Data($0.drop { $0 == 0 }) }),
                  let exponent = key.e.flatMap({ Data(base64URLEncoded: $0) }),
                  modulus.count >= 256, !exponent.isEmpty // RFC 7518 requires at least 2048 bits
            else { return false }
            let der = DER.sequence(DER.unsignedInteger(modulus) + DER.unsignedInteger(exponent))
            let attributes = [kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeyClass: kSecAttrKeyClassPublic]
            guard let publicKey = SecKeyCreateWithData(der as CFData, attributes as CFDictionary, nil) else { return false }
            return SecKeyVerifySignature(
                publicKey, .rsaSignatureMessagePKCS1v15SHA256, signedData as CFData, signature as CFData, nil
            )
        }

        private func verifiesP256(_ key: JSONWebKey) -> Bool {
            guard key.crv == "P-256",
                  let x = key.x.flatMap({ Data(base64URLEncoded: $0) }), let y = key.y.flatMap({ Data(base64URLEncoded: $0) }),
                  x.count == 32, y.count == 32,
                  let publicKey = try? P256.Signing.PublicKey(x963Representation: Data([0x04]) + x + y),
                  let signature = try? P256.Signing.ECDSASignature(rawRepresentation: signature)
            else { return false }
            return publicKey.isValidSignature(signature, for: signedData)
        }

        /// Call only after ``verifySignature(with:)``.
        func validateClaims(issuer: String, clientID: String, nonce: NonceRule, now: Date) throws -> Claims {
            func check(_ condition: Bool, _ problem: IDTokenProblem) throws {
                if !condition { throw OIDCError.invalidIDToken(problem) }
            }
            guard let claims = try? JSONDecoder().decode(Claims.self, from: payload) else {
                throw OIDCError.invalidIDToken(.malformed)
            }
            let time = now.timeIntervalSince1970
            try check(claims.issuer == issuer, .issuer)
            try check(claims.audience.contains(clientID), .audience)
            try check(claims.authorizedParty.map { $0 == clientID } ?? (claims.audience.count == 1), .audience)
            try check(claims.expiresAt > time - clockSkew, .expired)
            try check(max(claims.issuedAt, claims.notBefore ?? claims.issuedAt) <= time + clockSkew, .issuedInFuture)
            try check(!claims.subject.isEmpty, .subject)
            switch nonce {
            case .required(let expected): try check(claims.nonce == expected, .nonce)
            case .ifPresent(let expected): try check(claims.nonce == nil || claims.nonce == expected, .nonce)
            }
            return claims
        }
    }
}

/// Just enough DER to hand an RSA public key to the Security framework.
private enum DER {
    static func sequence(_ content: Data) -> Data { Data([0x30]) + length(content.count) + content }

    static func unsignedInteger(_ bytes: Data) -> Data {
        // A leading zero keeps a value with its top bit set from reading as negative.
        let content = (bytes.first ?? 0) & 0x80 == 0 ? bytes : Data([0]) + bytes
        return Data([0x02]) + length(content.count) + content
    }

    private static func length(_ count: Int) -> Data {
        if count < 0x80 { return Data([UInt8(count)]) }
        let bytes = withUnsafeBytes(of: count.bigEndian) { Data($0.drop { $0 == 0 }) }
        return Data([0x80 | UInt8(bytes.count)]) + bytes
    }
}

extension Data {
    init?(base64URLEncoded text: String) {
        guard !text.contains(where: { "+/=".contains($0) }) else { return nil }
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        self.init(base64Encoded: base64)
    }
}
