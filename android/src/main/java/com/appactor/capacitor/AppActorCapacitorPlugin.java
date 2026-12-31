package com.appactor.capacitor;

import com.appactor.plugin.AppActorPlugin;
import com.appactor.plugin.events.PluginEventListener;
import com.appactor.ui.plugin.AppActorUIPlugin;
import com.appactor.ui.plugin.UiPluginEventListener;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.WeakHashMap;
import java.util.concurrent.CancellationException;
import kotlin.ResultKt;
import kotlin.coroutines.Continuation;
import kotlin.coroutines.CoroutineContext;
import kotlin.coroutines.intrinsics.IntrinsicsKt;
import kotlinx.coroutines.Dispatchers;
import kotlinx.coroutines.JobKt;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Bridges the AppActor Android SDK to JavaScript.
 *
 * <p>Every SDK call goes through {@code appactor-plugin}'s JSON dispatcher, the same one the Flutter and React Native
 * SDKs use; this class only moves strings across the Capacitor bridge.
 */
@CapacitorPlugin(name = "AppActor")
public class AppActorCapacitorPlugin extends Plugin {

    /** The SDK's "unknown error" code, for a request that ended without a result. */
    private static final int UNFINISHED_ERROR_CODE = 2099;

    private static final String SUCCESS_TRUE_ENVELOPE = "{\"success\":true}";
    private static final String NO_IDENTITY_TOKEN_LISTENER_ERROR = "No identity token listener is attached";
    private static final String EVENT_IDENTITY_TOKEN_REQUESTED = "identity_token_requested";
    private static final String EVENT_SCREEN_ACTION_REQUESTED = "screen_action_requested";
    private static final String EVENT_SCREEN_URL_OPEN_REQUESTED = "screen_url_open_requested";

    /** The UI bridge methods handled by {@code AppActorUIPlugin}. */
    private static final Set<String> UI_METHODS = Collections.unmodifiableSet(
        new HashSet<>(
            Arrays.asList(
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
            )
        )
    );

    /** Every live plugin instance, one per Capacitor bridge. Also guards callback ownership state. */
    private static final Set<AppActorCapacitorPlugin> PLUGINS = Collections.synchronizedSet(
        Collections.newSetFromMap(new WeakHashMap<>())
    );

    private static final Map<String, WeakReference<AppActorCapacitorPlugin>> ACTION_OWNERS = new HashMap<>();
    private static WeakReference<AppActorCapacitorPlugin> urlOpenerOwner;
    private static WeakReference<AppActorCapacitorPlugin> identityTokenProviderOwner;

    // Bridge.reset() can run while registration calls from the old page are queued on the main thread.
    private volatile long listenerGeneration;

    interface IdentityTokenFailureHandler {
        void fail(String callId, String error);
    }

    static volatile IdentityTokenFailureHandler identityTokenFailureHandler;

    /** {@code AppActorPlugin} has a single listener slot for the whole process; this fans its events out. */
    private static final PluginEventListener FAN_OUT = AppActorCapacitorPlugin::fanOutEvent;

    /** {@code AppActorUIPlugin} has a single listener slot for the whole process; this routes its events. */
    private static final UiPluginEventListener UI_FAN_OUT = AppActorCapacitorPlugin::fanOutUiEvent;

    private enum ClaimKind {
        NONE,
        ACTION,
        URL_OPENER,
        IDENTITY_TOKEN_PROVIDER
    }

    private static final class OwnershipDecision {
        final boolean shortCircuit;
        final ClaimKind claimKind;
        final String actionName;

        OwnershipDecision(boolean shortCircuit, ClaimKind claimKind, String actionName) {
            this.shortCircuit = shortCircuit;
            this.claimKind = claimKind;
            this.actionName = actionName;
        }

        static final OwnershipDecision FORWARD = new OwnershipDecision(false, ClaimKind.NONE, null);
        static final OwnershipDecision SHORT_CIRCUIT = new OwnershipDecision(true, ClaimKind.NONE, null);
    }

    static void fanOutEvent(String eventName, String json) {
        if (EVENT_IDENTITY_TOKEN_REQUESTED.equals(eventName)) {
            AppActorCapacitorPlugin target;
            synchronized (PLUGINS) {
                target = liveOwnerLocked(identityTokenProviderOwner);
                if (target == null) {
                    identityTokenProviderOwner = null;
                }
            }
            if (target == null) {
                failIdentityTokenRequest(json, NO_IDENTITY_TOKEN_LISTENER_ERROR);
                return;
            }
            target.forward(eventName, json);
            return;
        }
        List<AppActorCapacitorPlugin> plugins;
        synchronized (PLUGINS) {
            plugins = new ArrayList<>(PLUGINS);
        }
        for (AppActorCapacitorPlugin plugin : plugins) {
            plugin.forward(eventName, json);
        }
    }

    static void fanOutUiEvent(String eventName, String json) {
        AppActorCapacitorPlugin target;
        if (EVENT_SCREEN_ACTION_REQUESTED.equals(eventName)) {
            JSONObject obj = parseJsonObject(json);
            String name = obj != null ? trimmedNonBlankString(obj, "name") : null;
            synchronized (PLUGINS) {
                target = liveOwnerLocked(ACTION_OWNERS.get(name));
            }
        } else if (EVENT_SCREEN_URL_OPEN_REQUESTED.equals(eventName)) {
            synchronized (PLUGINS) {
                target = liveOwnerLocked(urlOpenerOwner);
            }
        } else {
            fanOutEvent(eventName, json);
            return;
        }
        if (target == null) {
            failUiRequest(eventName, json);
            return;
        }
        target.forward(eventName, json);
    }

    private OwnershipDecision prepareOwnershipCall(String method, String payload, long generation) {
        if ("register_screen_action".equals(method)) {
            JSONObject obj = parseJsonObject(payload);
            String name = obj != null ? trimmedNonBlankString(obj, "name") : null;
            if (name == null) {
                return OwnershipDecision.FORWARD;
            }
            synchronized (PLUGINS) {
                if (generation != listenerGeneration) {
                    return OwnershipDecision.SHORT_CIRCUIT;
                }
                ACTION_OWNERS.put(name, new WeakReference<>(this));
            }
            return new OwnershipDecision(false, ClaimKind.ACTION, name);
        }
        if ("unregister_screen_action".equals(method)) {
            JSONObject obj = parseJsonObject(payload);
            String name = obj != null ? trimmedNonBlankString(obj, "name") : null;
            if (name == null) {
                return OwnershipDecision.FORWARD;
            }
            synchronized (PLUGINS) {
                if (generation != listenerGeneration) {
                    return OwnershipDecision.SHORT_CIRCUIT;
                }
                AppActorCapacitorPlugin owner = liveOwnerLocked(ACTION_OWNERS.get(name));
                if (owner != null && owner != this) {
                    return OwnershipDecision.SHORT_CIRCUIT;
                }
                ACTION_OWNERS.remove(name);
            }
            return OwnershipDecision.FORWARD;
        }
        if ("set_url_opener_enabled".equals(method)) {
            JSONObject obj = parseJsonObject(payload);
            Boolean enabled = obj != null ? strictBoolean(obj, "enabled") : null;
            if (enabled == null) {
                return OwnershipDecision.FORWARD;
            }
            synchronized (PLUGINS) {
                if (generation != listenerGeneration) {
                    return OwnershipDecision.SHORT_CIRCUIT;
                }
                if (enabled) {
                    urlOpenerOwner = new WeakReference<>(this);
                    return new OwnershipDecision(false, ClaimKind.URL_OPENER, null);
                }
                AppActorCapacitorPlugin owner = liveOwnerLocked(urlOpenerOwner);
                if (owner != null && owner != this) {
                    return OwnershipDecision.SHORT_CIRCUIT;
                }
                urlOpenerOwner = null;
            }
            return OwnershipDecision.FORWARD;
        }
        if ("set_identity_token_provider_enabled".equals(method)) {
            JSONObject obj = parseJsonObject(payload);
            Boolean enabled = obj != null ? strictBoolean(obj, "enabled") : null;
            if (enabled == null) {
                return OwnershipDecision.FORWARD;
            }
            synchronized (PLUGINS) {
                if (generation != listenerGeneration) {
                    return OwnershipDecision.SHORT_CIRCUIT;
                }
                if (enabled) {
                    identityTokenProviderOwner = new WeakReference<>(this);
                    return new OwnershipDecision(false, ClaimKind.IDENTITY_TOKEN_PROVIDER, null);
                }
                AppActorCapacitorPlugin owner = liveOwnerLocked(identityTokenProviderOwner);
                if (owner != null && owner != this) {
                    return OwnershipDecision.SHORT_CIRCUIT;
                }
                identityTokenProviderOwner = null;
            }
            return OwnershipDecision.FORWARD;
        }
        return OwnershipDecision.FORWARD;
    }

    private void finishOwnershipCall(OwnershipDecision decision, String response) {
        if (decision.claimKind == ClaimKind.NONE || !isErrorEnvelope(response)) {
            return;
        }
        synchronized (PLUGINS) {
            if (decision.claimKind == ClaimKind.ACTION) {
                if (liveOwnerLocked(ACTION_OWNERS.get(decision.actionName)) == this) {
                    ACTION_OWNERS.remove(decision.actionName);
                }
            } else if (decision.claimKind == ClaimKind.URL_OPENER) {
                if (liveOwnerLocked(urlOpenerOwner) == this) {
                    urlOpenerOwner = null;
                }
            } else if (decision.claimKind == ClaimKind.IDENTITY_TOKEN_PROVIDER) {
                if (liveOwnerLocked(identityTokenProviderOwner) == this) {
                    identityTokenProviderOwner = null;
                }
            }
        }
    }

    private void releaseCallbacks() {
        List<String> names = new ArrayList<>();
        boolean disableUrl;
        boolean disableIdentity;
        synchronized (PLUGINS) {
            listenerGeneration++;
            Iterator<Map.Entry<String, WeakReference<AppActorCapacitorPlugin>>> it = ACTION_OWNERS.entrySet().iterator();
            while (it.hasNext()) {
                Map.Entry<String, WeakReference<AppActorCapacitorPlugin>> entry = it.next();
                AppActorCapacitorPlugin owner = entry.getValue().get();
                if (owner == null || owner == this) {
                    names.add(entry.getKey());
                    it.remove();
                }
            }
            AppActorCapacitorPlugin urlOwner = liveOwnerLocked(urlOpenerOwner);
            disableUrl = urlOpenerOwner != null && (urlOwner == this || urlOwner == null);
            if (disableUrl) {
                urlOpenerOwner = null;
            }
            disableIdentity = liveOwnerLocked(identityTokenProviderOwner) == this;
            if (disableIdentity) {
                identityTokenProviderOwner = null;
            }
        }
        if (names.isEmpty() && !disableUrl && !disableIdentity) {
            return;
        }
        Runnable release = () -> {
            // Native registrations are process-wide. A new owner may have claimed one since the reset.
            for (String name : names) {
                synchronized (PLUGINS) {
                    if (liveOwnerLocked(ACTION_OWNERS.get(name)) != null) {
                        continue;
                    }
                }
                executeIgnoringResult("unregister_screen_action", "{\"name\":" + JSONObject.quote(name) + "}");
            }
            boolean urlUnowned;
            boolean identityUnowned;
            synchronized (PLUGINS) {
                urlUnowned = liveOwnerLocked(urlOpenerOwner) == null;
                identityUnowned = liveOwnerLocked(identityTokenProviderOwner) == null;
            }
            if (disableUrl && urlUnowned) {
                executeIgnoringResult("set_url_opener_enabled", "{\"enabled\":false}");
            }
            if (disableIdentity && identityUnowned) {
                executeIgnoringResult("set_identity_token_provider_enabled", "{\"enabled\":false}");
            }
        };
        if (getBridge() != null) {
            runOnMainThread(release);
        } else {
            release.run();
        }
    }

    private static AppActorCapacitorPlugin liveOwnerLocked(WeakReference<AppActorCapacitorPlugin> ref) {
        return ref != null ? ref.get() : null;
    }

    private static JSONObject parseJsonObject(String json) {
        if (json == null) {
            return null;
        }
        try {
            return new JSONObject(json);
        } catch (JSONException ignored) {
            return null;
        }
    }

    private static String trimmedNonBlankString(JSONObject obj, String key) {
        Object raw = obj.opt(key);
        if (!(raw instanceof String)) {
            return null;
        }
        String trimmed = ((String) raw).trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static Boolean strictBoolean(JSONObject obj, String key) {
        Object raw = obj.opt(key);
        return raw instanceof Boolean ? (Boolean) raw : null;
    }

    private static boolean isErrorEnvelope(String response) {
        JSONObject obj = parseJsonObject(response);
        return obj != null && obj.has("error") && !obj.isNull("error");
    }

    @Override
    public void load() {
        AppActorPlugin.INSTANCE.setContext(getContext());
        PLUGINS.add(this);
        claimEvents();
    }

    /**
     * Runs one SDK method. Resolves with {@code { response }}, the dispatcher's JSON envelope ({@code {"success": …}}
     * or {@code {"error": …}}), so SDK errors travel as data rather than rejections.
     */
    @PluginMethod
    public void execute(PluginCall call) {
        String method = call.getString("method");
        if (method == null || method.isEmpty()) {
            call.reject("AppActor.execute needs a method name.");
            return;
        }
        String payload = call.getString("payload", "{}");
        long generation = listenerGeneration;
        runOnMainThread(() -> dispatch(call, method, payload, generation));
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        // Another AppActor host in the process (a Flutter or React Native module) may have taken or cleared the slot.
        claimEvents();
    }

    @Override
    public void removeAllListeners() {
        releaseCallbacks();
        super.removeAllListeners();
    }

    @Override
    @PluginMethod(returnType = PluginMethod.RETURN_PROMISE)
    public void removeAllListeners(PluginCall call) {
        releaseCallbacks();
        super.removeAllListeners(call);
    }

    @Override
    protected void handleOnDestroy() {
        PLUGINS.remove(this);
        releaseCallbacks();
        // With no bridge left, hand the slots back, as the React Native SDK does on teardown.
        if (PLUGINS.isEmpty()) {
            if (AppActorPlugin.INSTANCE.getEventListener() == FAN_OUT) {
                AppActorPlugin.INSTANCE.setEventListener(null);
                AppActorPlugin.INSTANCE.stopEventListening();
            }
            if (AppActorUIPlugin.INSTANCE.getEventListener() == UI_FAN_OUT) {
                AppActorUIPlugin.INSTANCE.setEventListener(null);
            }
        }
        super.handleOnDestroy();
    }

    private static void failUiRequest(String eventName, String json) {
        JSONObject obj = parseJsonObject(json);
        String callId = obj != null ? trimmedNonBlankString(obj, "call_id") : null;
        if (callId == null) {
            return;
        }
        try {
            JSONObject response = new JSONObject().put("call_id", callId);
            if (EVENT_SCREEN_ACTION_REQUESTED.equals(eventName)) {
                response.put("action_id", trimmedNonBlankString(obj, "action_id"));
                response.put("status", "unavailable");
                executeIgnoringResult("complete_screen_action", response.toString());
            } else if (EVENT_SCREEN_URL_OPEN_REQUESTED.equals(eventName)) {
                response.put("opened", false);
                executeIgnoringResult("complete_url_open", response.toString());
            }
        } catch (JSONException ignored) {}
    }

    private static void failIdentityTokenRequest(String json, String message) {
        JSONObject obj = parseJsonObject(json);
        String callId = obj != null ? trimmedNonBlankString(obj, "call_id") : null;
        if (callId == null) {
            return;
        }
        IdentityTokenFailureHandler handler = identityTokenFailureHandler;
        if (handler != null) {
            handler.fail(callId, message);
            return;
        }
        String payload;
        try {
            payload = new JSONObject().put("call_id", callId).put("error", message).toString();
        } catch (JSONException ignored) {
            return;
        }
        executeIgnoringResult("complete_identity_token_request", payload);
    }

    private static void executeIgnoringResult(String method, String payload) {
        CoroutineContext context = Dispatchers.getMain().plus(JobKt.Job(null));
        Continuation<String> ignore = new Continuation<>() {
            @Override
            public CoroutineContext getContext() {
                return context;
            }

            @Override
            public void resumeWith(Object result) {}
        };
        try {
            if (UI_METHODS.contains(method)) {
                AppActorUIPlugin.INSTANCE.execute(method, payload, ignore);
            } else {
                AppActorPlugin.INSTANCE.execute(method, payload, ignore);
            }
        } catch (Exception ignored) {}
    }

    private void claimEvents() {
        AppActorPlugin.INSTANCE.setActivity(getActivity());
        AppActorPlugin.INSTANCE.setEventListener(FAN_OUT);
        AppActorUIPlugin.INSTANCE.setActivity(getActivity());
        AppActorUIPlugin.INSTANCE.setEventListener(UI_FAN_OUT);
        // Installs the SDK's log handler too.
        AppActorPlugin.INSTANCE.startEventListening();
    }

    void runOnMainThread(Runnable action) {
        getBridge().executeOnMainThread(action);
    }

    CoroutineContext dispatchContext() {
        return Dispatchers.getMain().plus(JobKt.Job(null));
    }

    /**
     * Runs the dispatcher's suspend entry point on the main thread. Its callback entry point never calls back when a
     * request ends in a CancellationException (a Google Play connection timeout does), which would leave the
     * JavaScript promise pending forever; here every outcome settles the call.
     */
    private void dispatch(PluginCall call, String method, String payload, long generation) {
        OwnershipDecision decision = prepareOwnershipCall(method, payload, generation);
        if (decision.shortCircuit) {
            respond(call, SUCCESS_TRUE_ENVELOPE);
            return;
        }
        // Google Play Billing and modal screens launch from the current Activity.
        AppActorPlugin.INSTANCE.setActivity(getActivity());
        AppActorUIPlugin.INSTANCE.setActivity(getActivity());
        // Main thread plus a job of its own, as the callback entry point gives each request.
        CoroutineContext context = dispatchContext();
        Continuation<String> completion = new Continuation<>() {
            @Override
            public CoroutineContext getContext() {
                return context;
            }

            @Override
            public void resumeWith(Object result) {
                String response = responseFor(result);
                finishOwnershipCall(decision, response);
                respond(call, response);
            }
        };
        Object result;
        try {
            if (UI_METHODS.contains(method)) {
                result = AppActorUIPlugin.INSTANCE.execute(method, payload, completion);
            } else {
                result = AppActorPlugin.INSTANCE.execute(method, payload, completion);
            }
        } catch (Throwable failure) {
            result = ResultKt.createFailure(failure);
        }
        if (result != IntrinsicsKt.getCOROUTINE_SUSPENDED()) {
            completion.resumeWith(result);
        }
    }

    /** Resolves on the plugin thread, behind any event the SDK emitted during the call: events go through it too. */
    void respond(PluginCall call, String response) {
        JSObject result = new JSObject();
        result.put("response", response);
        getBridge().execute(() -> call.resolve(result));
    }

    /**
     * The dispatcher's envelope, or an error envelope for a request that ended without one: transient when it was
     * cancelled, as a Google Play connection timeout is. Fatal VM errors propagate, as they do from the dispatcher's
     * own entry point.
     */
    private static String responseFor(Object result) {
        try {
            ResultKt.throwOnFailure(result);
            return (String) result;
        } catch (VirtualMachineError fatal) {
            throw fatal;
        } catch (Throwable failure) {
            try {
                JSONObject error = new JSONObject()
                    .put("code", UNFINISHED_ERROR_CODE)
                    .put("message", "The AppActor request did not finish.")
                    .put("detail", (failure instanceof CancellationException ? "transient=true, " : "") + failure);
                return new JSONObject().put("error", error).toString();
            } catch (JSONException impossible) {
                throw new IllegalStateException(impossible);
            }
        }
    }

    /** Delivers an SDK event to JavaScript under its own name, only while something there listens to it. */
    void forward(String eventName, String json) {
        // Capacitor keeps listeners in collections that addListener changes on the plugin thread, so they are read
        // there too; the same thread resolves calls, which keeps an event ahead of the result of the call that
        // caused it.
        getBridge().execute(() -> {
            if (!hasListeners(eventName)) {
                if (EVENT_IDENTITY_TOKEN_REQUESTED.equals(eventName)) {
                    failIdentityTokenRequest(json, NO_IDENTITY_TOKEN_LISTENER_ERROR);
                } else if (
                    EVENT_SCREEN_ACTION_REQUESTED.equals(eventName) || EVENT_SCREEN_URL_OPEN_REQUESTED.equals(eventName)
                ) {
                    failUiRequest(eventName, json);
                }
                return;
            }
            JSObject data = new JSObject();
            data.put("json", json);
            notifyListeners(eventName, data);
        });
    }
}
