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
        "set_permission_handler_enabled",
        "complete_permission_request",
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
        AppActorEventFanOut.shared.releaseIdentityTokenProvider(ownerId: ObjectIdentifier(self))
        if let call {
            super.removeAllListeners(call)
        } else {
            eventListeners?.removeAllObjects()
        }
    }

    deinit {
        AppActorEventFanOut.shared.releaseIfUnused(deallocatingId: ObjectIdentifier(self))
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
            guard let self else {
                if eventName == Self.identityTokenRequestedEvent {
                    AppActorEventFanOut.shared.failIdentityTokenRequest(
                        json: json,
                        message: Self.noIdentityTokenListenerError
                    )
                }
                return
            }
            if eventName == Self.identityTokenRequestedEvent && !self.hasListeners(eventName) {
                AppActorEventFanOut.shared.failIdentityTokenRequest(
                    json: json,
                    message: Self.noIdentityTokenListenerError
                )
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
    case permission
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
    private let actionOwners = NSMapTable<NSString, AppActorCapacitorPlugin>.strongToWeakObjects()
    private weak var permissionOwner: AppActorCapacitorPlugin?
    private weak var urlOpenerOwner: AppActorCapacitorPlugin?
    private weak var identityTokenProviderOwner: AppActorCapacitorPlugin?
    private var identityTokenProviderOwnerId: ObjectIdentifier?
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
            actionOwners.setObject(plugin, forKey: name as NSString)
            lock.unlock()
            return .forward(.action(name))

        case "unregister_screen_action":
            guard let object = Self.parseJsonObject(payload),
                  let name = Self.trimmedNonBlankString(object["name"]) else {
                return .forward(nil)
            }
            lock.lock()
            let key = name as NSString
            if let owner = actionOwners.object(forKey: key), owner !== plugin {
                lock.unlock()
                return .shortCircuit(Self.successTrueEnvelope)
            }
            actionOwners.removeObject(forKey: key)
            lock.unlock()
            return .forward(nil)

        case "set_permission_handler_enabled":
            guard let object = Self.parseJsonObject(payload),
                  let enabled = Self.strictBool(object["enabled"]) else {
                return .forward(nil)
            }
            lock.lock()
            if enabled {
                permissionOwner = plugin
                lock.unlock()
                return .forward(.permission)
            }
            if let owner = permissionOwner, owner !== plugin {
                lock.unlock()
                return .shortCircuit(Self.successTrueEnvelope)
            }
            permissionOwner = nil
            lock.unlock()
            return .forward(nil)

        case "set_url_opener_enabled":
            guard let object = Self.parseJsonObject(payload),
                  let enabled = Self.strictBool(object["enabled"]) else {
                return .forward(nil)
            }
            lock.lock()
            if enabled {
                urlOpenerOwner = plugin
                lock.unlock()
                return .forward(.urlOpener)
            }
            if let owner = urlOpenerOwner, owner !== plugin {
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
                identityTokenProviderOwner = plugin
                identityTokenProviderOwnerId = ObjectIdentifier(plugin)
                lock.unlock()
                return .forward(.identityTokenProvider)
            }
            if let owner = identityTokenProviderOwner, owner !== plugin {
                lock.unlock()
                return .shortCircuit(Self.successTrueEnvelope)
            }
            identityTokenProviderOwner = nil
            identityTokenProviderOwnerId = nil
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
            let key = name as NSString
            if actionOwners.object(forKey: key) === plugin {
                actionOwners.removeObject(forKey: key)
            }
        case .permission:
            if permissionOwner === plugin {
                permissionOwner = nil
            }
        case .urlOpener:
            if urlOpenerOwner === plugin {
                urlOpenerOwner = nil
            }
        case .identityTokenProvider:
            if identityTokenProviderOwner === plugin {
                identityTokenProviderOwner = nil
                identityTokenProviderOwnerId = nil
            }
        }
    }

    func releaseIdentityTokenProvider(ownerId: ObjectIdentifier) {
        lock.lock()
        let shouldDisable = clearIdentityTokenProviderOwnerLocked(ifMatching: ownerId)
        lock.unlock()
        guard shouldDisable else { return }
        Task { @MainActor in
            if self.isIdentityTokenProviderUnowned() {
                _ = await AppActorPlugin.shared.execute(
                    method: "set_identity_token_provider_enabled",
                    withJson: #"{"enabled":false}"#
                )
            }
        }
    }

    /// Hands the delegates back once no bridge is left, as the React Native SDK does on teardown,
    /// so another AppActor host in the process gets its events again.
    func releaseIfUnused(deallocatingId: ObjectIdentifier? = nil) {
        var shouldDisableIdentityTokenProvider = false
        lock.lock()
        pruneDeadActionOwnersLocked()
        if let deallocatingId {
            shouldDisableIdentityTokenProvider = clearIdentityTokenProviderOwnerLocked(ifMatching: deallocatingId)
        }
        lock.unlock()
        Task { @MainActor in
            if shouldDisableIdentityTokenProvider && self.isIdentityTokenProviderUnowned() {
                _ = await AppActorPlugin.shared.execute(
                    method: "set_identity_token_provider_enabled",
                    withJson: #"{"enabled":false}"#
                )
            }
            guard self.livePlugins.isEmpty else { return }
            if AppActorPlugin.shared.delegate === self {
                AppActorPlugin.shared.delegate = nil
                AppActorPlugin.shared.stopEventListening()
            }
            if AppActorUIPlugin.shared.delegate === self {
                AppActorUIPlugin.shared.delegate = nil
            }
        }
    }

    private func clearIdentityTokenProviderOwnerLocked(ifMatching id: ObjectIdentifier) -> Bool {
        guard identityTokenProviderOwnerId == id else { return false }
        identityTokenProviderOwner = nil
        identityTokenProviderOwnerId = nil
        return true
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
        guard let data = try? JSONSerialization.data(
            withJSONObject: ["call_id": callId, "error": message]
        ), let payload = String(data: data, encoding: .utf8) else {
            return
        }
        Task { @MainActor in
            _ = await AppActorPlugin.shared.execute(
                method: "complete_identity_token_request",
                withJson: payload
            )
        }
    }

    private func isIdentityTokenProviderUnowned() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return identityTokenProviderOwner == nil && identityTokenProviderOwnerId == nil
    }

    private func pruneDeadActionOwnersLocked() {
        let keys = actionOwners.keyEnumerator().allObjects.compactMap { $0 as? NSString }
        for key in keys where actionOwners.object(forKey: key) == nil {
            actionOwners.removeObject(forKey: key)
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
            let target = identityTokenProviderOwner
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
        switch eventName {
        case "screen_action_requested":
            guard let object = Self.parseJsonObject(jsonString),
                  let name = Self.trimmedNonBlankString(object["name"]) else {
                return
            }
            lock.lock()
            let target = actionOwners.object(forKey: name as NSString)
            lock.unlock()
            target?.forward(eventName, json: jsonString)
        case "screen_permission_requested":
            lock.lock()
            let target = permissionOwner
            lock.unlock()
            target?.forward(eventName, json: jsonString)
        case "screen_url_open_requested":
            lock.lock()
            let target = urlOpenerOwner
            lock.unlock()
            target?.forward(eventName, json: jsonString)
        default:
            for target in livePlugins {
                target.forward(eventName, json: jsonString)
            }
        }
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
