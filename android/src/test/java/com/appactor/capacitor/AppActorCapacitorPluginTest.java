package com.appactor.capacitor;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import androidx.appcompat.app.AppCompatActivity;
import com.appactor.plugin.AppActorPlugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;
import kotlin.coroutines.CoroutineContext;
import kotlinx.coroutines.Dispatchers;
import kotlinx.coroutines.JobKt;
import org.junit.Test;

public class AppActorCapacitorPluginTest {

    private static final List<String> REMOVED_COMMANDS = Arrays.asList(
        "update_attribution",
        "set_push_token",
        "collect_iab_tcf_consent",
        "collect_attribution_from_url",
        "set_ad_consent",
        "enable_install_referrer"
    );

    private static final List<String> INTEGRATION_COMMANDS = Arrays.asList(
        "set_integration_consent",
        "set_integration_identifier",
        "set_integration_identifiers",
        "clear_integration_identifier",
        "collect_device_identifiers"
    );

    private static final Pattern CODE_1002 = Pattern.compile("\"code\"\\s*:\\s*1002");
    private static final Pattern CODE_1003 = Pattern.compile("\"code\"\\s*:\\s*1003");

    @Test
    public void registersUnderTheJavaScriptName() {
        CapacitorPlugin plugin = AppActorCapacitorPlugin.class.getAnnotation(CapacitorPlugin.class);

        assertNotNull(plugin);
        assertEquals("AppActor", plugin.name());
    }

    @Test
    public void exposesExecuteAsAPromise() throws NoSuchMethodException {
        PluginMethod execute = AppActorCapacitorPlugin.class.getMethod("execute", PluginCall.class).getAnnotation(
            PluginMethod.class
        );

        assertNotNull(execute);
        assertEquals(PluginMethod.RETURN_PROMISE, execute.returnType());
    }

    @Test
    public void executeRejectsWhenMethodIsMissing() {
        RecordingPlugin plugin = new RecordingPlugin();
        StubPluginCall call = new StubPluginCall(null, "{}");

        plugin.execute(call);

        assertEquals("AppActor.execute needs a method name.", call.rejectedMessage);
        assertNull(plugin.lastResponse);
    }

    @Test
    public void executeRejectsAllRemovedCommandsWithCode1003ThroughNativeRouter() {
        RecordingPlugin plugin = new RecordingPlugin();
        List<String> registered = AppActorPlugin.INSTANCE.getRegisteredMethods();

        for (String method : REMOVED_COMMANDS) {
            assertFalse("Removed method must not be registered: " + method, registered.contains(method));
            plugin.lastResponse = null;
            StubPluginCall call = new StubPluginCall(method, "{}");

            plugin.execute(call);

            assertNull("Removed method must resolve with error envelope, not reject: " + method, call.rejectedMessage);
            assertNotNull("Expected JSON envelope for " + method, plugin.lastResponse);
            assertTrue(
                "Expected code 1003 for " + method + ", got: " + plugin.lastResponse,
                CODE_1003.matcher(plugin.lastResponse).find()
            );
            assertTrue(
                "Expected error envelope for " + method + ", got: " + plugin.lastResponse,
                plugin.lastResponse.contains("\"error\"")
            );
            assertFalse(
                "Unexpected success envelope for " + method + ", got: " + plugin.lastResponse,
                plugin.lastResponse.contains("\"success\"")
            );
        }
    }

    @Test
    public void executeDispatchesIntegrationCommandsAndRejectsDisallowedKeys() {
        RecordingPlugin plugin = new RecordingPlugin();
        List<String> registered = AppActorPlugin.INSTANCE.getRegisteredMethods();

        for (String method : INTEGRATION_COMMANDS) {
            assertTrue("Integration method must be registered: " + method, registered.contains(method));
            plugin.lastResponse = null;
            StubPluginCall call = new StubPluginCall(method, "{}");

            plugin.execute(call);

            assertNull("Integration method must resolve with envelope: " + method, call.rejectedMessage);
            assertNotNull("Expected JSON envelope for " + method, plugin.lastResponse);
            assertFalse(
                "Integration method must not return 1003 for " + method + ", got: " + plugin.lastResponse,
                CODE_1003.matcher(plugin.lastResponse).find()
            );
        }

        List<String> disallowedPayloads = Arrays.asList(
            "{\"identifier\":\"gps_adid\",\"value\":\"123e4567-e89b-12d3-a456-426614174000\"}",
            "{\"identifier\":\"meta_external_id\",\"value\":\"srv_123\"}"
        );
        for (String payload : disallowedPayloads) {
            plugin.lastResponse = null;
            StubPluginCall call = new StubPluginCall("set_integration_identifier", payload);

            plugin.execute(call);

            assertNull(call.rejectedMessage);
            assertNotNull(plugin.lastResponse);
            assertTrue(
                "Expected code 1002 for " + payload + ", got: " + plugin.lastResponse,
                CODE_1002.matcher(plugin.lastResponse).find()
            );
        }
    }

    @Test
    public void executeResolvesGetSdkVersionFromNativeRouter() {
        RecordingPlugin plugin = new RecordingPlugin();
        StubPluginCall call = new StubPluginCall("get_sdk_version", "{}");

        plugin.execute(call);

        assertNull(call.rejectedMessage);
        assertNotNull(plugin.lastResponse);
        assertTrue("Expected success envelope, got: " + plugin.lastResponse, plugin.lastResponse.contains("\"success\""));
        assertFalse("Unexpected error envelope, got: " + plugin.lastResponse, plugin.lastResponse.contains("\"error\""));
    }

    @Test
    public void executeRoutesUiBridgeInfoAndCapabilitiesToUiPlugin() {
        RecordingPlugin plugin = new RecordingPlugin();

        StubPluginCall infoCall = new StubPluginCall("get_ui_bridge_info", "{}");
        plugin.execute(infoCall);
        assertNull(infoCall.rejectedMessage);
        assertNotNull(plugin.lastResponse);
        assertTrue("Expected success envelope, got: " + plugin.lastResponse, plugin.lastResponse.contains("\"success\""));
        assertTrue(
            "Expected android platform, got: " + plugin.lastResponse,
            plugin.lastResponse.contains("\"platform\":\"android\"")
        );
        assertTrue(
            "Expected contract_version 1, got: " + plugin.lastResponse,
            plugin.lastResponse.contains("\"contract_version\":1")
        );

        plugin.lastResponse = null;
        StubPluginCall checkCall = new StubPluginCall(
            "check_ui_capabilities",
            "{\"required\":[\"modal_presentation\",\"unknown_cap\"]}"
        );
        plugin.execute(checkCall);
        assertNull(checkCall.rejectedMessage);
        assertNotNull(plugin.lastResponse);
        assertTrue("Expected supported false, got: " + plugin.lastResponse, plugin.lastResponse.contains("\"supported\":false"));
        assertTrue("Expected unknown_cap in missing, got: " + plugin.lastResponse, plugin.lastResponse.contains("unknown_cap"));
    }

    @Test
    public void routesScreenActionOwnershipAndShortCircuitsNonOwnerUnregister() {
        RecordingPlugin owner = new RecordingPlugin();
        RecordingPlugin other = new RecordingPlugin();

        StubPluginCall registerFirst = new StubPluginCall("register_screen_action", "{\"name\":\" open_help \"}");
        owner.execute(registerFirst);
        assertNull(registerFirst.rejectedMessage);
        assertNotNull(owner.lastResponse);

        // Second plugin takes ownership of the same trimmed action name.
        StubPluginCall registerSecond = new StubPluginCall("register_screen_action", "{\"name\":\"open_help\"}");
        other.execute(registerSecond);
        assertNull(registerSecond.rejectedMessage);
        assertNotNull(other.lastResponse);

        AppActorCapacitorPlugin.fanOutUiEvent(
            "screen_action_requested",
            "{\"call_id\":\"c_1\",\"name\":\"open_help\"}"
        );
        assertEquals(0, owner.forwardedEvents.size());
        assertEquals(1, other.forwardedEvents.size());

        // Non-owner unregister short-circuits with {"success":true} without wiping the active owner.
        owner.lastResponse = null;
        StubPluginCall nonOwnerUnregister = new StubPluginCall("unregister_screen_action", "{\"name\":\" open_help \"}");
        owner.execute(nonOwnerUnregister);
        assertNull(nonOwnerUnregister.rejectedMessage);
        assertEquals("{\"success\":true}", owner.lastResponse);

        AppActorCapacitorPlugin.fanOutUiEvent(
            "screen_action_requested",
            "{\"call_id\":\"c_2\",\"name\":\"open_help\"}"
        );
        assertEquals(0, owner.forwardedEvents.size());
        assertEquals(2, other.forwardedEvents.size());

        // After unregister, native receives unavailable and the old owner receives no more events.
        StubPluginCall ownerUnregister = new StubPluginCall("unregister_screen_action", "{\"name\":\"open_help\"}");
        other.execute(ownerUnregister);
        AppActorCapacitorPlugin.fanOutUiEvent(
            "screen_action_requested",
            "{\"call_id\":\"c_3\",\"name\":\"open_help\"}"
        );
        assertEquals(2, other.forwardedEvents.size());
    }

    @Test
    public void screenCallbacksAreReleasedOnlyByTheirOwnerOnReloadRemoveAllAndDestroy() {
        RecordingPlugin owner = new RecordingPlugin();
        RecordingPlugin other = new RecordingPlugin();
        for (int i = 0; i < 3; i++) {
            owner.forwardedEvents.clear();
            owner.execute(new StubPluginCall("register_screen_action", "{\"name\":\"help\"}"));
            owner.execute(new StubPluginCall("set_url_opener_enabled", "{\"enabled\":true}"));
            other.removeAllListeners();
            requestScreenCallbacks();
            assertEquals(2, owner.forwardedEvents.size());

            if (i == 0) {
                owner.removeAllListeners();
            } else if (i == 1) {
                StubPluginCall call = new StubPluginCall(null, "{}");
                owner.removeAllListeners(call);
                assertTrue(call.resolved);
            } else {
                owner.handleOnDestroy();
            }
            requestScreenCallbacks();
            assertEquals(2, owner.forwardedEvents.size());
            assertTrue(other.forwardedEvents.isEmpty());
        }
    }

    private static void requestScreenCallbacks() {
        AppActorCapacitorPlugin.fanOutUiEvent(
            "screen_action_requested",
            "{\"call_id\":\"c_1\",\"action_id\":\"a_1\",\"name\":\"help\"}"
        );
        AppActorCapacitorPlugin.fanOutUiEvent("screen_url_open_requested", "{\"call_id\":\"u_1\",\"url\":\"app://help\"}");
    }

    @Test
    public void identityTokenRemoveAllListenersReleasesOwnershipAndFailsFastWithoutOwner() {
        List<String> failures = new ArrayList<>();
        AppActorCapacitorPlugin.identityTokenFailureHandler = (callId, error) -> failures.add(callId + ":" + error);
        try {
            RecordingPlugin owner = new RecordingPlugin();
            RecordingPlugin other = new RecordingPlugin();

            StubPluginCall enable = new StubPluginCall("set_identity_token_provider_enabled", "{\"enabled\":true}");
            owner.execute(enable);

            // Non-owner removeAllListeners leaves owner intact.
            other.removeAllListeners();
            AppActorCapacitorPlugin.fanOutEvent(
                "identity_token_requested",
                "{\"call_id\":\"c_owner_ok\",\"force_refresh\":false}"
            );
            assertEquals(1, owner.forwardedEvents.size());
            assertTrue(failures.isEmpty());

            // No-arg removeAllListeners (WebView reload via Bridge.reset()) releases ownership.
            owner.removeAllListeners();
            AppActorCapacitorPlugin.fanOutEvent(
                "identity_token_requested",
                "{\"call_id\":\"c_after_reload\",\"force_refresh\":false}"
            );
            assertEquals(1, owner.forwardedEvents.size());
            assertEquals(Arrays.asList("c_after_reload:No identity token listener is attached"), failures);

            // PluginCall overload also resolves and releases ownership.
            owner.execute(new StubPluginCall("set_identity_token_provider_enabled", "{\"enabled\":true}"));
            StubPluginCall removeAllCall = new StubPluginCall(null, "{}");
            owner.removeAllListeners(removeAllCall);
            assertTrue(removeAllCall.resolved);
            AppActorCapacitorPlugin.fanOutEvent(
                "identity_token_requested",
                "{\"call_id\":\"c_after_call\",\"force_refresh\":false}"
            );
            assertEquals(
                Arrays.asList(
                    "c_after_reload:No identity token listener is attached",
                    "c_after_call:No identity token listener is attached"
                ),
                failures
            );
        } finally {
            AppActorCapacitorPlugin.identityTokenFailureHandler = null;
        }
    }

    private static final class RecordingPlugin extends AppActorCapacitorPlugin {

        String lastResponse;
        final List<String> forwardedEvents = new ArrayList<>();

        @Override
        public AppCompatActivity getActivity() {
            return null;
        }

        @Override
        void runOnMainThread(Runnable action) {
            action.run();
        }

        @Override
        CoroutineContext dispatchContext() {
            return Dispatchers.getUnconfined().plus(JobKt.Job(null));
        }

        @Override
        void respond(PluginCall call, String response) {
            this.lastResponse = response;
        }

        @Override
        void forward(String eventName, String json) {
            this.forwardedEvents.add(eventName + ":" + json);
        }
    }

    private static final class StubPluginCall extends PluginCall {

        private final Map<String, String> values = new HashMap<>();
        String rejectedMessage;
        boolean resolved;

        StubPluginCall(String method, String payload) {
            super(null, "AppActor", "test-callback", "execute", null);
            if (method != null) {
                values.put("method", method);
            }
            if (payload != null) {
                values.put("payload", payload);
            }
        }

        @Override
        public String getString(String name) {
            return values.get(name);
        }

        @Override
        public String getString(String name, String defaultValue) {
            String value = values.get(name);
            return value != null ? value : defaultValue;
        }

        @Override
        public void reject(String msg) {
            this.rejectedMessage = msg;
        }

        @Override
        public void resolve() {
            this.resolved = true;
        }
    }
}
