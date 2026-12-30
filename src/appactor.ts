import type { PluginListenerHandle } from '@capacitor/core';

import type { AppActorKeyValueInput } from './attributes';
import {
  entriesFromInput,
  normalizeAttributeValue,
  normalizeKeyValues,
  validateCustomKey,
  validateEmail,
  validatePhoneNumber,
} from './attributes';
import { addNativeListener, bytesToBase64, currentPlatform, execute, isDevelopmentRuntime } from './bridge';
import type { NativeEventEnvelope } from './definitions';
import type {
  AppActorIntegrationConsentDecision,
  AppActorIntegrationConsentPurpose,
  AppActorIntegrationIdentifier,
  AppActorLogLevel,
  AppActorStoreCapability,
  AppActorSubscriptionReplacementMode,
} from './enums';
import { parseStoreCapability } from './enums';
import { UnsupportedError } from './errors';
import {
  AppActorEventStream,
  SDK_EVENTS,
  beginReset,
  endReset,
  hasCustomerInfoListeners,
  hasReceivedCustomerInfo,
  replayCustomerInfo,
  setSdkLogMirroring,
} from './events';
import type { JsonObject } from './internal/json';
import { asBoolean, asStringArray, ensureRecord, isRecord, optionalInteger, optionalString } from './internal/json';
import type { AppActorIdentityTokenProvider, AppActorOffering, AppActorPackage, AppActorPlatformKeys } from './models';
import {
  AppActorAsaDiagnostics,
  AppActorAsaOptions,
  AppActorCustomerInfo,
  AppActorDeferredPurchaseEvent,
  AppActorOfferings,
  AppActorOptions,
  AppActorPurchaseIntent,
  AppActorPurchaseResult,
  AppActorReceiptPipelineEvent,
  AppActorRemoteConfigItem,
  AppActorRemoteConfigs,
  AppActorSdkLogEvent,
  AppActorStorefront,
  AppActorWebPurchaseRedemption,
  AppActorWebPurchaseRedemptionResult,
} from './models';
import { AppActorUI } from './screen-ui';
import { appActorCapacitorVersion } from './version';

export const METHOD_NAMES = {
  configure: 'configure',
  reset: 'reset',
  getSdkVersion: 'get_sdk_version',
  logIn: 'log_in',
  logInWithIdentityToken: 'log_in_with_identity_token',
  logOut: 'log_out',
  setIdentityTokenProviderEnabled: 'set_identity_token_provider_enabled',
  completeIdentityTokenRequest: 'complete_identity_token_request',
  purchasePackage: 'purchase_package',
  restorePurchases: 'restore_purchases',
  redeemWebPurchase: 'redeem_web_purchase',
  syncPurchases: 'sync_purchases',
  quietSyncPurchases: 'quiet_sync_purchases',
  drainReceiptQueueAndRefreshCustomer: 'drain_receipt_queue_and_refresh_customer',
  getCustomerInfo: 'get_customer_info',
  getOfferings: 'get_offerings',
  checkIntroOfferEligibility: 'check_intro_offer_eligibility',
  activeEntitlementKeysOffline: 'active_entitlement_keys_offline',
  getRemoteConfigs: 'get_remote_configs',
  setLogLevel: 'set_log_level',
  enableAppleSearchAdsTracking: 'enable_apple_search_ads_tracking',
  presentOfferCodeRedeemSheet: 'present_offer_code_redeem_sheet',
  getAsaDiagnostics: 'get_asa_diagnostics',
  getPendingAsaPurchaseEventCount: 'get_pending_asa_purchase_event_count',
  getAsaFirstInstallOnDevice: 'get_asa_first_install_on_device',
  getAsaFirstInstallOnAccount: 'get_asa_first_install_on_account',
  getAppUserId: 'get_app_user_id',
  getIsAnonymous: 'get_is_anonymous',
  getCachedOfferings: 'get_cached_offerings',
  getCachedRemoteConfigs: 'get_cached_remote_configs',
  getCachedCustomerInfo: 'get_cached_customer_info',
  getRemoteConfig: 'get_remote_config',
  purchaseFromIntent: 'purchase_from_intent',
  setFallbackOfferings: 'set_fallback_offerings',
  canMakePurchases: 'can_make_purchases',
  getStorefront: 'get_storefront',
  getStoreCapabilities: 'get_store_capabilities',
  setAttributes: 'set_attributes',
  setAttribute: 'set_attribute',
  unsetAttribute: 'unset_attribute',
  setEmail: 'set_email',
  setDisplayName: 'set_display_name',
  setPhoneNumber: 'set_phone_number',
  setIntegrationConsent: 'set_integration_consent',
  setIntegrationIdentifier: 'set_integration_identifier',
  setIntegrationIdentifiers: 'set_integration_identifiers',
  clearIntegrationIdentifier: 'clear_integration_identifier',
  collectDeviceIdentifiers: 'collect_device_identifiers',
} as const;

const APP_ACTOR_SINGLETON_GUARD = Symbol('AppActor.singleton');

export type AppActorConfigureOptions = {
  appUserId?: string;
  /** `AppActorOptions`, or a plain `{ logLevel, integrationEnvironment, identityTokenProvider }` object. */
  options?: Pick<AppActorOptions, 'logLevel' | 'integrationEnvironment' | 'identityTokenProvider'>;
};

export type AppActorIntegrationIdentifiersInput =
  Partial<Record<AppActorIntegrationIdentifier, string>> | Iterable<readonly [AppActorIntegrationIdentifier, string]>;

export type AppActorCollectDeviceIdentifiersOptions = {
  idfa?: string | null;
};

export type AppActorPurchasePackageOptions = {
  offeringId?: string;
  oldPurchaseToken?: string;
  replacementMode?: AppActorSubscriptionReplacementMode;
  quantity?: number;
};

export type AppActorRestorePurchasesOptions = {
  syncWithAppStore?: boolean;
};

type AsaFields = Partial<Pick<AppActorAsaOptions, 'autoTrackPurchases' | 'trackInSandbox' | 'debugMode'>>;

/** `AppActorAsaOptions`, the same fields as a plain object, or either wrapped as `{ options }`. */
export type AppActorSearchAdsOptions = AsaFields | { options?: AsaFields };

function resolveSearchAdsOptions(options?: AppActorSearchAdsOptions): AppActorAsaOptions {
  const fields = isRecord(options) && 'options' in options ? options.options : options;
  const record = ensureRecord(fields);
  // A missing or non-boolean field takes the AppActorAsaOptions default; like the React Native
  // SDK, this never throws, so it can't stop the configure() that usually follows.
  return new AppActorAsaOptions(
    asBoolean(record.autoTrackPurchases),
    asBoolean(record.trackInSandbox),
    asBoolean(record.debugMode),
  );
}

export type AppActorApiKey =
  | string
  | AppActorPlatformKeys
  | {
      apple?: string;
      google?: string;
    };

function resolveApiKey(apiKey: AppActorApiKey): string {
  if (typeof apiKey === 'string') return apiKey;
  if (!isRecord(apiKey)) {
    throw new Error('Expected a string or AppActorPlatformKeys.');
  }

  const platform = currentPlatform();
  if (platform !== 'ios' && platform !== 'android') {
    throw new UnsupportedError('AppActorPlatformKeys is only supported on iOS and Android.');
  }
  const keys: Record<string, unknown> = apiKey;
  const key = platform === 'ios' ? (keys.ios ?? keys.apple) : (keys.android ?? keys.google);
  if (typeof key !== 'string' || !key.trim()) {
    throw new Error(`Missing API key for ${platform}.`);
  }
  return key;
}

function requireIos(methodName: string): void {
  if (currentPlatform() !== 'ios') {
    throw new UnsupportedError(`${methodName} is iOS only`);
  }
}

/**
 * Decodes a cached value, or returns `null` when native had none: it then answers `{"success": null}`,
 * which the bridge hands over as `{ value: null }`. A cached payload always carries one of its DTO's
 * guaranteed keys; single optional fields can't be relied on, since the iOS encoder omits them.
 */
function decodeCached<T>(
  response: JsonObject,
  presentKeys: readonly string[],
  decode: (json: JsonObject) => T,
): T | null {
  return response.value != null || presentKeys.some((key) => key in response) ? decode(response) : null;
}

function normalizeIntegrationIdentifiers(identifiers: AppActorIntegrationIdentifiersInput): JsonObject {
  if (typeof identifiers === 'string') {
    throw new Error('identifiers must be an object or iterable of [key, value] entries.');
  }
  const record: Record<string, string> = {};
  for (const [key, value] of entriesFromInput(identifiers as AppActorKeyValueInput<unknown>, 'identifiers')) {
    if (typeof value !== 'string') {
      throw new Error(`identifiers[${key}] must be a string.`);
    }
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      if (record[key] !== value) {
        throw new Error(`Conflicting values for integration identifier "${key}".`);
      }
      continue;
    }
    Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return record;
}

export class AppActor {
  static readonly instance = new AppActor(APP_ACTOR_SINGLETON_GUARD);

  private stagedAsaOptions?: AppActorAsaOptions;

  /** A reset still running natively. Native ignores a configure that arrives during one, so calls wait for it. */
  private pendingReset?: Promise<void>;

  /** A configure() that sets up an identity token provider; subsequent calls wait behind it. */
  private pendingConfigure?: Promise<void>;

  /** Counts resets, so a configure() that a reset overtakes leaves the next user's state alone. */
  private resets = 0;

  /** configure() calls still running; the last one to finish decides on replaying customer info. */
  private configuring = 0;

  private identityTokenProvider: AppActorIdentityTokenProvider | null = null;
  private identityTokenProviderVersion = 0;
  private identityTokenListenerPromise?: Promise<PluginListenerHandle | undefined>;

  private constructor(guard: symbol) {
    if (guard !== APP_ACTOR_SINGLETON_GUARD) {
      throw new Error('AppActor cannot be instantiated directly. Use AppActor.instance.');
    }
  }

  /** Posts at once, in call order, unless a configure (with provider) or reset is still running. */
  private async call(method: string, params?: JsonObject, bypassConfigureGate = false): Promise<JsonObject> {
    if (!bypassConfigureGate) {
      while (this.pendingConfigure) {
        await this.pendingConfigure;
      }
    }
    if (this.pendingReset) {
      await this.pendingReset;
    }
    return execute(method, params);
  }

  readonly onCustomerInfoUpdated = new AppActorEventStream(
    SDK_EVENTS.customerInfoUpdated,
    AppActorCustomerInfo.fromJson,
  );

  readonly onReceiptPipelineEvent = new AppActorEventStream(
    SDK_EVENTS.receiptPipelineEvent,
    AppActorReceiptPipelineEvent.fromJson,
  );

  readonly onPurchaseIntent = new AppActorEventStream(
    SDK_EVENTS.purchaseIntentReceived,
    AppActorPurchaseIntent.fromJson,
  );

  readonly onDeferredPurchaseResolved = new AppActorEventStream(
    SDK_EVENTS.deferredPurchaseResolved,
    AppActorDeferredPurchaseEvent.fromJson,
  );

  readonly onSdkLog = new AppActorEventStream(SDK_EVENTS.sdkLog, AppActorSdkLogEvent.fromJson);

  enableSearchAdsTracking(options?: AppActorSearchAdsOptions): void {
    this.stagedAsaOptions = resolveSearchAdsOptions(options);
  }

  async setIdentityTokenProvider(provider: AppActorIdentityTokenProvider | null): Promise<void> {
    await this.setIdentityTokenProviderInternal(provider, false);
  }

  private async setIdentityTokenProviderInternal(
    provider: AppActorIdentityTokenProvider | null,
    bypassConfigureGate: boolean,
  ): Promise<void> {
    if (provider === null) {
      this.identityTokenProviderVersion += 1;
      this.identityTokenProvider = null;
      this.detachIdentityTokenListener();
      await this.call(METHOD_NAMES.setIdentityTokenProviderEnabled, { enabled: false }, bypassConfigureGate);
      return;
    }
    if (typeof provider !== 'function') {
      throw new Error('provider must be a function or null.');
    }

    const previous = this.identityTokenProvider;
    const version = (this.identityTokenProviderVersion += 1);
    this.identityTokenProvider = provider;

    await this.ensureIdentityTokenListenerReady();
    if (version !== this.identityTokenProviderVersion) {
      return;
    }

    try {
      await this.call(METHOD_NAMES.setIdentityTokenProviderEnabled, { enabled: true }, bypassConfigureGate);
    } catch (error) {
      if (version === this.identityTokenProviderVersion) {
        this.identityTokenProvider = previous;
        if (!previous) {
          this.detachIdentityTokenListener();
        }
      }
      throw error;
    }
  }

  private async ensureIdentityTokenListenerReady(): Promise<boolean> {
    if (!this.identityTokenListenerPromise) {
      const registration: Promise<PluginListenerHandle | undefined> = addNativeListener(
        SDK_EVENTS.identityTokenRequested,
        (event) => {
          void this.handleIdentityTokenRequested(event);
        },
      ).catch(() => {
        if (this.identityTokenListenerPromise === registration) {
          this.identityTokenListenerPromise = undefined;
        }
        return undefined;
      });
      this.identityTokenListenerPromise = registration;
    }
    return (await this.identityTokenListenerPromise) != null;
  }

  private detachIdentityTokenListener(): void {
    const registration = this.identityTokenListenerPromise;
    this.identityTokenListenerPromise = undefined;
    registration?.then((handle) => handle?.remove()).catch(() => undefined);
  }

  private async handleIdentityTokenRequested(event: NativeEventEnvelope): Promise<void> {
    if (!event?.json) {
      return;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(event.json);
    } catch {
      return;
    }
    if (!isRecord(payload)) {
      return;
    }
    const callId = typeof payload.call_id === 'string' && payload.call_id.trim() ? payload.call_id : null;
    if (!callId) {
      return;
    }
    const forceRefresh = asBoolean(payload.force_refresh) === true;

    const provider = this.identityTokenProvider;
    const version = this.identityTokenProviderVersion;
    if (!provider) {
      await execute(METHOD_NAMES.completeIdentityTokenRequest, {
        call_id: callId,
        error: 'Identity token provider cleared',
      }).catch(() => undefined);
      return;
    }

    let response: JsonObject;
    try {
      const token = await provider(forceRefresh);
      if (this.identityTokenProvider !== provider || this.identityTokenProviderVersion !== version) {
        response = { call_id: callId, error: 'Identity token provider cleared' };
      } else if (token != null && typeof token !== 'string') {
        response = { call_id: callId, error: 'Identity token provider returned a non-string value' };
      } else {
        response = { call_id: callId, token: token ?? null };
      }
    } catch {
      response = {
        call_id: callId,
        error: 'Identity token provider failed',
      };
    }
    await execute(METHOD_NAMES.completeIdentityTokenRequest, response).catch(() => undefined);
  }

  async configure(apiKey: AppActorApiKey, options: AppActorConfigureOptions = {}): Promise<void> {
    const payload: JsonObject = {
      api_key: resolveApiKey(apiKey),
      ...(options.appUserId !== undefined ? { app_user_id: options.appUserId } : {}),
      options: {
        ...new AppActorOptions(options.options?.logLevel, options.options?.integrationEnvironment).toJson(),
        platform_info: {
          flavor: 'capacitor',
          version: appActorCapacitorVersion,
        },
      },
    };
    // Sent once, by the configure that follows enableSearchAdsTracking(). Taken now so a concurrent
    // configure() doesn't send it too, and put back if this one fails, unless a reset came in between.
    const asaOptions = this.stagedAsaOptions;
    this.stagedAsaOptions = undefined;
    const resets = this.resets;

    const provider = options.options?.identityTokenProvider;
    let releaseConfigureGate: (() => void) | undefined;
    let chainedGate: Promise<void> | undefined;
    if (provider != null) {
      const gate = new Promise<void>((resolve) => {
        releaseConfigureGate = resolve;
      });
      const previousGate = this.pendingConfigure;
      chainedGate = previousGate ? Promise.all([previousGate, gate]).then(() => undefined) : gate;
      this.pendingConfigure = chainedGate;
    }

    setSdkLogMirroring(isDevelopmentRuntime());
    this.configuring += 1;
    try {
      let enabledProviderVersion: number | undefined;
      if (provider != null) {
        const expectedVersion = this.identityTokenProviderVersion + 1;
        await this.setIdentityTokenProviderInternal(provider, true);
        if (resets !== this.resets) {
          return;
        }
        if (this.identityTokenProviderVersion === expectedVersion) {
          enabledProviderVersion = expectedVersion;
        }
      }
      try {
        await this.call(METHOD_NAMES.configure, payload, true);
      } catch (error) {
        if (
          enabledProviderVersion !== undefined &&
          resets === this.resets &&
          this.identityTokenProviderVersion === enabledProviderVersion
        ) {
          await this.setIdentityTokenProviderInternal(null, true).catch(() => undefined);
        }
        throw error;
      }
      if (asaOptions && currentPlatform() === 'ios' && resets === this.resets) {
        await this.call(METHOD_NAMES.enableAppleSearchAdsTracking, asaOptions.toJson(), true);
      }
    } catch (error) {
      if (resets === this.resets) {
        this.stagedAsaOptions ??= asaOptions;
      }
      throw error;
    } finally {
      this.configuring -= 1;
      releaseConfigureGate?.();
      if (chainedGate && this.pendingConfigure === chainedGate) {
        this.pendingConfigure = undefined;
      }
    }
    await this.replayCustomerInfoIfMissed(resets);
  }

  /** Replays cached customer info when attaching to an already-configured native instance (no network call). */
  private async replayCustomerInfoIfMissed(resets: number): Promise<void> {
    // Checked first: a reset that overtook configure() would hold the read until it finishes.
    if (this.configuring > 0 || hasReceivedCustomerInfo() || resets !== this.resets || !hasCustomerInfoListeners()) {
      return;
    }
    // A failed read leaves configure() successful: `{}` has no app_user_id.
    const info = await this.call(METHOD_NAMES.getCachedCustomerInfo).catch((): JsonObject => ({}));
    if (!hasReceivedCustomerInfo() && resets === this.resets && typeof info.app_user_id === 'string') {
      replayCustomerInfo(info);
    }
  }

  /**
   * Signs the user out of AppActor. Await it before reloading or navigating the page, or before
   * configuring from another WebView: native ignores a configure that arrives while it resets, and
   * only this page knows to wait.
   */
  async reset(): Promise<void> {
    // Cleared up front so a configure() made before this resolves keeps what it sets.
    this.resets += 1;
    this.stagedAsaOptions = undefined;
    this.identityTokenProviderVersion += 1;
    this.identityTokenProvider = null;
    this.detachIdentityTokenListener();
    AppActorUI.instance.clearActivePresentations();
    beginReset();

    const reset = this.call(METHOD_NAMES.reset, undefined, true);
    const settled = reset.then(
      () => undefined,
      () => undefined,
    );
    this.pendingReset = settled;
    try {
      await reset;
    } finally {
      endReset();
      if (this.pendingReset === settled) {
        this.pendingReset = undefined;
      }
    }
  }

  async sdkVersion(): Promise<string> {
    const response = await this.call(METHOD_NAMES.getSdkVersion);
    return optionalString(response.value, 'value') ?? '';
  }

  async setLogLevel(level: AppActorLogLevel): Promise<void> {
    await this.call(METHOD_NAMES.setLogLevel, { log_level: level });
  }

  async logIn(appUserId: string): Promise<AppActorCustomerInfo> {
    const response = await this.call(METHOD_NAMES.logIn, {
      new_app_user_id: appUserId,
    });
    return AppActorCustomerInfo.fromJson(response);
  }

  async logInWithIdentityToken(): Promise<AppActorCustomerInfo> {
    return AppActorCustomerInfo.fromJson(await this.call(METHOD_NAMES.logInWithIdentityToken));
  }

  async logOut(): Promise<boolean> {
    const response = await this.call(METHOD_NAMES.logOut);
    return asBoolean(response.value) === true;
  }

  async getAppUserId(): Promise<string | null> {
    const response = await this.call(METHOD_NAMES.getAppUserId);
    return optionalString(response.value, 'value') ?? null;
  }

  async getIsAnonymous(): Promise<boolean> {
    const response = await this.call(METHOD_NAMES.getIsAnonymous);
    return asBoolean(response.value) === true;
  }

  async purchasePackage(
    pkg: AppActorPackage,
    options: AppActorPurchasePackageOptions = {},
  ): Promise<AppActorPurchaseResult> {
    if (options.quantity != null) {
      if (!Number.isInteger(options.quantity)) {
        throw new Error('Purchase quantity must be an integer.');
      }
      if (options.quantity < 1) {
        throw new Error('Purchase quantity must be at least 1.');
      }
    }

    const offeringId = options.offeringId ?? pkg.offeringId;
    const payload: JsonObject = {
      package_id: pkg.id,
      ...(offeringId != null ? { offering_id: offeringId } : {}),
      ...(options.oldPurchaseToken ? { old_purchase_token: options.oldPurchaseToken } : {}),
      ...(options.replacementMode ? { replacement_mode: options.replacementMode } : {}),
      ...(options.quantity != null ? { quantity: options.quantity } : {}),
    };

    const response = await this.call(METHOD_NAMES.purchasePackage, payload);
    return AppActorPurchaseResult.fromJson(response);
  }

  async restorePurchases(options: AppActorRestorePurchasesOptions = {}): Promise<AppActorCustomerInfo> {
    const response = await this.call(METHOD_NAMES.restorePurchases, {
      ...(options.syncWithAppStore != null ? { sync_with_app_store: options.syncWithAppStore } : {}),
    });
    return AppActorCustomerInfo.fromJson(response);
  }

  async syncPurchases(): Promise<AppActorCustomerInfo> {
    return AppActorCustomerInfo.fromJson(await this.call(METHOD_NAMES.syncPurchases));
  }

  /** @deprecated Use `syncPurchases()`. */
  async quietSyncPurchases(): Promise<AppActorCustomerInfo> {
    return AppActorCustomerInfo.fromJson(await this.call(METHOD_NAMES.quietSyncPurchases));
  }

  async drainReceiptQueueAndRefreshCustomer(): Promise<AppActorCustomerInfo> {
    return AppActorCustomerInfo.fromJson(await this.call(METHOD_NAMES.drainReceiptQueueAndRefreshCustomer));
  }

  async setFallbackOfferings(bytes: Uint8Array | ArrayBuffer): Promise<void> {
    const payload = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    await this.call(METHOD_NAMES.setFallbackOfferings, {
      json_data: bytesToBase64(payload),
    });
  }

  async getCustomerInfo(): Promise<AppActorCustomerInfo> {
    return AppActorCustomerInfo.fromJson(await this.call(METHOD_NAMES.getCustomerInfo));
  }

  async getOfferings(): Promise<AppActorOfferings> {
    return AppActorOfferings.fromJson(await this.call(METHOD_NAMES.getOfferings));
  }

  /**
   * Fetches offerings (see `getOfferings`) and returns the one with the given
   * `offeringKey`, or `undefined` if the app has no such offering.
   *
   * ```ts
   * const onboarding = await AppActor.instance.getOffering('onboarding');
   * ```
   */
  async getOffering(offeringKey: string): Promise<AppActorOffering | undefined> {
    return (await this.getOfferings()).getOffering(offeringKey);
  }

  async activeEntitlementKeysOffline(): Promise<Set<string>> {
    const response = await this.call(METHOD_NAMES.activeEntitlementKeysOffline);
    return new Set(asStringArray(response.keys, 'keys'));
  }

  async getCachedOfferings(): Promise<AppActorOfferings | null> {
    const response = await this.call(METHOD_NAMES.getCachedOfferings);
    // 'current' is optional and omitted by the iOS encoder when no offering is
    // flagged current, so probe on the always-present 'all'/'verification' keys.
    return decodeCached(response, ['all', 'verification'], AppActorOfferings.fromJson);
  }

  async getCachedRemoteConfigs(): Promise<AppActorRemoteConfigs | null> {
    const response = await this.call(METHOD_NAMES.getCachedRemoteConfigs);
    return decodeCached(response, ['items'], AppActorRemoteConfigs.fromJson);
  }

  async getCachedCustomerInfo(): Promise<AppActorCustomerInfo> {
    return AppActorCustomerInfo.fromJson(await this.call(METHOD_NAMES.getCachedCustomerInfo));
  }

  /** Android asks Google Play; iOS always answers `true`; the web answers `false`. */
  async canMakePurchases(): Promise<boolean> {
    const platform = currentPlatform();
    if (platform !== 'android') {
      return platform === 'ios';
    }
    const response = await this.call(METHOD_NAMES.canMakePurchases);
    return asBoolean(response.value) === true;
  }

  /** The Google Play storefront; `null` on iOS and the web. */
  async getStorefront(): Promise<AppActorStorefront | null> {
    if (currentPlatform() !== 'android') {
      return null;
    }
    const response = await this.call(METHOD_NAMES.getStorefront);
    return decodeCached(response, ['store'], AppActorStorefront.fromJson);
  }

  /** What Google Play supports on this device; empty on iOS and the web. */
  async getStoreCapabilities(): Promise<Set<AppActorStoreCapability>> {
    if (currentPlatform() !== 'android') {
      return new Set();
    }
    const response = await this.call(METHOD_NAMES.getStoreCapabilities);
    return new Set(
      asStringArray(response.value, 'value')
        .map(parseStoreCapability)
        .filter((entry): entry is AppActorStoreCapability => entry != null),
    );
  }

  async setAttributes(attributes: AppActorKeyValueInput): Promise<void> {
    await this.call(METHOD_NAMES.setAttributes, {
      attributes: normalizeKeyValues(attributes, 'attributes'),
    });
  }

  async setAttribute(key: string, value: unknown): Promise<void> {
    validateCustomKey(key);
    await this.call(METHOD_NAMES.setAttribute, {
      key,
      value: normalizeAttributeValue(value),
    });
  }

  async unsetAttribute(key: string): Promise<void> {
    validateCustomKey(key);
    await this.call(METHOD_NAMES.unsetAttribute, { key });
  }

  async setEmail(email: string | null): Promise<void> {
    if (email != null) {
      validateEmail(email);
    }
    await this.call(METHOD_NAMES.setEmail, { email: email ?? null });
  }

  async setDisplayName(displayName: string | null): Promise<void> {
    await this.call(METHOD_NAMES.setDisplayName, {
      display_name: displayName ?? null,
    });
  }

  async setPhoneNumber(phoneNumber: string | null): Promise<void> {
    if (phoneNumber != null) {
      validatePhoneNumber(phoneNumber);
    }
    await this.call(METHOD_NAMES.setPhoneNumber, {
      phone_number: phoneNumber ?? null,
    });
  }

  async setIntegrationConsent(
    purpose: AppActorIntegrationConsentPurpose,
    decision: AppActorIntegrationConsentDecision,
  ): Promise<void> {
    if (typeof purpose !== 'string') {
      throw new Error('purpose must be a string.');
    }
    if (typeof decision !== 'string') {
      throw new Error('decision must be a string.');
    }
    await this.call(METHOD_NAMES.setIntegrationConsent, { purpose, decision });
  }

  async setIntegrationIdentifier(identifier: AppActorIntegrationIdentifier, value: string): Promise<void> {
    if (typeof identifier !== 'string') {
      throw new Error('identifier must be a string.');
    }
    if (typeof value !== 'string') {
      throw new Error('value must be a string.');
    }
    await this.call(METHOD_NAMES.setIntegrationIdentifier, { identifier, value });
  }

  async setIntegrationIdentifiers(identifiers: AppActorIntegrationIdentifiersInput): Promise<void> {
    await this.call(METHOD_NAMES.setIntegrationIdentifiers, {
      identifiers: normalizeIntegrationIdentifiers(identifiers),
    });
  }

  async clearIntegrationIdentifier(identifier: AppActorIntegrationIdentifier): Promise<void> {
    if (typeof identifier !== 'string') {
      throw new Error('identifier must be a string.');
    }
    await this.call(METHOD_NAMES.clearIntegrationIdentifier, { identifier });
  }

  async collectDeviceIdentifiers(options?: AppActorCollectDeviceIdentifiersOptions): Promise<void> {
    if (options !== undefined && !isRecord(options)) {
      throw new Error('options must be an object.');
    }
    const payload: JsonObject = {};
    if (options?.idfa != null) {
      if (typeof options.idfa !== 'string') {
        throw new Error('options.idfa must be a string.');
      }
      payload.idfa = options.idfa;
    }
    await this.call(METHOD_NAMES.collectDeviceIdentifiers, payload);
  }

  async getRemoteConfigs(): Promise<AppActorRemoteConfigs> {
    return AppActorRemoteConfigs.fromJson(await this.call(METHOD_NAMES.getRemoteConfigs));
  }

  async getRemoteConfig(key: string): Promise<AppActorRemoteConfigItem | null> {
    const response = await this.call(METHOD_NAMES.getRemoteConfig, { key });
    return decodeCached(response, ['key', 'value_type'], AppActorRemoteConfigItem.fromJson);
  }

  async getRemoteConfigBool(key: string): Promise<boolean | null> {
    return (await this.getRemoteConfig(key))?.boolValue ?? null;
  }

  async getRemoteConfigString(key: string): Promise<string | null> {
    return (await this.getRemoteConfig(key))?.stringValue ?? null;
  }

  async getRemoteConfigNumber(key: string): Promise<number | null> {
    return (await this.getRemoteConfig(key))?.numberValue ?? null;
  }

  async getRemoteConfigInt(key: string): Promise<number | null> {
    const value = (await this.getRemoteConfig(key))?.numberValue;
    if (value == null) {
      return null;
    }
    return Number.isInteger(value) ? value : null;
  }

  async presentOfferCodeRedeemSheet(): Promise<void> {
    requireIos('presentOfferCodeRedeemSheet');
    await this.call(METHOD_NAMES.presentOfferCodeRedeemSheet);
  }

  async getAsaDiagnostics(): Promise<AppActorAsaDiagnostics | null> {
    requireIos('getAsaDiagnostics');
    const response = await this.call(METHOD_NAMES.getAsaDiagnostics);
    return decodeCached(
      response,
      ['attribution_completed', 'pending_purchase_event_count', 'debug_mode'],
      AppActorAsaDiagnostics.fromJson,
    );
  }

  async getPendingAsaPurchaseEventCount(): Promise<number> {
    requireIos('getPendingAsaPurchaseEventCount');
    const response = await this.call(METHOD_NAMES.getPendingAsaPurchaseEventCount);
    return optionalInteger(response.value, 'value') ?? 0;
  }

  async getAsaFirstInstallOnDevice(): Promise<boolean> {
    requireIos('getAsaFirstInstallOnDevice');
    const response = await this.call(METHOD_NAMES.getAsaFirstInstallOnDevice);
    return asBoolean(response.value) === true;
  }

  async getAsaFirstInstallOnAccount(): Promise<boolean> {
    requireIos('getAsaFirstInstallOnAccount');
    const response = await this.call(METHOD_NAMES.getAsaFirstInstallOnAccount);
    return asBoolean(response.value) === true;
  }

  async purchaseFromIntent(intent: AppActorPurchaseIntent): Promise<AppActorPurchaseResult> {
    requireIos('purchaseFromIntent');
    const response = await this.call(METHOD_NAMES.purchaseFromIntent, {
      intent_id: intent.intentId,
    });
    return AppActorPurchaseResult.fromJson(response);
  }

  parseAsWebPurchaseRedemption(url: string): AppActorWebPurchaseRedemption | null {
    return AppActorWebPurchaseRedemption.parse(url);
  }

  async redeemWebPurchase(redemption: AppActorWebPurchaseRedemption): Promise<AppActorWebPurchaseRedemptionResult> {
    const response = await this.call(METHOD_NAMES.redeemWebPurchase, {
      token: redemption.token,
    });
    return AppActorWebPurchaseRedemptionResult.fromJson(response);
  }
}
