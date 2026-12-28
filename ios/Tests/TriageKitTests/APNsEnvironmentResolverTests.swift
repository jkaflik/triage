import Foundation
import Testing
@testable import TriageKit

@Suite struct APNsEnvironmentResolverTests {
    private static func makeCMSWrappedProfile(plistXML: String) -> Data {
        // Non-UTF-8 binary ASN.1 DER envelope bytes before and after the embedded XML plist,
        // matching real Apple CMS-signed `embedded.mobileprovision` files.
        let header = Data([0x30, 0x82, 0xFF, 0xFE, 0x06, 0x09, 0x2A, 0x86, 0x48, 0x00, 0x80])
        let trailer = Data([0x00, 0xFF, 0xFE, 0xA0, 0x82, 0x01, 0x10, 0xDE, 0xAD, 0xBE, 0xEF])
        var data = Data()
        data.append(header)
        data.append(Data(plistXML.utf8))
        data.append(trailer)
        return data
    }

    private static func makeProfileXML(apsEnvironment: String?) -> String {
        let apsEntry = apsEnvironment.map {
            """
                <key>aps-environment</key>
                <string>\($0)</string>
            """
        } ?? ""
        return """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0">
        <dict>
            <key>Name</key>
            <string>iOS Team Provisioning Profile: com.example.triage</string>
            <key>Entitlements</key>
            <dict>
                <key>application-identifier</key>
                <string>TEAM123456.com.example.triage</string>
        \(apsEntry)
            </dict>
        </dict>
        </plist>
        """
    }

    @Test func developmentSignedReleaseBuildOverridesInfoPlistProduction() {
        let profile = Self.makeCMSWrappedProfile(plistXML: Self.makeProfileXML(apsEnvironment: "development"))
        let resolved = APNsEnvironment.resolve(
            provisioningProfileData: profile,
            infoPlistValue: "production"
        )
        #expect(resolved == .development)
    }

    @Test func productionAdHocProfileOverridesInfoPlistDevelopment() {
        let profile = Self.makeCMSWrappedProfile(plistXML: Self.makeProfileXML(apsEnvironment: "production"))
        let resolved = APNsEnvironment.resolve(
            provisioningProfileData: profile,
            infoPlistValue: "development"
        )
        #expect(resolved == .production)
    }

    @Test func trimsWhitespaceAndCaseInProfileAndInfoPlist() {
        let profile = Self.makeCMSWrappedProfile(plistXML: Self.makeProfileXML(apsEnvironment: " Development\n"))
        #expect(APNsEnvironment.parseProvisioningProfile(profile) == .development)
        #expect(APNsEnvironment.resolve(provisioningProfileData: nil, infoPlistValue: "  DEVELOPMENT ") == .development)
    }

    @Test func missingProfileFallsBackToInfoPlistOrProduction() {
        #expect(APNsEnvironment.resolve(provisioningProfileData: nil, infoPlistValue: "production") == .production)
        #expect(APNsEnvironment.resolve(provisioningProfileData: nil, infoPlistValue: "development") == .development)
        #expect(APNsEnvironment.resolve(provisioningProfileData: nil, infoPlistValue: nil) == .production)
        #expect(APNsEnvironment.resolve(provisioningProfileData: nil, infoPlistValue: "invalid") == .production)
    }

    @Test func malformedOrMissingEntitlementProfileFallsBackGracefully() {
        let withoutAps = Self.makeCMSWrappedProfile(plistXML: Self.makeProfileXML(apsEnvironment: nil))
        #expect(APNsEnvironment.parseProvisioningProfile(withoutAps) == nil)
        #expect(APNsEnvironment.resolve(provisioningProfileData: withoutAps, infoPlistValue: "development") == .development)

        let truncated = Data("<plist version=\"1.0\"><dict>".utf8)
        #expect(APNsEnvironment.parseProvisioningProfile(truncated) == nil)
        #expect(APNsEnvironment.resolve(provisioningProfileData: truncated, infoPlistValue: "production") == .production)

        let garbage = Data([0xFF, 0xFE, 0x00, 0x01, 0x02])
        #expect(APNsEnvironment.parseProvisioningProfile(garbage) == nil)

        #expect(APNsEnvironment.parseProvisioningProfile(Data()) == nil)
    }
}
