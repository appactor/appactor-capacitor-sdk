import { readFileSync } from 'node:fs';
import { URL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import commerce from './fixtures/screen-commerce.json';
import type { NativeEvent, NativeListener, NativeRegistration } from './support';
import { deferred, emitNativeEvent as emitSharedNativeEvent, settle, success } from './support';
import type * as Sdk from '../index';

type ExecuteFn = (method: string, payload: string) => Promise<string | null | undefined>;
type AddListenerFn = (eventName: string, listener: NativeListener) => Promise<unknown>;
type Registration = NativeRegistration & { remove: () => Promise<void> };

const mocks = vi.hoisted(() => ({
  platform: 'ios',
  debug: false,
  execute: vi.fn<ExecuteFn>(),
  addListener: vi.fn<AddListenerFn>(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => mocks.platform,
    get DEBUG() {
      return mocks.debug;
    },
  },
  registerPlugin: () => ({
    execute: async ({ method, payload }: { method: string; payload: string }) => ({
      response: await mocks.execute(method, payload),
    }),
    addListener: mocks.addListener,
  }),
  WebPlugin: class {},
}));

const registrations: Registration[] = [];

function emitNativeEvent(event: NativeEvent): void {
  emitSharedNativeEvent(registrations, event);
}

async function loadSdk(): Promise<typeof Sdk> {
  vi.resetModules();
  return import('../index');
}

function readBridgeContract(): {
  ui_bridge: {
    methods: string[];
    events: string[];
    error_codes: Record<string, number>;
  };
} {
  return JSON.parse(readFileSync(new URL('../../contract/bridge.json', import.meta.url), 'utf8'));
}

describe('AppActorUI Capacitor bridge', () => {
  beforeEach(() => {
    mocks.platform = 'ios';
    mocks.debug = false;
    mocks.execute.mockReset();
    mocks.execute.mockResolvedValue(success(null));
    mocks.addListener.mockReset();
    mocks.addListener.mockImplementation(async (eventName, listener) => {
      const registration: Registration = {
        eventName,
        listener,
        remove: vi.fn(async () => {
          registration.removed = true;
        }),
      };
      registrations.push(registration);
      return registration;
    });
    registrations.splice(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('matches contract/bridge.json UI methods, events, and error codes', async () => {
    const contract = readBridgeContract().ui_bridge;
    const { UI_METHOD_NAMES } = await import('../screen-ui');
    const { SDK_EVENTS } = await import('../events');
    const { AppActorError } = await loadSdk();

    expect(Object.values(UI_METHOD_NAMES).sort()).toEqual([...contract.methods].sort());
    expect(new Set(Object.values(UI_METHOD_NAMES)).size).toBe(contract.methods.length);

    const uiEvents = [SDK_EVENTS.screenEvent, SDK_EVENTS.screenActionRequested, SDK_EVENTS.screenUrlOpenRequested];
    expect(uiEvents.sort()).toEqual([...contract.events].sort());

    const errorMap = {
      screen_not_configured: AppActorError.codeScreenNotConfigured,
      screen_timeout: AppActorError.codeScreenTimeout,
      screen_skipped: AppActorError.codeScreenSkipped,
      screen_already_presented: AppActorError.codeScreenAlreadyPresented,
      screen_no_presenter: AppActorError.codeScreenNoPresenter,
      screen_failed: AppActorError.codeScreenFailed,
      unsupported_capability: AppActorError.codeUnsupportedCapability,
      process_lost: AppActorError.codeProcessLost,
    };
    for (const [name, code] of Object.entries(errorMap)) {
      expect(code).toBe(contract.error_codes[name]);
      const err = new AppActorError({ code, message: name });
      expect(err.isScreenError).toBe(true);
      expect(err.isSdkError).toBe(true);
    }
    expect(new AppActorError({ code: AppActorError.codeNetwork, message: 'net' }).isScreenError).toBe(false);
    expect(new AppActorError({ code: 4000, message: 'other' }).isScreenError).toBe(false);
  });

  it('awaits native listener registration before executing UI commands that emit events', async () => {
    const gateByEvent = new Map<string, ReturnType<typeof deferred<Registration>>>();
    const order: string[] = [];

    mocks.addListener.mockImplementation((eventName, listener) => {
      order.push(`addListener:start:${eventName}`);
      const gate = deferred<Registration>();
      gateByEvent.set(eventName, gate);
      const registration: Registration = {
        eventName,
        listener,
        remove: vi.fn(async () => {
          registration.removed = true;
        }),
      };
      registrations.push(registration);
      return gate.promise.then((resolved) => {
        order.push(`addListener:done:${eventName}`);
        return resolved;
      });
    });
    mocks.execute.mockImplementation(async (method) => {
      order.push(`execute:${method}`);
      if (method === 'present_placement' || method === 'present_preview') {
        return success({ presentation_id: `${method}_1` });
      }
      return success(true);
    });

    const { AppActorUI } = await loadSdk();

    const presentCall = AppActorUI.instance.presentPlacement('paywall');
    await settle();
    expect(order).toEqual(['addListener:start:screen_event']);
    gateByEvent.get('screen_event')!.resolve(registrations[0]);
    await presentCall;
    expect(order).toEqual([
      'addListener:start:screen_event',
      'addListener:done:screen_event',
      'execute:present_placement',
    ]);

    order.length = 0;
    const actionCall = AppActorUI.instance.registerScreenAction('open_help', () => ({ status: 'completed' }));
    await settle();
    expect(order).toEqual(['addListener:start:screen_action_requested']);
    gateByEvent.get('screen_action_requested')!.resolve(registrations[1]);
    await actionCall;
    expect(order).toEqual([
      'addListener:start:screen_action_requested',
      'addListener:done:screen_action_requested',
      'execute:register_screen_action',
    ]);

    order.length = 0;
    const urlCall = AppActorUI.instance.registerUrlOpener(() => true);
    await settle();
    expect(order).toEqual(['addListener:start:screen_url_open_requested']);
    gateByEvent.get('screen_url_open_requested')!.resolve(registrations[2]);
    await urlCall;
    expect(order).toEqual([
      'addListener:start:screen_url_open_requested',
      'addListener:done:screen_url_open_requested',
      'execute:set_url_opener_enabled',
    ]);

    // Subsequent presentPreview reuses the already-resolved screen_event registration.
    order.length = 0;
    await AppActorUI.instance.presentPreview('https://app.example/preview');
    expect(order).toEqual(['execute:present_preview']);
  });

  it('blocks presentation on listener failure and retries registration on the next call', async () => {
    mocks.addListener.mockRejectedValueOnce(new Error('transient failure'));
    mocks.execute.mockResolvedValue(success({ presentation_id: 'p_1' }));
    const { AppActorUI, AppActorError } = await loadSdk();

    await expect(AppActorUI.instance.presentPlacement('paywall')).rejects.toMatchObject({
      code: AppActorError.codeNativeBridge,
      message: expect.stringContaining('screen_event'),
    });
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(AppActorUI.instance.isPresenting).toBe(false);

    await AppActorUI.instance.presentPreview('tok_1');
    expect(mocks.addListener).toHaveBeenCalledTimes(2);
    expect(AppActorUI.instance.isPresenting).toBe(true);
  });

  it('does not enable native actions or URL handling without their listeners', async () => {
    const { AppActorUI, AppActorError } = await loadSdk();
    mocks.addListener.mockRejectedValue(new Error('registration failed'));

    await expect(AppActorUI.instance.registerScreenAction('help', () => ({ status: 'completed' }))).rejects.toThrow(
      AppActorError,
    );
    await expect(AppActorUI.instance.registerUrlOpener(() => true)).rejects.toThrow(AppActorError);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('passes collected answers through screen events and action contexts', async () => {
    const { AppActorUI, AppActorScreenEventType } = await loadSdk();
    const answers = { interests: ['music', 'travel'], reminders: false };
    const onEvent = vi.fn();
    AppActorUI.instance.onScreenEvent.listen(onEvent);
    emitNativeEvent({
      name: 'screen_event',
      json: JSON.stringify({ presentation_id: 'p_1', type: 'answers_collected', answers }),
    });
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: AppActorScreenEventType.AnswersCollected, answers }),
    );

    const handler = vi.fn<Sdk.AppActorScreenActionHandler>(() => ({ status: 'completed' }));
    await AppActorUI.instance.registerScreenAction('save', handler);
    for (const value of [answers, undefined]) {
      emitNativeEvent({
        name: 'screen_action_requested',
        json: JSON.stringify({ call_id: 'c_1', name: 'save', answers: value }),
      });
      expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({ answers: value ?? {} }));
    }
  });

  it('encodes fallback screens as base64 and validates configure inputs', async () => {
    const { AppActorUI, AppActorScreenEnvironment } = await loadSdk();
    const large = Uint8Array.from({ length: 40_000 }, (_, i) => (i * 17 + 3) % 256);
    const expected = btoa(Array.from(large, (b) => String.fromCharCode(b)).join(''));

    await AppActorUI.instance.configure({
      environment: AppActorScreenEnvironment.Sandbox,
      appId: 'app_123',
      fallbackScreens: {
        paywall: large,
        onboarding: new Uint8Array([1, 2, 3]).buffer,
      },
    });

    expect(mocks.execute).toHaveBeenCalledWith(
      'configure_ui',
      JSON.stringify({
        environment: 'sandbox',
        app_id: 'app_123',
        fallback_screens: {
          paywall: expected,
          onboarding: 'AQID',
        },
      }),
    );

    await expect(AppActorUI.instance.configure({ fallbackScreens: { '  ': new Uint8Array([1]) } })).rejects.toThrow();
    await expect(AppActorUI.instance.configure({ fallbackScreens: { empty: new Uint8Array(0) } })).rejects.toThrow();
    await expect(AppActorUI.instance.configure({ fallbackScreens: { empty: new ArrayBuffer(0) } })).rejects.toThrow();
    await expect(
      AppActorUI.instance.configure({ environment: 'staging' as typeof AppActorScreenEnvironment.Sandbox }),
    ).rejects.toThrow();
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });

  it('validates preload/present options, buffers early events in order, and cleans up on dismiss or reset', async () => {
    const { AppActor, AppActorUI } = await loadSdk();
    const presentDeferred = deferred<string>();
    mocks.execute.mockImplementation(async (method) => {
      if (method === 'present_placement') {
        return presentDeferred.promise;
      }
      if (method === 'dismiss_screen') {
        return success({ dismissed: true });
      }
      if (method === 'present_preview') {
        return success({ presentation_id: 'p_2' });
      }
      return success(true);
    });

    await expect(AppActorUI.instance.preloadPlacement('   ')).rejects.toThrow();
    await expect(AppActorUI.instance.preloadPlacement('paywall', { timeoutMs: 0 })).rejects.toThrow();
    await expect(AppActorUI.instance.preloadPlacement('paywall', { timeoutMs: 3_600_001 })).rejects.toThrow();
    await expect(AppActorUI.instance.preloadPlacement('paywall', { timeoutMs: 1.5 })).rejects.toThrow();

    await AppActorUI.instance.preloadPlacement('paywall', {
      attributes: { tier: 'pro' },
      timeoutMs: 5000,
    });
    expect(mocks.execute).toHaveBeenCalledWith(
      'preload_placement',
      JSON.stringify({ placement_key: 'paywall', attributes: { tier: 'pro' }, timeout_ms: 5000 }),
    );

    const received: string[] = [];
    const customEvents: Array<{ name?: string; payload?: string }> = [];
    expect(AppActorUI.instance.isPresenting).toBe(false);
    const presenting = AppActorUI.instance.presentPlacement('paywall', {
      animated: false,
      onEvent: (event) => {
        received.push(event.type);
        if (event.type === 'custom_action') {
          customEvents.push({ name: event.name, payload: event.payload });
        }
      },
    });
    await settle();

    // Emit early events before present_placement returns its presentation_id.
    emitNativeEvent({ name: 'screen_event', json: JSON.stringify({ presentation_id: 'p_1', type: 'presented' }) });
    emitNativeEvent({
      name: 'screen_event',
      json: JSON.stringify({ presentation_id: 'p_1', type: 'custom_action', name: 'login_tapped', payload: 'home' }),
    });
    emitNativeEvent({
      name: 'screen_event',
      json: JSON.stringify({ presentation_id: 'p_1', type: 'flow_requested', flow_id: 'upsell' }),
    });
    presentDeferred.resolve(success({ presentation_id: 'p_1' }));

    await expect(presenting).resolves.toBeUndefined();
    expect(AppActorUI.instance.isPresenting).toBe(true);
    expect(received).toEqual(['presented', 'custom_action', 'flow_requested']);
    expect(customEvents).toEqual([{ name: 'login_tapped', payload: 'home' }]);

    emitNativeEvent({ name: 'screen_event', json: JSON.stringify({ presentation_id: 'p_1', type: 'dismissed' }) });
    expect(AppActorUI.instance.isPresenting).toBe(false);
    expect(received).toEqual(['presented', 'custom_action', 'flow_requested', 'dismissed']);

    // AppActor.reset() clears active presentations while preserving app-wide handlers.
    await AppActorUI.instance.registerScreenAction('keep_me', () => ({ status: 'completed', value: 'ok' }));
    await expect(AppActorUI.instance.presentPreview('tok_reset')).resolves.toBeUndefined();
    expect(AppActorUI.instance.isPresenting).toBe(true);
    await AppActor.instance.reset();
    expect(AppActorUI.instance.isPresenting).toBe(false);

    mocks.execute.mockClear();
    emitNativeEvent({
      name: 'screen_action_requested',
      json: JSON.stringify({ call_id: 'c_keep', action_id: 'a_keep', name: 'keep_me', screen_id: 's_1', params: {} }),
    });
    await settle();
    expect(mocks.execute).toHaveBeenCalledWith(
      'complete_screen_action',
      JSON.stringify({ call_id: 'c_keep', action_id: 'a_keep', status: 'completed', value: 'ok' }),
    );
  });

  it('keeps isPresenting false when presentPlacement rejects and flushes unclaimed events to the stream', async () => {
    const { AppActorUI } = await loadSdk();
    const presentDeferred = deferred<string>();
    mocks.execute.mockImplementation(async (method) => {
      if (method === 'present_placement') {
        return presentDeferred.promise;
      }
      return success(true);
    });

    const globalSpy = vi.fn();
    const streamTypes: string[] = [];
    AppActorUI.instance.onEvent = globalSpy;
    AppActorUI.instance.onScreenEvent.listen((event) => streamTypes.push(`${event.presentationId}:${event.type}`));

    const presenting = AppActorUI.instance.presentPlacement('paywall');
    await settle();
    emitNativeEvent({
      name: 'screen_event',
      json: JSON.stringify({ presentation_id: 'p_other', type: 'presented' }),
    });
    presentDeferred.resolve(JSON.stringify({ error: { code: 3006, message: 'failed' } }));

    await expect(presenting).rejects.toMatchObject({ code: 3006 });
    expect(AppActorUI.instance.isPresenting).toBe(false);
    expect(globalSpy).not.toHaveBeenCalled();
    expect(streamTypes).toEqual(['p_other:presented']);
  });

  it('bounds early event buffering per presentation id and id count, and prunes once idle', async () => {
    const { AppActorUI } = await loadSdk();
    const presentDeferred = deferred<string>();
    mocks.execute.mockImplementation(async (method) => {
      if (method === 'present_placement') {
        return presentDeferred.promise;
      }
      return success(true);
    });

    const received: string[] = [];
    const presenting = AppActorUI.instance.presentPlacement('paywall', {
      onEvent: (event) => {
        if (event.flowId) {
          received.push(event.flowId);
        }
      },
    });
    await settle();

    // Exceed 16 events for p_target; oldest events are dropped.
    for (let i = 1; i <= 20; i += 1) {
      emitNativeEvent({
        name: 'screen_event',
        json: JSON.stringify({ presentation_id: 'p_target', type: 'flow_requested', flow_id: `f_${i}` }),
      });
    }
    presentDeferred.resolve(success({ presentation_id: 'p_target' }));
    await presenting;

    expect(received.length).toBe(16);
    expect(received[0]).toBe('f_5');
    expect(received[15]).toBe('f_20');
  });

  it('handles correlated action and URL callbacks with throw safety and unregister', async () => {
    const { AppActorUI } = await loadSdk();
    mocks.execute.mockResolvedValue(success(true));

    await AppActorUI.instance.registerScreenAction('boom', () => {
      throw new Error('action failed');
    });
    await AppActorUI.instance.registerScreenAction('ok_action', () => ({
      status: 'completed',
      value: 'done',
    }));
    const urlRequests: unknown[] = [];
    await AppActorUI.instance.registerUrlOpener((req) => {
      urlRequests.push(req);
      throw new Error('url boom');
    });

    mocks.execute.mockClear();

    // Unknown actions settle immediately, preserving both correlation IDs.
    emitNativeEvent({
      name: 'screen_action_requested',
      json: JSON.stringify({ call_id: 'c_0', action_id: 'a_0', name: 'missing', screen_id: 's_1', params: {} }),
    });
    // Throwing action completes with failed + message.
    emitNativeEvent({
      name: 'screen_action_requested',
      json: JSON.stringify({ call_id: 'c_1', action_id: 'a_1', name: 'boom', screen_id: 's_1', params: {} }),
    });
    // Throwing URL opener completes with opened: false and receives exact request shape.
    emitNativeEvent({
      name: 'screen_url_open_requested',
      json: JSON.stringify({
        call_id: 'u_1',
        url: 'myapp://settings',
        is_deep_link: true,
        screen_id: 's_1',
      }),
    });
    await settle();

    expect(urlRequests).toEqual([{ url: 'myapp://settings', isDeepLink: true, screenId: 's_1' }]);
    expect(mocks.execute.mock.calls).toEqual([
      ['complete_screen_action', JSON.stringify({ call_id: 'c_0', action_id: 'a_0', status: 'unavailable' })],
      [
        'complete_screen_action',
        JSON.stringify({ call_id: 'c_1', action_id: 'a_1', status: 'failed', message: 'action failed' }),
      ],
      ['complete_url_open', JSON.stringify({ call_id: 'u_1', opened: false })],
    ]);

    mocks.execute.mockClear();
    await AppActorUI.instance.unregisterScreenAction('ok_action');
    await AppActorUI.instance.registerUrlOpener(null);
    emitNativeEvent({
      name: 'screen_action_requested',
      json: JSON.stringify({ call_id: 'c_2', action_id: 'a_2', name: 'ok_action', screen_id: 's_1', params: {} }),
    });
    emitNativeEvent({
      name: 'screen_url_open_requested',
      json: JSON.stringify({ call_id: 'u_2', url: 'myapp://settings' }),
    });
    await settle();

    expect(mocks.execute.mock.calls).toEqual([
      ['unregister_screen_action', JSON.stringify({ name: 'ok_action' })],
      ['set_url_opener_enabled', JSON.stringify({ enabled: false })],
      ['complete_screen_action', JSON.stringify({ call_id: 'c_2', action_id: 'a_2', status: 'unavailable' })],
      ['complete_url_open', JSON.stringify({ call_id: 'u_2', opened: false })],
    ]);
  });

  it.each(commerce.purchase)('parses purchase $outcome wire fixture %#', async (wire) => {
    const { AppActorScreenEvent } = await loadSdk();
    const event = AppActorScreenEvent.fromJson(wire);
    expect(event.presentationId).toBe(wire.presentation_id);
    expect(event.type).toBe('purchase');
    expect(event.restore).toBeUndefined();
    expect(event.purchase).toStrictEqual({
      outcome: wire.outcome,
      packageKey: wire.package_key,
      productId: wire.product_id,
      transactionId: wire.transaction_id,
      activeEntitlementKeys: wire.active_entitlement_keys,
      code: wire.code,
      message: wire.message,
    });
  });

  it.each(commerce.restore)('parses restore $outcome wire fixture %#', async (wire) => {
    const { AppActorScreenEvent } = await loadSdk();
    const event = AppActorScreenEvent.fromJson(wire);
    expect(event.presentationId).toBe(wire.presentation_id);
    expect(event.type).toBe('restore');
    expect(event.purchase).toBeUndefined();
    expect(event.restore).toStrictEqual({
      outcome: wire.outcome,
      activeEntitlementCount: wire.active_entitlement_count,
      activeEntitlementKeys: wire.active_entitlement_keys,
      code: wire.code,
      message: wire.message,
    });
  });

  it('parses iOS and Android explicit-null purchase and restore event payloads', async () => {
    const { AppActorScreenEvent, AppActorScreenPurchaseOutcomeType, AppActorScreenRestoreOutcomeType } =
      await loadSdk();

    const iosPurchase = AppActorScreenEvent.fromJson({
      presentation_id: 'p_ios',
      type: 'purchase',
      outcome: 'success',
      package_key: 'annual',
      product_id: null,
      transaction_id: 'tx_1',
      active_entitlement_keys: null,
      code: null,
      message: null,
    });
    expect(iosPurchase.purchase).toEqual({
      outcome: AppActorScreenPurchaseOutcomeType.Success,
      packageKey: 'annual',
      productId: null,
      transactionId: 'tx_1',
      activeEntitlementKeys: null,
      code: null,
      message: null,
    });

    const androidPurchase = AppActorScreenEvent.fromJson({
      presentation_id: 'p_android',
      type: 'purchase',
      outcome: 'failed',
      package_key: null,
      product_id: 'sub_annual',
      transaction_id: null,
      active_entitlement_keys: null,
      code: 'ITEM_UNAVAILABLE',
      message: 'Unavailable',
    });
    expect(androidPurchase.purchase).toEqual({
      outcome: AppActorScreenPurchaseOutcomeType.Failed,
      packageKey: null,
      productId: 'sub_annual',
      transactionId: null,
      activeEntitlementKeys: null,
      code: 'ITEM_UNAVAILABLE',
      message: 'Unavailable',
    });

    const iosRestore = AppActorScreenEvent.fromJson({
      presentation_id: 'p_ios',
      type: 'restore',
      outcome: 'success',
      active_entitlement_count: 2,
      active_entitlement_keys: null,
      message: null,
    });
    expect(iosRestore.restore).toEqual({
      outcome: AppActorScreenRestoreOutcomeType.Success,
      activeEntitlementCount: 2,
      activeEntitlementKeys: null,
      code: null,
      message: null,
    });

    const androidRestore = AppActorScreenEvent.fromJson({
      presentation_id: 'p_android',
      type: 'restore',
      outcome: 'success',
      active_entitlement_count: 2,
      active_entitlement_keys: ['plus', 'pro'],
      message: null,
    });
    expect(androidRestore.restore).toEqual({
      outcome: AppActorScreenRestoreOutcomeType.Success,
      activeEntitlementCount: 2,
      activeEntitlementKeys: ['plus', 'pro'],
      code: null,
      message: null,
    });
  });

  it('delivers local -> global -> stream in order, preserves untracked stream events, and isolates throws', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { AppActorUI } = await loadSdk();
    let presentCount = 0;
    mocks.execute.mockImplementation(async (method) => {
      if (method === 'present_placement' || method === 'present_preview') {
        presentCount += 1;
        return success({ presentation_id: `p_${presentCount}` });
      }
      return success({ dismissed: true });
    });

    const log: string[] = [];
    // Subscribe to the stream BEFORE presenting to ensure it never runs ahead of local/global.
    AppActorUI.instance.onScreenEvent.listen((event) => {
      log.push(`stream:${event.presentationId}:${event.type}`);
    });
    AppActorUI.instance.onEvent = (placementKey, event) => {
      log.push(`global:${placementKey === null ? 'null' : placementKey}:${event.type}`);
      if (event.type === 'custom_action') {
        throw new Error('global boom');
      }
    };

    // Untracked event goes only to the stream without inventing a placementKey.
    emitNativeEvent({
      name: 'screen_event',
      json: JSON.stringify({ presentation_id: 'p_untracked', type: 'presented' }),
    });
    expect(log).toEqual(['stream:p_untracked:presented']);

    log.length = 0;
    await AppActorUI.instance.presentPlacement('onboarding', {
      onEvent: (event) => {
        log.push(`local:${event.type}`);
        if (event.type === 'custom_action') {
          throw new Error('local boom');
        }
      },
    });
    emitNativeEvent({
      name: 'screen_event',
      json: JSON.stringify({ presentation_id: 'p_1', type: 'custom_action', name: 'cta' }),
    });
    emitNativeEvent({
      name: 'screen_event',
      json: JSON.stringify({ presentation_id: 'p_1', type: 'dismissed' }),
    });
    expect(log).toEqual([
      'local:custom_action',
      'global:onboarding:custom_action',
      'stream:p_1:custom_action',
      'local:dismissed',
      'global:onboarding:dismissed',
      'stream:p_1:dismissed',
    ]);
    expect(consoleError).toHaveBeenCalledTimes(2);

    // Previews pass null as placementKey to global onEvent.
    log.length = 0;
    await AppActorUI.instance.presentPreview('tok_preview', {
      onEvent: (event) => log.push(`local:${event.type}`),
    });
    emitNativeEvent({
      name: 'screen_event',
      json: JSON.stringify({ presentation_id: 'p_2', type: 'presented' }),
    });
    expect(log).toEqual(['local:presented', 'global:null:presented', 'stream:p_2:presented']);
  });

  it('preserves global onEvent across configure() and clearActivePresentations() and clears it in resetForTesting()', async () => {
    const { AppActor, AppActorUI } = await loadSdk();
    mocks.execute.mockImplementation(async (method) => {
      if (method === 'present_placement') {
        return success({ presentation_id: 'p_1' });
      }
      return success(true);
    });

    const globalEvents: Array<string | null> = [];
    AppActorUI.instance.onEvent = (placementKey) => globalEvents.push(placementKey);

    await AppActorUI.instance.configure({ appId: 'app_1' });
    AppActorUI.instance.clearActivePresentations();
    await AppActor.instance.reset();
    expect(AppActorUI.instance.onEvent).not.toBeNull();

    await AppActorUI.instance.presentPlacement('paywall');
    emitNativeEvent({ name: 'screen_event', json: JSON.stringify({ presentation_id: 'p_1', type: 'presented' }) });
    expect(globalEvents).toEqual(['paywall']);

    AppActorUI.instance.resetForTesting();
    expect(AppActorUI.instance.onEvent).toBeNull();
    expect(AppActorUI.instance.isPresenting).toBe(false);
  });

  it('dismiss() asks native for the active screen after a WebView reload', async () => {
    const { AppActorUI } = await loadSdk();
    mocks.execute
      .mockResolvedValueOnce(success({ dismissed: true }))
      .mockResolvedValueOnce(success({ dismissed: false }));
    await expect(AppActorUI.instance.dismiss()).resolves.toBe(true);
    expect(mocks.execute).toHaveBeenCalledWith('dismiss_screen', '{}');
    await expect(AppActorUI.instance.dismiss()).resolves.toBe(false);
  });

  it('dismiss() returns false on failure and keeps tracking until native emits dismissed', async () => {
    const { AppActorUI } = await loadSdk();
    mocks.execute.mockImplementation(async (method) => {
      if (method === 'present_placement') {
        return success({ presentation_id: 'p_1' });
      }
      if (method === 'dismiss_screen') {
        return success({ dismissed: true });
      }
      return success(true);
    });

    const received: string[] = [];
    AppActorUI.instance.onEvent = (placementKey, event) => {
      received.push(`global:${placementKey}:${event.type}`);
    };
    await AppActorUI.instance.presentPlacement('paywall', {
      onEvent: (event) => received.push(`local:${event.type}`),
    });

    // Native false / error return false cleanly without clearing tracking.
    mocks.execute.mockResolvedValueOnce(success({ dismissed: false }));
    await expect(AppActorUI.instance.dismiss()).resolves.toBe(false);
    expect(AppActorUI.instance.isPresenting).toBe(true);

    mocks.execute.mockRejectedValueOnce(new Error('bridge error'));
    await expect(AppActorUI.instance.dismiss()).resolves.toBe(false);
    expect(AppActorUI.instance.isPresenting).toBe(true);

    // Successful dismiss still keeps the entry until native emits dismissed.
    await expect(AppActorUI.instance.dismiss()).resolves.toBe(true);
    expect(mocks.execute).toHaveBeenLastCalledWith('dismiss_screen', JSON.stringify({ presentation_id: 'p_1' }));
    expect(AppActorUI.instance.isPresenting).toBe(true);

    emitNativeEvent({ name: 'screen_event', json: JSON.stringify({ presentation_id: 'p_1', type: 'dismissed' }) });
    expect(AppActorUI.instance.isPresenting).toBe(false);
    expect(received).toEqual(['local:dismissed', 'global:paywall:dismissed']);
  });

  it('retries auto-dismiss after errors and negative responses until native accepts', async () => {
    const { AppActorUI } = await loadSdk();
    mocks.execute.mockResolvedValueOnce(success({ presentation_id: 'p_1' }));
    await AppActorUI.instance.presentPlacement('paywall');
    mocks.execute
      .mockClear()
      .mockRejectedValueOnce(new Error('bridge error'))
      .mockResolvedValueOnce(success({ dismissed: false }))
      .mockResolvedValue(success({ dismissed: true }));

    for (const attempts of [1, 2, 3, 3]) {
      emitNativeEvent({
        name: 'screen_event',
        json: JSON.stringify({ presentation_id: 'p_1', type: 'purchase', outcome: 'success' }),
      });
      await settle();
      expect(mocks.execute).toHaveBeenCalledTimes(attempts);
      expect(mocks.execute).toHaveBeenLastCalledWith('dismiss_screen', JSON.stringify({ presentation_id: 'p_1' }));
    }
  });

  it('auto-dismisses after event delivery for qualifying purchase and restore outcomes when dismissOnPurchase is true', async () => {
    const { AppActorUI } = await loadSdk();
    let seq = 0;
    const callLog: string[] = [];

    mocks.execute.mockImplementation(async (method, payload) => {
      if (method === 'present_placement') {
        seq += 1;
        return success({ presentation_id: `p_${seq}` });
      }
      if (method === 'dismiss_screen') {
        callLog.push(`dismiss_screen:${JSON.parse(payload).presentation_id}`);
        return JSON.stringify({ error: { code: 3006, message: 'dismiss failed' } });
      }
      return success(true);
    });

    AppActorUI.instance.onEvent = (placementKey, event) => {
      callLog.push(`global:${placementKey}:${event.type}`);
    };
    AppActorUI.instance.onScreenEvent.listen((event) => {
      callLog.push(`stream:${event.presentationId}:${event.type}`);
    });

    const emit = (presentationId: string, body: Record<string, unknown>) =>
      emitNativeEvent({ name: 'screen_event', json: JSON.stringify({ presentation_id: presentationId, ...body }) });

    // Non-qualifying events keep the screen open; qualifying purchase delivers first then dismisses once.
    await AppActorUI.instance.presentPlacement('paywall', {
      onEvent: (event) => callLog.push(`local:${event.type}`),
    });
    for (const outcome of ['cancelled', 'failed', 'pending']) {
      emit('p_1', { type: 'purchase', outcome });
    }
    emit('p_1', { type: 'restore', outcome: 'success', active_entitlement_count: 0, active_entitlement_keys: [] });
    emit('p_1', { type: 'restore', outcome: 'failed' });
    emit('p_1', { type: 'restore', outcome: 'no_purchases' });
    expect(callLog.filter((item) => item.startsWith('dismiss_screen'))).toEqual([]);

    callLog.length = 0;
    emit('p_1', { type: 'purchase', outcome: 'success' });
    emit('p_1', { type: 'purchase', outcome: 'queued' });
    await settle();
    expect(callLog).toEqual([
      'local:purchase',
      'global:paywall:purchase',
      'stream:p_1:purchase',
      'dismiss_screen:p_1',
      'local:purchase',
      'global:paywall:purchase',
      'stream:p_1:purchase',
    ]);
    expect(AppActorUI.instance.isPresenting).toBe(true);

    emit('p_1', { type: 'dismissed' });
    expect(AppActorUI.instance.isPresenting).toBe(false);
    expect(callLog.slice(-3)).toEqual(['local:dismissed', 'global:paywall:dismissed', 'stream:p_1:dismissed']);

    // purchase queued triggers auto-dismiss.
    callLog.length = 0;
    await AppActorUI.instance.presentPlacement('queued_paywall');
    emit('p_2', { type: 'purchase', outcome: 'queued' });
    await settle();
    expect(callLog).toEqual(['global:queued_paywall:purchase', 'stream:p_2:purchase', 'dismiss_screen:p_2']);
    emit('p_2', { type: 'dismissed' });

    // restore success with activeEntitlementCount > 0 triggers auto-dismiss.
    callLog.length = 0;
    await AppActorUI.instance.presentPlacement('restore_count');
    emit('p_3', { type: 'restore', outcome: 'success', active_entitlement_count: 1, active_entitlement_keys: null });
    await settle();
    expect(callLog).toEqual(['global:restore_count:restore', 'stream:p_3:restore', 'dismiss_screen:p_3']);
    emit('p_3', { type: 'dismissed' });

    // restore success with activeEntitlementKeys.length > 0 triggers auto-dismiss even if count is null/0.
    callLog.length = 0;
    await AppActorUI.instance.presentPlacement('restore_keys');
    emit('p_4', { type: 'restore', outcome: 'success', active_entitlement_count: 0, active_entitlement_keys: ['pro'] });
    await settle();
    expect(callLog).toEqual(['global:restore_keys:restore', 'stream:p_4:restore', 'dismiss_screen:p_4']);
    emit('p_4', { type: 'dismissed' });

    // dismissOnPurchase: false leaves the screen open even on purchase success / restore success.
    callLog.length = 0;
    await AppActorUI.instance.presentPlacement('manual', { dismissOnPurchase: false });
    emit('p_5', { type: 'purchase', outcome: 'success' });
    emit('p_5', { type: 'restore', outcome: 'success', active_entitlement_count: 2, active_entitlement_keys: ['pro'] });
    await settle();
    expect(callLog.filter((item) => item.startsWith('dismiss_screen'))).toEqual([]);
    expect(AppActorUI.instance.isPresenting).toBe(true);
  });

  it('dismisses a late presentPreview when reset() runs mid-flight', async () => {
    const { AppActor, AppActorUI } = await loadSdk();
    const previewDeferred = deferred<string>();
    mocks.execute.mockImplementation(async (method) => {
      if (method === 'present_preview') {
        return previewDeferred.promise;
      }
      if (method === 'dismiss_screen') {
        return success({ dismissed: true });
      }
      return success(true);
    });

    const presenting = AppActorUI.instance.presentPreview('tok_stale');
    await settle();

    await AppActor.instance.reset();
    previewDeferred.resolve(success({ presentation_id: 'p_late' }));
    await expect(presenting).resolves.toBeUndefined();
    await settle();

    expect(AppActorUI.instance.isPresenting).toBe(false);
    expect(mocks.execute).toHaveBeenCalledWith('dismiss_screen', JSON.stringify({ presentation_id: 'p_late' }));
  });

  it('maps web rejections to AppActorError.codeNativeBridge without hanging', async () => {
    const { AppActorUI, AppActorError } = await loadSdk();
    mocks.platform = 'web';
    mocks.addListener.mockRejectedValue(
      Object.assign(new Error('AppActor is only available on iOS and Android.'), { code: 'UNAVAILABLE' }),
    );
    mocks.execute.mockRejectedValue(
      Object.assign(new Error('AppActor is only available on iOS and Android.'), { code: 'UNAVAILABLE' }),
    );

    await expect(AppActorUI.instance.getBridgeInfo()).rejects.toMatchObject({
      code: AppActorError.codeNativeBridge,
    });
    await expect(AppActorUI.instance.presentPlacement('paywall')).rejects.toMatchObject({
      code: AppActorError.codeNativeBridge,
    });
  });

  it('decouples placement attribute key validation from customer profile rules', async () => {
    const { AppActor, AppActorUI } = await loadSdk();
    mocks.execute.mockImplementation(async (method) => {
      if (method === 'present_placement') {
        return success({ presentation_id: 'p_attrs' });
      }
      return success(true);
    });

    const maxKey = 'k'.repeat(100);
    const placementAttributes = {
      'locale': 'tr-TR',
      'user tier': 'pro',
      '$custom': true,
      'appactor.flag': 1,
      [maxKey]: 'ok',
    };

    await AppActorUI.instance.preloadPlacement('paywall', { attributes: placementAttributes });
    expect(mocks.execute).toHaveBeenCalledWith(
      'preload_placement',
      JSON.stringify({ placement_key: 'paywall', attributes: placementAttributes }),
    );

    await AppActorUI.instance.presentPlacement('paywall', { attributes: placementAttributes });
    expect(mocks.execute).toHaveBeenCalledWith(
      'present_placement',
      JSON.stringify({ placement_key: 'paywall', attributes: placementAttributes }),
    );

    await expect(AppActorUI.instance.preloadPlacement('paywall', { attributes: { '': 'x' } })).rejects.toThrow(
      'Placement attribute key cannot be empty.',
    );
    await expect(
      AppActorUI.instance.presentPlacement('paywall', { attributes: { ['k'.repeat(101)]: 'x' } }),
    ).rejects.toThrow('Placement attribute keys can contain at most 100 characters.');
    await expect(AppActor.instance.setAttributes({ locale: 'tr-TR' })).rejects.toThrow(
      'Profile context fields are reserved for AppActor automatic profile context.',
    );
  });

  it('keeps duplicate onScreenEvent subscriptions independent', async () => {
    const { AppActorUI } = await loadSdk();
    const received: string[] = [];
    const listener = (event: Sdk.AppActorScreenEvent) => {
      received.push(`${event.presentationId}:${event.type}`);
    };

    const sub1 = AppActorUI.instance.onScreenEvent.listen(listener);
    const sub2 = AppActorUI.instance.onScreenEvent.listen(listener);

    emitNativeEvent({
      name: 'screen_event',
      json: JSON.stringify({ presentation_id: 'p_1', type: 'presented' }),
    });
    expect(received).toEqual(['p_1:presented', 'p_1:presented']);

    sub1.remove();
    emitNativeEvent({
      name: 'screen_event',
      json: JSON.stringify({ presentation_id: 'p_2', type: 'presented' }),
    });
    expect(received).toEqual(['p_1:presented', 'p_1:presented', 'p_2:presented']);

    sub2.remove();
    emitNativeEvent({
      name: 'screen_event',
      json: JSON.stringify({ presentation_id: 'p_3', type: 'presented' }),
    });
    expect(received).toEqual(['p_1:presented', 'p_1:presented', 'p_2:presented']);
  });
});
