import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NativeEvent, NativeListener, NativeRegistration } from './support';
import { deferred, emitNativeEvent as emitSharedNativeEvent, settle, success } from './support';
import type * as Sdk from '../index';

type ExecuteFn = (method: string, payload: string) => Promise<string | null | undefined>;
type AddListenerFn = (eventName: string, listener: NativeListener) => Promise<unknown>;
type Registration = NativeRegistration & { remove: ReturnType<typeof vi.fn<() => Promise<void>>> };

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

describe('JWT identity token bridge', () => {
  beforeEach(() => {
    mocks.platform = 'ios';
    mocks.debug = false;
    mocks.execute.mockReset();
    mocks.execute.mockResolvedValue(success(true));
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

  it('registers listener before enabling native and handles token, null, undefined, throw, and concurrent clear', async () => {
    const order: string[] = [];
    const listenerGate = deferred<Registration>();

    mocks.addListener.mockImplementation((eventName, listener) => {
      order.push(`addListener:start:${eventName}`);
      const registration: Registration = {
        eventName,
        listener,
        remove: vi.fn(async () => {
          registration.removed = true;
        }),
      };
      registrations.push(registration);
      return listenerGate.promise.then((resolved) => {
        order.push(`addListener:done:${eventName}`);
        return resolved;
      });
    });
    mocks.execute.mockImplementation(async (method) => {
      order.push(`execute:${method}`);
      return success(true);
    });

    const { AppActor } = await loadSdk();
    const forceRefreshSeen: boolean[] = [];
    const pendingToken = deferred<string>();
    const provider = vi.fn<(forceRefresh: boolean) => Promise<string | null | undefined> | string | null | undefined>(
      (forceRefresh) => {
        forceRefreshSeen.push(forceRefresh);
        if (forceRefreshSeen.length === 1) return 'jwt-token-1';
        if (forceRefreshSeen.length === 2) return null;
        if (forceRefreshSeen.length === 3) return undefined;
        if (forceRefreshSeen.length === 4) throw new Error('refresh failed');
        return pendingToken.promise;
      },
    );

    const enabling = AppActor.instance.setIdentityTokenProvider(provider);
    await settle();
    expect(order).toEqual(['addListener:start:identity_token_requested']);
    listenerGate.resolve(registrations[0]);
    await enabling;
    expect(order).toEqual([
      'addListener:start:identity_token_requested',
      'addListener:done:identity_token_requested',
      'execute:set_identity_token_provider_enabled',
    ]);
    expect(mocks.execute).toHaveBeenCalledWith(
      'set_identity_token_provider_enabled',
      JSON.stringify({ enabled: true }),
    );

    mocks.execute.mockClear();
    emitNativeEvent({
      name: 'identity_token_requested',
      json: JSON.stringify({ call_id: 'c_1', force_refresh: true }),
    });
    await settle();
    emitNativeEvent({
      name: 'identity_token_requested',
      json: JSON.stringify({ call_id: 'c_2', force_refresh: false }),
    });
    await settle();
    emitNativeEvent({
      name: 'identity_token_requested',
      json: JSON.stringify({ call_id: 'c_3' }),
    });
    await settle();
    emitNativeEvent({
      name: 'identity_token_requested',
      json: JSON.stringify({ call_id: 'c_4', force_refresh: true }),
    });
    await settle();

    expect(forceRefreshSeen).toEqual([true, false, false, true]);
    expect(mocks.execute.mock.calls).toEqual([
      ['complete_identity_token_request', JSON.stringify({ call_id: 'c_1', token: 'jwt-token-1' })],
      ['complete_identity_token_request', JSON.stringify({ call_id: 'c_2', token: null })],
      ['complete_identity_token_request', JSON.stringify({ call_id: 'c_3', token: null })],
      ['complete_identity_token_request', JSON.stringify({ call_id: 'c_4', error: 'Identity token provider failed' })],
    ]);

    // Clearing while a provider invocation is in flight replies with cleared error, never stale token.
    mocks.execute.mockClear();
    emitNativeEvent({
      name: 'identity_token_requested',
      json: JSON.stringify({ call_id: 'c_5', force_refresh: false }),
    });
    await settle();
    await AppActor.instance.setIdentityTokenProvider(null);
    pendingToken.resolve('stale-jwt');
    await settle();

    expect(registrations[0].remove).toHaveBeenCalledTimes(1);
    expect(mocks.execute.mock.calls).toEqual([
      ['set_identity_token_provider_enabled', JSON.stringify({ enabled: false })],
      ['complete_identity_token_request', JSON.stringify({ call_id: 'c_5', error: 'Identity token provider cleared' })],
    ]);
  });

  it('rolls back provider and listener handle when native enable fails', async () => {
    mocks.execute.mockRejectedValueOnce(new Error('enable failed'));
    const { AppActor } = await loadSdk();

    await expect(AppActor.instance.setIdentityTokenProvider(() => 'jwt')).rejects.toThrow('enable failed');
    expect(registrations).toHaveLength(1);
    expect(registrations[0].remove).toHaveBeenCalledTimes(1);
  });

  it('enables provider before configure without serializing it and cleans up on reset', async () => {
    const { AppActor, AppActorOptions } = await loadSdk();
    const provider = vi.fn(() => 'jwt-from-options');
    const options = new AppActorOptions(undefined, undefined, provider);
    expect(options.toJson()).toEqual({});

    await AppActor.instance.configure('pk_test_123', { options });

    expect(mocks.execute.mock.calls.map(([method]) => method)).toEqual([
      'set_identity_token_provider_enabled',
      'configure',
    ]);
    const configurePayload = JSON.parse(mocks.execute.mock.calls[1][1]) as { options: Record<string, unknown> };
    expect(configurePayload.options).not.toHaveProperty('identityTokenProvider');
    expect(configurePayload.options).not.toHaveProperty('identity_token_provider');

    mocks.execute.mockClear();
    await AppActor.instance.reset();
    expect(registrations[0].remove).toHaveBeenCalledTimes(1);
    expect(mocks.execute).toHaveBeenCalledWith('reset', '{}');
  });

  it('calls log_in_with_identity_token and preserves logIn(appUserId)', async () => {
    mocks.execute.mockImplementation(async (method) => {
      if (method === 'log_in_with_identity_token') {
        return success({ app_user_id: 'jwt_user_1', active_entitlement_keys: ['pro'] });
      }
      if (method === 'log_in') {
        return success({ app_user_id: 'legacy_user_1', active_entitlement_keys: [] });
      }
      return success(null);
    });

    const { AppActor } = await loadSdk();
    const jwtCustomer = await AppActor.instance.logInWithIdentityToken();
    const legacyCustomer = await AppActor.instance.logIn('legacy_user_1');

    expect(mocks.execute.mock.calls).toEqual([
      ['log_in_with_identity_token', '{}'],
      ['log_in', JSON.stringify({ new_app_user_id: 'legacy_user_1' })],
    ]);
    expect(jwtCustomer.appUserId).toBe('jwt_user_1');
    expect(jwtCustomer.hasActiveEntitlement('pro')).toBe(true);
    expect(legacyCustomer.appUserId).toBe('legacy_user_1');
  });

  it('rejects non-string tokens and returns static non-empty errors without leaking exception messages', async () => {
    const { AppActor } = await loadSdk();
    let callCount = 0;
    await AppActor.instance.setIdentityTokenProvider(() => {
      callCount += 1;
      if (callCount === 1) return 123 as unknown as string;
      if (callCount === 2) return { token: 'secret-jwt' } as unknown as string;
      if (callCount === 3) throw new Error();
      throw new Error('Bearer secret-jwt-must-not-leak');
    });

    mocks.execute.mockClear();
    for (const callId of ['c_non_str_num', 'c_non_str_obj', 'c_empty_err', 'c_secret_err']) {
      emitNativeEvent({
        name: 'identity_token_requested',
        json: JSON.stringify({ call_id: callId, force_refresh: false }),
      });
      await settle();
    }

    expect(mocks.execute.mock.calls).toEqual([
      [
        'complete_identity_token_request',
        JSON.stringify({ call_id: 'c_non_str_num', error: 'Identity token provider returned a non-string value' }),
      ],
      [
        'complete_identity_token_request',
        JSON.stringify({ call_id: 'c_non_str_obj', error: 'Identity token provider returned a non-string value' }),
      ],
      [
        'complete_identity_token_request',
        JSON.stringify({ call_id: 'c_empty_err', error: 'Identity token provider failed' }),
      ],
      [
        'complete_identity_token_request',
        JSON.stringify({ call_id: 'c_secret_err', error: 'Identity token provider failed' }),
      ],
    ]);
  });

  it('rolls back provider when configure fails unless superseded by a newer provider', async () => {
    const { AppActor } = await loadSdk();
    mocks.execute.mockImplementation(async (method) => {
      if (method === 'configure') throw new Error('configure failed');
      return success(true);
    });

    await expect(
      AppActor.instance.configure('pk_test_123', { options: { identityTokenProvider: () => 'jwt-1' } }),
    ).rejects.toThrow('configure failed');
    expect(mocks.execute.mock.calls).toEqual([
      ['set_identity_token_provider_enabled', JSON.stringify({ enabled: true })],
      ['configure', expect.any(String)],
      ['set_identity_token_provider_enabled', JSON.stringify({ enabled: false })],
    ]);
    expect(registrations[0].remove).toHaveBeenCalledTimes(1);

    // If a newer provider supersedes during in-flight configure, rollback must leave it intact.
    mocks.execute.mockReset();
    let rejectConfigure!: (error: Error) => void;
    const configurePromise = new Promise<string>((_, reject) => {
      rejectConfigure = reject;
    });
    mocks.execute.mockImplementation(async (method) => {
      if (method === 'configure') return configurePromise;
      return success(true);
    });
    const configuring = AppActor.instance.configure('pk_test_123', {
      options: { identityTokenProvider: () => 'jwt-old' },
    });
    await settle();
    const newerProvider = vi.fn(() => 'jwt-new');
    const superseding = AppActor.instance.setIdentityTokenProvider(newerProvider);
    rejectConfigure(new Error('configure failed'));

    await expect(configuring).rejects.toThrow('configure failed');
    await superseding;
    expect(
      mocks.execute.mock.calls.map(([method, payload]) => [method, method === 'configure' ? '...' : payload]),
    ).toEqual([
      ['set_identity_token_provider_enabled', JSON.stringify({ enabled: true })],
      ['configure', '...'],
      ['set_identity_token_provider_enabled', JSON.stringify({ enabled: true })],
    ]);

    mocks.execute.mockClear();
    emitNativeEvent({
      name: 'identity_token_requested',
      json: JSON.stringify({ call_id: 'c_new', force_refresh: false }),
    });
    await settle();
    expect(newerProvider).toHaveBeenCalledTimes(1);
    expect(mocks.execute).toHaveBeenCalledWith(
      'complete_identity_token_request',
      JSON.stringify({ call_id: 'c_new', token: 'jwt-new' }),
    );
  });

  it('cancels stale configure on concurrent reset without resurrecting provider', async () => {
    const listenerGate = deferred<Registration>();
    mocks.addListener.mockImplementationOnce((eventName, listener) => {
      const registration: Registration = {
        eventName,
        listener,
        remove: vi.fn(async () => {
          registration.removed = true;
        }),
      };
      registrations.push(registration);
      return listenerGate.promise;
    });

    const { AppActor } = await loadSdk();
    const staleProvider = vi.fn(() => 'stale-jwt');
    const configuring = AppActor.instance.configure('pk_test_123', {
      options: { identityTokenProvider: staleProvider },
    });
    await settle();

    await AppActor.instance.reset();
    listenerGate.resolve(registrations[0]);
    await configuring;

    expect(mocks.execute.mock.calls.map(([method]) => method)).toEqual(['reset']);
    expect(registrations[0].remove).toHaveBeenCalledTimes(1);
    expect(registrations[0].removed).toBe(true);

    mocks.execute.mockClear();
    emitNativeEvent({
      name: 'identity_token_requested',
      json: JSON.stringify({ call_id: 'c_after_reset', force_refresh: false }),
    });
    await settle();
    expect(staleProvider).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('preserves strict call order for unawaited configure with identityTokenProvider and logInWithIdentityToken', async () => {
    const listenerGate = deferred<Registration>();
    mocks.addListener.mockImplementationOnce((eventName, listener) => {
      const registration: Registration = {
        eventName,
        listener,
        remove: vi.fn(async () => {
          registration.removed = true;
        }),
      };
      registrations.push(registration);
      return listenerGate.promise;
    });
    mocks.execute.mockImplementation(async (method) => {
      if (method === 'log_in_with_identity_token') {
        return success({ app_user_id: 'jwt_user_ordered', active_entitlement_keys: [] });
      }
      return success(true);
    });

    const { AppActor } = await loadSdk();
    const configuring = AppActor.instance.configure('pk_test_123', {
      options: { identityTokenProvider: () => 'jwt-ordered' },
    });
    const loggingIn = AppActor.instance.logInWithIdentityToken();
    await settle();
    expect(mocks.execute).not.toHaveBeenCalled();

    listenerGate.resolve(registrations[0]);
    await Promise.all([configuring, loggingIn]);

    expect(mocks.execute.mock.calls.map(([method]) => method)).toEqual([
      'set_identity_token_provider_enabled',
      'configure',
      'log_in_with_identity_token',
    ]);
  });
});
