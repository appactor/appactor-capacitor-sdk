import AppActorPlugin
import Capacitor
import XCTest

@testable import AppactorCapacitor

final class AppActorCapacitorPluginTests: XCTestCase {
    func testMetadataMatchesTheJavaScriptSide() {
        let plugin = AppActorCapacitorPlugin()

        XCTAssertEqual(plugin.jsName, "AppActor")
        XCTAssertEqual(plugin.identifier, "AppActorCapacitorPlugin")
        XCTAssertEqual(plugin.pluginMethods.map(\.name), ["execute"])
        XCTAssertEqual(plugin.pluginMethods.first?.returnType, CAPPluginReturnPromise)
    }

    func testExecuteResolvesWithTheDispatcherEnvelope() throws {
        let response = try execute(["method": "get_sdk_version", "payload": "{}"])

        let envelope = try XCTUnwrap(decode(response))
        XCTAssertNotNil(envelope["success"] as? String)
        XCTAssertNil(envelope["error"])
    }

    func testPayloadsPassThroughExecute() throws {
        final class RecordingPlugin: AppActorCapacitorPlugin {
            var received: (String, String)?
            override func dispatch(method: String, payload: String, completion: @escaping @Sendable (String) -> Void) {
                received = (method, payload)
                completion(#"{"success":true}"#)
            }
        }
        let plugin = RecordingPlugin()
        let calls = [
            ("set_email", #"{"email":"user@example.com"}"#),
            ("set_attribute", #"{"key":"tier","value":"gold"}"#)
        ]
        for (method, payload) in calls {
            let response = try execute(["method": method, "payload": payload], on: plugin)
            XCTAssertEqual(plugin.received?.0, method)
            XCTAssertEqual(plugin.received?.1, payload)
            XCTAssertEqual(response, #"{"success":true}"#)
        }
    }

    func testUnknownMethodsResolveWithAnErrorEnvelope() throws {
        let response = try execute(["method": "no_such_method"])

        let error = try XCTUnwrap(decode(response)?["error"] as? [String: Any])
        XCTAssertEqual(error["code"] as? Int, 1003)
    }

    func testRemovedIntegrationCommandsResolveWithUnknownMethodError() throws {
        let removedMethods = [
            "update_attribution",
            "set_push_token",
            "collect_iab_tcf_consent",
            "collect_attribution_from_url",
            "set_ad_consent",
            "enable_install_referrer"
        ]

        for method in removedMethods {
            let response = try execute(["method": method, "payload": "{}"])
            let error = try XCTUnwrap(decode(response)?["error"] as? [String: Any], "Expected error for \(method)")
            XCTAssertEqual(error["code"] as? Int, 1003, "Expected 1003 for \(method)")
        }
    }

    func testIntegrationCommandsAreRegisteredAndRejectDisallowedKeys() throws {
        let integrationMethods = [
            "set_integration_consent",
            "set_integration_identifier",
            "set_integration_identifiers",
            "clear_integration_identifier",
            "collect_device_identifiers"
        ]

        for method in integrationMethods {
            let response = try execute(["method": method, "payload": "{}"])
            let error = decode(response)?["error"] as? [String: Any]
            XCTAssertNotEqual(error?["code"] as? Int, 1003, "\(method) must be registered")
        }

        let disallowedPayloads = [
            #"{"identifier":"gps_adid","value":"123e4567-e89b-12d3-a456-426614174000"}"#,
            #"{"identifier":"meta_external_id","value":"srv_123"}"#
        ]
        for payload in disallowedPayloads {
            let response = try execute(["method": "set_integration_identifier", "payload": payload])
            let error = try XCTUnwrap(decode(response)?["error"] as? [String: Any], "Expected error for \(payload)")
            XCTAssertEqual(error["code"] as? Int, 1002, "Expected 1002 for \(payload)")
        }
    }

    func testAppleSearchAdsCommandsRemainRegistered() throws {
        for method in ["enable_apple_search_ads_tracking", "get_asa_diagnostics"] {
            let response = try execute(["method": method, "payload": "{}"])
            let error = decode(response)?["error"] as? [String: Any]
            XCTAssertNotEqual(error?["code"] as? Int, 1003, "\(method) must remain registered")
        }
    }

    func testUiBridgeInfoAndCapabilitiesRouteToUiPlugin() throws {
        let infoResponse = try execute(["method": "get_ui_bridge_info", "payload": "{}"])
        let infoSuccess = try XCTUnwrap(decode(infoResponse)?["success"] as? [String: Any])
        XCTAssertEqual(infoSuccess["contract_version"] as? Int, 1)
        XCTAssertEqual(infoSuccess["platform"] as? String, "ios")
        let capabilities = try XCTUnwrap(infoSuccess["capabilities"] as? [String])
        XCTAssertTrue(capabilities.contains("modal_presentation"))

        let checkResponse = try execute([
            "method": "check_ui_capabilities",
            "payload": #"{"required":["modal_presentation","unknown_cap"]}"#
        ])
        let checkSuccess = try XCTUnwrap(decode(checkResponse)?["success"] as? [String: Any])
        XCTAssertEqual(checkSuccess["supported"] as? Bool, false)
        XCTAssertEqual(checkSuccess["missing"] as? [String], ["unknown_cap"])
    }

    func testScreenEventsReachJavaScriptAsJson() throws {
        let plugin = makeListenable()
        var delivered: [String: Any]?
        plugin.addEventListener("screen_event", listener: try listener { delivered = $0 })

        plugin.forward("screen_event", json: #"{"presentation_id":"p_1","type":"presented"}"#)

        XCTAssertEqual(delivered?["json"] as? String, #"{"presentation_id":"p_1","type":"presented"}"#)
    }

    func testIdentityTokenProviderOwnershipRoutesEventsAndShortCircuitsNonOwnerDisable() throws {
        let owner = makeListenable()
        let other = makeListenable()
        var ownerEvents: [String] = []
        var otherEvents: [String] = []
        owner.addEventListener("identity_token_requested", listener: try listener { data in
            if let json = data["json"] as? String { ownerEvents.append(json) }
        })
        other.addEventListener("identity_token_requested", listener: try listener { data in
            if let json = data["json"] as? String { otherEvents.append(json) }
        })

        let fanOut = AppActorEventFanOut.shared
        let enableDecision = fanOut.prepareCall(
            method: "set_identity_token_provider_enabled",
            payload: #"{"enabled":true}"#,
            plugin: owner
        )
        guard case let .forward(enableUpdate) = enableDecision else {
            return XCTFail("Expected enable call to forward with ownership update.")
        }

        // Non-owner disable must short-circuit without clearing the owner.
        let nonOwnerDisable = fanOut.prepareCall(
            method: "set_identity_token_provider_enabled",
            payload: #"{"enabled":false}"#,
            plugin: other
        )
        guard case let .shortCircuit(shortCircuitResponse) = nonOwnerDisable else {
            return XCTFail("Expected non-owner disable call to short-circuit.")
        }
        XCTAssertEqual(shortCircuitResponse, #"{"success":true}"#)

        fanOut.appActorPlugin(
            AppActorPlugin.shared,
            didReceiveEvent: "identity_token_requested",
            withJson: #"{"call_id":"c_1","force_refresh":true}"#
        )
        XCTAssertEqual(ownerEvents, [#"{"call_id":"c_1","force_refresh":true}"#])
        XCTAssertTrue(otherEvents.isEmpty)

        // Error envelope rolls back ownership.
        if let enableUpdate {
            fanOut.finishCall(enableUpdate, plugin: owner, response: #"{"error":{"code":1001,"message":"fail"}}"#)
        }
        fanOut.appActorPlugin(
            AppActorPlugin.shared,
            didReceiveEvent: "identity_token_requested",
            withJson: #"{"call_id":"c_2","force_refresh":false}"#
        )
        XCTAssertEqual(ownerEvents.count, 1)
        XCTAssertTrue(otherEvents.isEmpty)

        // Re-enable and clear as owner.
        _ = fanOut.prepareCall(
            method: "set_identity_token_provider_enabled",
            payload: #"{"enabled":true}"#,
            plugin: owner
        )
        let ownerDisable = fanOut.prepareCall(
            method: "set_identity_token_provider_enabled",
            payload: #"{"enabled":false}"#,
            plugin: owner
        )
        guard case .forward = ownerDisable else {
            return XCTFail("Expected owner disable call to forward.")
        }
        fanOut.appActorPlugin(
            AppActorPlugin.shared,
            didReceiveEvent: "identity_token_requested",
            withJson: #"{"call_id":"c_3","force_refresh":false}"#
        )
        XCTAssertEqual(ownerEvents.count, 1)
        XCTAssertTrue(otherEvents.isEmpty)
    }

    func testIdentityTokenRemoveAllListenersReleasesOwnershipAndFailsFastWithoutListener() throws {
        let fanOut = AppActorEventFanOut.shared
        var failures: [(String, String)] = []
        fanOut.identityTokenFailureHandler = { callId, message in
            failures.append((callId, message))
        }
        defer { fanOut.identityTokenFailureHandler = nil }

        // Ensure clean state and verify fail-fast when no owner exists.
        fanOut.appActorPlugin(
            AppActorPlugin.shared,
            didReceiveEvent: "identity_token_requested",
            withJson: #"{"call_id":"c_no_owner","force_refresh":false}"#
        )
        XCTAssertEqual(failures.count, 1)
        XCTAssertEqual(failures[0].0, "c_no_owner")
        XCTAssertEqual(failures[0].1, AppActorCapacitorPlugin.noIdentityTokenListenerError)

        // Owner without a listener fails fast instead of stalling native.
        let owner = makeListenable()
        let other = makeListenable()
        _ = fanOut.prepareCall(
            method: "set_identity_token_provider_enabled",
            payload: #"{"enabled":true}"#,
            plugin: owner
        )
        fanOut.appActorPlugin(
            AppActorPlugin.shared,
            didReceiveEvent: "identity_token_requested",
            withJson: #"{"call_id":"c_no_listener","force_refresh":false}"#
        )
        XCTAssertEqual(failures.count, 2)
        XCTAssertEqual(failures[1].0, "c_no_listener")
        XCTAssertEqual(failures[1].1, AppActorCapacitorPlugin.noIdentityTokenListenerError)

        // Non-owner removeAllListeners must not release owner.
        owner.addEventListener("identity_token_requested", listener: try listener { _ in })
        other.perform(#selector(CAPPlugin.removeAllListeners(_:)), with: nil)
        let nonOwnerDisable = fanOut.prepareCall(
            method: "set_identity_token_provider_enabled",
            payload: #"{"enabled":false}"#,
            plugin: other
        )
        guard case .shortCircuit = nonOwnerDisable else {
            return XCTFail("Expected other plugin disable to still short-circuit.")
        }

        // Nil call (WebView reload via CapacitorBridge.reset()) clears listeners and releases ownership.
        owner.perform(#selector(CAPPlugin.removeAllListeners(_:)), with: nil)
        XCTAssertFalse(owner.hasListeners("identity_token_requested"))
        fanOut.appActorPlugin(
            AppActorPlugin.shared,
            didReceiveEvent: "identity_token_requested",
            withJson: #"{"call_id":"c_after_nil_clear","force_refresh":false}"#
        )
        XCTAssertEqual(failures.count, 3)
        XCTAssertEqual(failures[2].0, "c_after_nil_clear")

        // Explicit CAPPluginCall overload also clears listeners, resolves call, and releases ownership.
        owner.addEventListener("identity_token_requested", listener: try listener { _ in })
        _ = fanOut.prepareCall(
            method: "set_identity_token_provider_enabled",
            payload: #"{"enabled":true}"#,
            plugin: owner
        )
        let resolved = expectation(description: "removeAllListeners resolved")
        let call = try makeCall("removeAllListeners", onResolve: { _ in resolved.fulfill() })
        owner.removeAllListeners(call)
        wait(for: [resolved], timeout: 5)
        XCTAssertFalse(owner.hasListeners("identity_token_requested"))
        fanOut.appActorPlugin(
            AppActorPlugin.shared,
            didReceiveEvent: "identity_token_requested",
            withJson: #"{"call_id":"c_after_call_clear","force_refresh":false}"#
        )
        XCTAssertEqual(failures.count, 4)
        XCTAssertEqual(failures[3].0, "c_after_call_clear")
    }

    func testExecuteRejectsWithoutAMethod() throws {
        let rejected = expectation(description: "rejected")
        let call = try makeCall(
            onResolve: { _ in XCTFail("A call without a method must not resolve.") },
            onReject: { error in
                XCTAssertEqual(error?.message, "AppActor.execute needs a method name.")
                rejected.fulfill()
            }
        )

        AppActorCapacitorPlugin().execute(call)

        wait(for: [rejected], timeout: 5)
    }

    func testEventsReachJavaScriptAsJson() throws {
        let plugin = makeListenable()
        var delivered: [String: Any]?
        plugin.addEventListener("customer_info_updated", listener: try listener { delivered = $0 })

        plugin.forward("customer_info_updated", json: #"{"app_user_id":"user_1"}"#)

        XCTAssertEqual(delivered?["json"] as? String, #"{"app_user_id":"user_1"}"#)
    }

    func testEventsReachOnlyListenersOfTheirOwnName() throws {
        let plugin = makeListenable()
        var events = 0
        var logs = 0
        plugin.addEventListener("customer_info_updated", listener: try listener { _ in events += 1 })

        plugin.forward("sdk_log", json: "{}")
        plugin.addEventListener("sdk_log", listener: try listener { _ in logs += 1 })
        plugin.forward("sdk_log", json: "{}")

        XCTAssertEqual(events, 0)
        XCTAssertEqual(logs, 1)
    }

    func testPurchaseIntentsWaitForAListener() throws {
        let plugin = makeListenable()
        var delivered: [String: Any]?

        plugin.forward("purchase_intent_received", json: #"{"intent_id":"intent_1"}"#)
        plugin.addEventListener("purchase_intent_received", listener: try listener { delivered = $0 })

        XCTAssertEqual(delivered?["json"] as? String, #"{"intent_id":"intent_1"}"#)
        let receivedAt = try XCTUnwrap(delivered?["receivedAt"] as? Double)
        XCTAssertEqual(receivedAt, Date().timeIntervalSince1970 * 1000, accuracy: 5_000)
    }

    func testResetDropsPurchaseIntentsHeldByEveryBridge() throws {
        let caller = makeListenable()
        let other = makeListenable()
        caller.load()
        other.load()
        var delivered = false
        other.forward("purchase_intent_received", json: #"{"intent_id":"intent_1"}"#)

        _ = try execute(["method": "reset"], on: caller)
        other.addEventListener("purchase_intent_received", listener: try listener { _ in delivered = true })

        XCTAssertFalse(delivered)
    }

    func testResetDropsPurchaseIntentsStillWaiting() throws {
        let plugin = makeListenable()
        var delivered = false
        plugin.forward("purchase_intent_received", json: #"{"intent_id":"intent_1"}"#)

        _ = try execute(["method": "reset"], on: plugin)
        plugin.addEventListener("purchase_intent_received", listener: try listener { _ in delivered = true })

        XCTAssertFalse(delivered)
    }

    func testResetAlsoDropsPurchaseIntentsThatArriveWhileItRuns() throws {
        let plugin = makeListenable(QueuedPlugin())
        let resolved = expectation(description: "reset resolved")
        let call = try makeCall(options: ["method": "reset"], onResolve: { _ in resolved.fulfill() })

        plugin.queue.suspend()
        plugin.execute(call)
        plugin.forward("purchase_intent_received", json: #"{"intent_id":"intent_1"}"#)
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.3))
        plugin.queue.resume()
        wait(for: [resolved], timeout: 5)

        var delivered = false
        plugin.queue.sync {
            plugin.addEventListener("purchase_intent_received", listener: try! self.listener { _ in delivered = true })
        }
        XCTAssertFalse(delivered)
    }

    func testCallResultsReachJavaScriptAfterEventsEmittedDuringTheCall() throws {
        let plugin = makeListenable(QueuedPlugin())
        let lock = NSLock()
        var order: [String] = []
        let record = { (entry: String) in
            lock.lock()
            order.append(entry)
            lock.unlock()
        }
        plugin.addEventListener("customer_info_updated", listener: try listener { _ in record("event") })
        let resolved = expectation(description: "resolved")
        let call = try makeCall(options: ["method": "get_sdk_version"], onResolve: { _ in
            record("result")
            resolved.fulfill()
        })

        plugin.queue.suspend()
        plugin.execute(call)
        plugin.forward("customer_info_updated", json: "{}")
        // Let the call finish on the main actor while the bridge queue still holds the event.
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.3))
        plugin.queue.resume()

        wait(for: [resolved], timeout: 5)
        XCTAssertEqual(order, ["event", "result"])
    }

    // MARK: - Helpers

    private func execute(_ options: [String: Any], on plugin: AppActorCapacitorPlugin = AppActorCapacitorPlugin()) throws -> String {
        let resolved = expectation(description: "resolved")
        var response: String?
        let call = try makeCall(options: options, onResolve: { result in
            response = result?.data?["response"] as? String
            resolved.fulfill()
        })

        plugin.execute(call)

        wait(for: [resolved], timeout: 5)
        return try XCTUnwrap(response)
    }

    /// A plugin outside a bridge has no listener storage until Capacitor loads it; give it some.
    private func makeListenable<Plugin: AppActorCapacitorPlugin>(_ plugin: Plugin = AppActorCapacitorPlugin()) -> Plugin {
        plugin.eventListeners = [:]
        plugin.retainedEventArguments = [:]
        return plugin
    }

    private func listener(_ onEvent: @escaping ([String: Any]) -> Void) throws -> CAPPluginCall {
        try makeCall(
            "addListener",
            onResolve: { result in onEvent(result?.data ?? [:]) },
            onReject: { _ in XCTFail("A listener must not be rejected.") }
        )
    }

    private func makeCall(
        _ methodName: String = "execute",
        options: [String: Any] = [:],
        onResolve: @escaping (CAPPluginCallResult?) -> Void,
        onReject: @escaping (CAPPluginCallError?) -> Void = { error in
            XCTFail("Unexpected rejection: \(error?.message ?? "")")
        }
    ) throws -> CAPPluginCall {
        try XCTUnwrap(
            CAPPluginCall(
                callbackId: UUID().uuidString,
                methodName: methodName,
                options: options,
                success: { result, _ in onResolve(result) },
                error: { error in onReject(error) }
            )
        )
    }

    private func decode(_ json: String) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any]
    }
}

/// Runs the plugin's bridge-queue work on a queue the test can hold.
private final class QueuedPlugin: AppActorCapacitorPlugin {
    let queue = DispatchQueue(label: "AppActorCapacitorPluginTests.bridge")

    override var bridgeQueue: DispatchQueue? { queue }
}
