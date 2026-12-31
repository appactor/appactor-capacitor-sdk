import AppActorPlugin
import Capacitor
import Foundation
import UIKit

/// Bridges the AppActor iOS SDK to JavaScript.
///
/// Every SDK call goes through `AppActorPlugin`'s JSON dispatcher, the same one the Flutter and
/// React Native SDKs use; this class only moves strings across the Capacitor bridge.
@objc(AppActorCapacitorPlugin)
public class AppActorCapacitorPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AppActorCapacitorPlugin"
    public let jsName = "AppActor"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "execute", returnType: CAPPluginReturnPromise)
    ]

    /// The UI bridge methods handled by `AppActorUIPlugin`.
    static let uiMethods: Set<String> = [
        "get_ui_bridge_info",
        "check_ui_capabilities",
        "configure_ui",
        "preload_placement",
        "present_placement",
        "present_preview",
        "dismiss_screen",
        "register_screen_action",
        "unregister_screen_action",
        "complete_screen_action",
        "set_url_opener_enabled",
        "complete_url_open",
        "recover_presentation"
    ]

    /// Capacitor holds this event until JavaScript listens, so a purchase started in the App Store
    /// isn't lost while the page loads. Every other event goes only to current listeners.
    static let purchaseIntentEvent = "purchase_intent_received"
    static let identityTokenRequestedEvent = "identity_token_requested"
    static let noIdentityTokenListenerError = "No identity token listener is attached"

    /// The serial queue Capacitor runs this plugin's calls and listener changes on.
    var bridgeQueue: DispatchQueue? {
        (bridge as? CapacitorBridge)?.dispatchQueue
    }

    override public func load() {
        AppActorEventFanOut.shared.add(self)
    }

    @objc override public func removeAllListeners(_ call: CAPPluginCall?) {
        AppActorEventFanOut.shared.releaseCallbacks(ownerId: ObjectIdentifier(self))
        if let call {
            super.removeAllListeners(call)
        } else {
            eventListeners?.removeAllObjects()
        }
    }

    deinit {
        AppActorEventFanOut.shared.releaseCallbacks(ownerId: ObjectIdentifier(self), tearingDown: true)
    }

    /// Runs one SDK method. Resolves with `{ response }`, the dispatcher's JSON envelope
    /// (`{"success": …}` or `{"error": …}`), so SDK errors travel as data rather than rejections.
    @objc func execute(_ call: CAPPluginCall) {
        guard let method = call.getString("method"), !method.isEmpty else {
            call.reject("AppActor.execute needs a method name.")
            return
        }
        // A reset forgets the user, App Store purchases still waiting for JavaScript included: those
        // held now, and those that arrive while it runs.
        let isReset = method == "reset"
        if isReset {
            dropHeldPurchaseIntentsEverywhere()
        }
        let payload = call.getString("payload") ?? "{}"
        dispatch(method: method, payload: payload) { response in
            // On the queue events are delivered on, so an event the SDK emitted during the call
            // reaches JavaScript before the call's result does.
            self.onBridgeQueue {
                if isReset {
                    self.dropHeldPurchaseIntentsEverywhere()
                }
                call.resolve(["response": response])
            }
        }
    }

    func dispatch(method: String, payload: String, completion: @escaping @Sendable (String) -> Void) {
        let decision = AppActorEventFanOut.shared.prepareCall(method: method, payload: payload, plugin: self)
        if case let .shortCircuit(response) = decision {
            completion(response)
            return
        }
        let update: CallbackOwnershipUpdate?
        if case let .forward(pendingUpdate) = decision {
            update = pendingUpdate
        } else {
            update = nil
        }
        Task { @MainActor in
            let response: String
            if Self.uiMethods.contains(method) {
                response = await AppActorUIPlugin.shared.execute(method: method, withJson: payload)
            } else {
                response = await AppActorPlugin.shared.execute(method: method, withJson: payload)
            }
            if let update {
                AppActorEventFanOut.shared.finishCall(update, plugin: self, response: response)
            }
            completion(response)
        }
    }

    /// Every bridge holds its own copy of an intent. Call on this bridge's queue: this copy goes at
    /// once, the others' on their own queues.
    private func dropHeldPurchaseIntentsEverywhere() {
        dropHeldPurchaseIntents()
        for other in AppActorEventFanOut.shared.livePlugins where other !== self {
            other.onBridgeQueue { other.dropHeldPurchaseIntents() }
        }
    }

    private func dropHeldPurchaseIntents() {
        retainedEventArguments?.removeObject(forKey: Self.purchaseIntentEvent)
    }

    /// Delivers an SDK event to JavaScript under its own name.
    func forward(_ eventName: String, json: String) {
        var data: [String: Any] = ["json": json]
        let isPurchaseIntent = eventName == Self.purchaseIntentEvent
        if isPurchaseIntent {
            // JavaScript drops an intent the native store has already forgotten, by this time.
            data["receivedAt"] = (Date().timeIntervalSince1970 * 1000).rounded()
        }
        onBridgeQueue { [weak self] in
            guard let self, isPurchaseIntent || self.hasListeners(eventName) else {
                AppActorEventFanOut.shared.failUndeliveredRequest(eventName, json: json)
                return
            }
            self.notifyListeners(eventName, data: data, retainUntilConsumed: isPurchaseIntent)
        }
    }

    /// Capacitor keeps listeners in collections that `addListener` changes on the bridge queue, so
    /// they are read there too.
    private func onBridgeQueue(_ work: @escaping () -> Void) {
        if let queue = bridgeQueue {
            queue.async(execute: work)
        } else {
            work()
        }
    }
}

enum CallbackOwnershipUpdate {
    case action(String)
    case urlOpener
    case identityTokenProvider
}

enum CallbackPrepareResult {
    case shortCircuit(String)
    case forward(CallbackOwnershipUpdate?)
}

/// `AppActorPlugin` and `AppActorUIPlugin` each have a single delegate for the whole process, so
/// both go to this object, which fans broadcast events out to every live plugin instance (one per
/// Capacitor bridge) and routes correlated UI callbacks only to their owning bridge.
final class AppActorEventFanOut: NSObject, AppActorPluginDelegate, AppActorUIPluginDelegate {
    static let shared = AppActorEventFanOut()

    private static let successTrueEnvelope = #"{"success":true}"#

    private let lock = NSLock()
    private let plugins = NSHashTable<AppActorCapacitorPlugin>.weakObjects()
    // Weak references may already be nil in deinit. Keep the ID to release only this bridge's registrations.
    private struct CallbackOwner {
        weak var plugin: AppActorCapacitorPlugin?
        let id: ObjectIdentifier

        init(_ plugin: AppActorCapacitorPlugin) {
            self.plugin = plugin
            id = ObjectIdentifier(plugin)
        }
    }

    private var actionOwners: [String: CallbackOwner] = [:]
    private var urlOpenerOwner: CallbackOwner?
    private var identityTokenProviderOwner: CallbackOwner?
    var identityTokenFailureHandler: ((String, String) -> Void)?

    var livePlugins: [AppActorCapacitorPlugin] {
        lock.lock()
        defer { lock.unlock() }
        return plugins.allObjects
    }

    override private init() {
        super.init()
        // Another AppActor host in the process (a Flutter or React Native module) may have taken
        // or cleared the delegate; take it back whenever the app becomes active.
        NotificationCenter.default.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self, !self.livePlugins.isEmpty else { return }
            self.claimEvents()
        }
    }

    func add(_ plugin: AppActorCapacitorPlugin) {
        lock.lock()
        plugins.add(plugin)
        lock.unlock()
        claimEvents()
    }

    func prepareCall(method: String, payload: String, plugin: AppActorCapacitorPlugin) -> CallbackPrepareResult {
        switch method {
        case "register_screen_action":
            guard let object = Self.parseJsonObject(payload),
                  let name = Self.trimmedNonBlankString(object["name"]) else {
                return .forward(nil)
            }
            lock.lock()
            actionOwners[name] = CallbackOwner(plugin)
            lock.unlock()
            return .forward(.action(name))

        case "unregister_screen_action":
            guard let object = Self.parseJsonObject(payload),
                  let name = Self.trimmedNonBlankString(object["name"]) else {
                return .forward(nil)
            }
            lock.lock()
            if let owner = actionOwners[name]?.plugin, owner !== plugin {
                lock.unlock()
                return .shortCircuit(Self.successTrueEnvelope)
            }
            actionOwners.removeValue(forKey: name)
            lock.unlock()
            return .forward(nil)

        case "set_url_opener_enabled":
            guard let object = Self.parseJsonObject(payload),
                  let enabled = Self.strictBool(object["enabled"]) else {
                return .forward(nil)
            }
            lock.lock()
            if enabled {
                urlOpenerOwner = CallbackOwner(plugin)
                lock.unlock()
                return .forward(.urlOpener)
            }
            if let owner = urlOpenerOwner?.plugin, owner !== plugin {
                lock.unlock()
                return .shortCircuit(Self.successTrueEnvelope)
            }
            urlOpenerOwner = nil
            lock.unlock()
            return .forward(nil)

        case "set_identity_token_provider_enabled":
            guard let object = Self.parseJsonObject(payload),
                  let enabled = Self.strictBool(object["enabled"]) else {
                return .forward(nil)
            }
            lock.lock()
            if enabled {
                identityTokenProviderOwner = CallbackOwner(plugin)
                lock.unlock()
                return .forward(.identityTokenProvider)
            }
            if let owner = identityTokenProviderOwner?.plugin, owner !== plugin {
                lock.unlock()
                return .shortCircuit(Self.successTrueEnvelope)
            }
            identityTokenProviderOwner = nil
            lock.unlock()
            return .forward(nil)

        default:
            return .forward(nil)
        }
    }

    func finishCall(_ update: CallbackOwnershipUpdate, plugin: AppActorCapacitorPlugin, response: String) {
        guard Self.isErrorEnvelope(response) else { return }
        lock.lock()
        defer { lock.unlock() }
        switch update {
        case let .action(name):
            if actionOwners[name]?.plugin === plugin {
                actionOwners.removeValue(forKey: name)
            }
        case .urlOpener:
            if urlOpenerOwner?.plugin === plugin {
                urlOpenerOwner = nil
            }
        case .identityTokenProvider:
            if identityTokenProviderOwner?.plugin === plugin {
                identityTokenProviderOwner = nil
            }
        }
    }

    func releaseCallbacks(ownerId: ObjectIdentifier, tearingDown: Bool = false) {
        lock.lock()
        let names = actionOwners.compactMap { $0.value.id == ownerId ? $0.key : nil }
        for name in names {
            actionOwners.removeValue(forKey: name)
        }
        let disableURL = urlOpenerOwner?.id == ownerId
        if disableURL { urlOpenerOwner = nil }
        let disableIdentity = identityTokenProviderOwner?.id == ownerId
        if disableIdentity { identityTokenProviderOwner = nil }
        lock.unlock()

        guard tearingDown || !names.isEmpty || disableURL || disableIdentity else { return }
        Task { @MainActor in
            // A different bridge or the reloaded page may have claimed a handler in the meantime.
            for name in names {
                guard self.lock.withLock({ self.actionOwners[name] == nil }),
                      let payload = Self.encodeObject(["name": name]) else { continue }
                _ = await AppActorUIPlugin.shared.execute(method: "unregister_screen_action", withJson: payload)
            }
            if disableURL && self.lock.withLock({ self.urlOpenerOwner == nil }) {
                _ = await AppActorUIPlugin.shared.execute(
                    method: "set_url_opener_enabled",
                    withJson: #"{"enabled":false}"#
                )
            }
            if disableIdentity && self.lock.withLock({ self.identityTokenProviderOwner == nil }) {
                _ = await AppActorPlugin.shared.execute(
                    method: "set_identity_token_provider_enabled",
                    withJson: #"{"enabled":false}"#
                )
            }
            guard tearingDown, self.livePlugins.isEmpty else { return }
            if AppActorPlugin.shared.delegate === self {
                AppActorPlugin.shared.delegate = nil
                AppActorPlugin.shared.stopEventListening()
            }
            if AppActorUIPlugin.shared.delegate === self {
                AppActorUIPlugin.shared.delegate = nil
            }
        }
    }

    func failUndeliveredRequest(_ eventName: String, json: String) {
        if eventName == AppActorCapacitorPlugin.identityTokenRequestedEvent {
            failIdentityTokenRequest(json: json, message: AppActorCapacitorPlugin.noIdentityTokenListenerError)
            return
        }
        guard eventName == "screen_action_requested" || eventName == "screen_url_open_requested",
              let object = Self.parseJsonObject(json),
              let callId = Self.trimmedNonBlankString(object["call_id"]) else { return }

        let method: String
        var response: [String: Any] = ["call_id": callId]
        if eventName == "screen_action_requested" {
            method = "complete_screen_action"
            response["action_id"] = Self.trimmedNonBlankString(object["action_id"])
            response["status"] = "unavailable"
        } else {
            method = "complete_url_open"
            response["opened"] = false
        }
        guard let payload = Self.encodeObject(response) else { return }
        Task { @MainActor in
            _ = await AppActorUIPlugin.shared.execute(method: method, withJson: payload)
        }
    }

    func failIdentityTokenRequest(json: String, message: String) {
        guard let object = Self.parseJsonObject(json),
              let callId = Self.trimmedNonBlankString(object["call_id"]) else {
            return
        }
        if let identityTokenFailureHandler {
            identityTokenFailureHandler(callId, message)
            return
        }
        guard let payload = Self.encodeObject(["call_id": callId, "error": message]) else { return }
        Task { @MainActor in
            _ = await AppActorPlugin.shared.execute(
                method: "complete_identity_token_request",
                withJson: payload
            )
        }
    }

    private func claimEvents() {
        AppActorPlugin.shared.delegate = self
        AppActorUIPlugin.shared.delegate = self
        Task { @MainActor in
            AppActorPlugin.shared.startEventListening()
        }
    }

    func appActorPlugin(_ plugin: AppActorPlugin, didReceiveEvent eventName: String, withJson jsonString: String) {
        if eventName == AppActorCapacitorPlugin.identityTokenRequestedEvent {
            lock.lock()
            let target = identityTokenProviderOwner?.plugin
            lock.unlock()
            guard let target else {
                failIdentityTokenRequest(
                    json: jsonString,
                    message: AppActorCapacitorPlugin.noIdentityTokenListenerError
                )
                return
            }
            target.forward(eventName, json: jsonString)
            return
        }
        for target in livePlugins {
            target.forward(eventName, json: jsonString)
        }
    }

    func appActorUIPlugin(_ plugin: AppActorUIPlugin, didReceiveEvent eventName: String, withJson jsonString: String) {
        let target: AppActorCapacitorPlugin?
        switch eventName {
        case "screen_action_requested":
            let name = Self.trimmedNonBlankString(Self.parseJsonObject(jsonString)?["name"])
            target = lock.withLock { name.flatMap { actionOwners[$0]?.plugin } }
        case "screen_url_open_requested":
            target = lock.withLock { urlOpenerOwner?.plugin }
        default:
            for target in livePlugins {
                target.forward(eventName, json: jsonString)
            }
            return
        }
        guard let target else {
            failUndeliveredRequest(eventName, json: jsonString)
            return
        }
        target.forward(eventName, json: jsonString)
    }

    private static func encodeObject(_ object: [String: Any]) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private static func parseJsonObject(_ json: String) -> [String: Any]? {
        guard let data = json.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        return object
    }

    private static func trimmedNonBlankString(_ value: Any?) -> String? {
        guard let raw = value as? String else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func strictBool(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber,
              CFGetTypeID(number) == CFBooleanGetTypeID() else {
            return nil
        }
        return number.boolValue
    }

    private static func isErrorEnvelope(_ response: String) -> Bool {
        guard let object = parseJsonObject(response),
              let error = object["error"] else {
            return false
        }
        return !(error is NSNull)
    }
}
