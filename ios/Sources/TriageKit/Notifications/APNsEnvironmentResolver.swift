import Foundation

extension APNsEnvironment {
    private static let maximumProvisioningProfileBytes = 4 * 1024 * 1024
    private static let plistStartMarker = Data("<plist".utf8)
    private static let plistEndMarker = Data("</plist>".utf8)

    /// Resolves the active APNs environment for the running app bundle.
    ///
    /// Reads `Entitlements["aps-environment"]` from `embedded.mobileprovision` first so builds
    /// signed with a Development profile (including `Release` builds installed directly to a device
    /// via Xcode/`devicectl`) always register the environment matching the actual signing entitlement
    /// that governs the APNs token iOS issues. Falls back to `TriageAPNsEnvironment` in `Info.plist`
    /// (for App Store, TestFlight, and Simulator builds where no provisioning profile is embedded),
    /// and finally `.production`.
    public static func resolve(bundle: Bundle = .main) -> APNsEnvironment {
        let profileData = bundle.url(forResource: "embedded", withExtension: "mobileprovision")
            .flatMap { try? Data(contentsOf: $0, options: .mappedIfSafe) }
        let infoValue = bundle.object(forInfoDictionaryKey: "TriageAPNsEnvironment") as? String
        return resolve(provisioningProfileData: profileData, infoPlistValue: infoValue)
    }

    public static func resolve(
        provisioningProfileData: Data?,
        infoPlistValue: String?
    ) -> APNsEnvironment {
        if let provisioningProfileData,
           let fromProfile = parseProvisioningProfile(provisioningProfileData) {
            return fromProfile
        }
        if let infoPlistValue, let fromInfo = parseEnvironmentString(infoPlistValue) {
            return fromInfo
        }
        return .production
    }

    /// Extracts `Entitlements["aps-environment"]` from raw CMS-signed `embedded.mobileprovision` bytes.
    public static func parseProvisioningProfile(_ data: Data) -> APNsEnvironment? {
        guard !data.isEmpty, data.count <= maximumProvisioningProfileBytes else {
            return nil
        }
        guard let startRange = data.range(of: plistStartMarker),
              let endRange = data.range(of: plistEndMarker, options: [], in: startRange.lowerBound..<data.endIndex) else {
            return nil
        }
        let plistSlice = data.subdata(in: startRange.lowerBound..<endRange.upperBound)
        guard let plist = try? PropertyListSerialization.propertyList(
            from: plistSlice,
            options: [],
            format: nil
        ) as? [String: Any],
              let entitlements = plist["Entitlements"] as? [String: Any],
              let rawEnvironment = entitlements["aps-environment"] as? String else {
            return nil
        }
        return parseEnvironmentString(rawEnvironment)
    }

    private static func parseEnvironmentString(_ raw: String) -> APNsEnvironment? {
        let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return APNsEnvironment(rawValue: normalized)
    }
}
