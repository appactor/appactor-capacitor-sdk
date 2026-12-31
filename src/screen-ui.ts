import type { AppActorKeyValueInput } from './attributes';
import { normalizePlacementKeyValues } from './attributes';
import { bytesToBase64, execute, isDevelopmentRuntime } from './bridge';
import type { AppActorEventSubscription } from './events';
import { AppActorEventStream, SDK_EVENTS, ensureEventRegistered, subscribe } from './events';
import type { JsonObject } from './internal/json';
import { asBoolean, fromEntries, isRecord, optionalString, requireString } from './internal/json';
import type {
  AppActorScreenActionContext,
  AppActorScreenActionHandler,
  AppActorScreenActionResult,
  AppActorScreenEnvironment,
  AppActorScreenUrlOpener,
} from './screen-models';
import {
  AppActorScreenEvent,
  AppActorScreenEventType,
  AppActorScreenPurchaseOutcomeType,
  AppActorScreenRestoreOutcomeType,
  AppActorUIBridgeInfo,
  AppActorUICapabilityCheck,
  isValidScreenActionStatus,
  isValidScreenEnvironment,
} from './screen-models';

/** Native bridge method names for presenting and controlling modal screens. */
export const UI_METHOD_NAMES = {
  getUiBridgeInfo: 'get_ui_bridge_info',
  checkUiCapabilities: 'check_ui_capabilities',
  configureUi: 'configure_ui',
  preloadPlacement: 'preload_placement',
  presentPlacement: 'present_placement',
  presentPreview: 'present_preview',
  dismissScreen: 'dismiss_screen',
  registerScreenAction: 'register_screen_action',
  unregisterScreenAction: 'unregister_screen_action',
  completeScreenAction: 'complete_screen_action',
  setUrlOpenerEnabled: 'set_url_opener_enabled',
  completeUrlOpen: 'complete_url_open',
  recoverPresentation: 'recover_presentation',
} as const;

const APP_ACTOR_UI_SINGLETON_GUARD = Symbol('AppActorUI.singleton');
const MIN_TIMEOUT_MS = 1;
const MAX_TIMEOUT_MS = 3_600_000;
const MAX_EARLY_EVENTS_PER_ID = 16;
const MAX_EARLY_EVENT_IDS = 8;

/** Options for configuring native screen delivery. */
export interface AppActorConfigureUIOptions {
  environment?: AppActorScreenEnvironment;
  appId?: string;
  fallbackScreens?: Record<string, Uint8Array | ArrayBuffer>;
}

/** Options for preloading a placement. */
export interface AppActorPreloadPlacementOptions {
  attributes?: AppActorKeyValueInput;
  timeoutMs?: number;
}

/** Options for presenting a placement. */
export interface AppActorPresentPlacementOptions {
  attributes?: AppActorKeyValueInput;
  timeoutMs?: number;
  animated?: boolean;
  dismissOnPurchase?: boolean;
  onEvent?: (event: AppActorScreenEvent) => void;
}

/** Options for presenting a preview link or token. */
export interface AppActorPresentPreviewOptions {
  timeoutMs?: number;
  animated?: boolean;
  dismissOnPurchase?: boolean;
  onEvent?: (event: AppActorScreenEvent) => void;
}

/** Callback invoked for screen events emitted by presented placements (`placementKey`) or previews (`null`). */
export type AppActorGlobalScreenEventListener = (placementKey: string | null, event: AppActorScreenEvent) => void;

interface PresentationEntry {
  readonly placementKey: string | null;
  readonly dismissOnPurchase: boolean;
  readonly onEvent?: (event: AppActorScreenEvent) => void;
  autoDismissRequested: boolean;
}

interface PresentMetadata {
  readonly placementKey: string | null;
  readonly dismissOnPurchase: boolean;
  readonly onEvent?: (event: AppActorScreenEvent) => void;
}

class ScreenEventStream extends AppActorEventStream<AppActorScreenEvent> {
  constructor(
    private readonly subscribeFn: (listener: (value: AppActorScreenEvent) => void) => AppActorEventSubscription,
  ) {
    super(SDK_EVENTS.screenEvent, AppActorScreenEvent.fromJson);
  }

  override addListener(listener: (value: AppActorScreenEvent) => void): AppActorEventSubscription {
    return this.subscribeFn(listener);
  }
}

function shouldAutoDismiss(event: AppActorScreenEvent): boolean {
  if (event.type === AppActorScreenEventType.Purchase) {
    const outcome = event.purchase?.outcome;
    return (
      outcome === AppActorScreenPurchaseOutcomeType.Success || outcome === AppActorScreenPurchaseOutcomeType.Queued
    );
  }
  if (event.type === AppActorScreenEventType.Restore) {
    const restore = event.restore;
    return (
      restore?.outcome === AppActorScreenRestoreOutcomeType.Success &&
      ((restore.activeEntitlementCount ?? 0) > 0 || (restore.activeEntitlementKeys?.length ?? 0) > 0)
    );
  }
  return false;
}

function requireNonBlank(value: string, fieldName: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${fieldName} must not be empty.`);
  }
  return value;
}

function validateTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) {
    return undefined;
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`);
  }
  return timeoutMs;
}

function encodeFallbackScreens(fallbackScreens: unknown): Record<string, string> {
  if (!isRecord(fallbackScreens)) {
    throw new Error('fallbackScreens must be an object.');
  }
  const entries: Array<readonly [string, string]> = [];
  for (const [key, value] of Object.entries(fallbackScreens)) {
    requireNonBlank(key, 'fallbackScreens key');
    let bytes: Uint8Array;
    if (value instanceof Uint8Array) {
      bytes = value;
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value);
    } else {
      throw new Error(`fallbackScreens[${key}] must be a Uint8Array or ArrayBuffer.`);
    }
    if (bytes.byteLength === 0) {
      throw new Error(`fallbackScreens[${key}] must not be empty.`);
    }
    entries.push([key, bytesToBase64(bytes)]);
  }
  return fromEntries(entries);
}

function buildPlacementPayload(placementKey: string, options?: AppActorPreloadPlacementOptions): JsonObject {
  requireNonBlank(placementKey, 'placementKey');
  const timeoutMs = validateTimeoutMs(options?.timeoutMs);
  return {
    placement_key: placementKey,
    ...(options?.attributes !== undefined
      ? { attributes: normalizePlacementKeyValues(options.attributes, 'attributes') }
      : {}),
    ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
  };
}

/**
 * Native modal screen presentation API for Capacitor apps on iOS and Android.
 *
 * Screens always render as native modals outside the WebView; calls on the web reject cleanly.
 */
export class AppActorUI {
  static readonly instance = new AppActorUI(APP_ACTOR_UI_SINGLETON_GUARD);

  private readonly presentations = new Map<string, PresentationEntry>();
  private readonly earlyEvents = new Map<string, AppActorScreenEvent[]>();
  private readonly actionHandlers = new Map<string, AppActorScreenActionHandler>();
  private readonly screenEventListeners = new Set<{ readonly listener: (event: AppActorScreenEvent) => void }>();
  private pendingPresentations = 0;
  private presentationGeneration = 0;
  private urlOpener: AppActorScreenUrlOpener | null = null;

  private screenEventSubscription?: AppActorEventSubscription;
  private actionSubscription?: AppActorEventSubscription;
  private urlSubscription?: AppActorEventSubscription;

  /**
   * Optional global listener invoked for tracked screen events with the placement key
   * (or `null` for previews). Survives `configure()` and `clearActivePresentations()`.
   */
  onEvent: AppActorGlobalScreenEventListener | null = null;

  /** Stream of decoded screen lifecycle, commerce, and action events. */
  readonly onScreenEvent: AppActorEventStream<AppActorScreenEvent> = new ScreenEventStream((listener) => {
    const entry = { listener };
    this.screenEventListeners.add(entry);
    this.ensureScreenEventSubscribed();
    return {
      remove: () => {
        this.screenEventListeners.delete(entry);
      },
    };
  });

  private constructor(guard: symbol) {
    if (guard !== APP_ACTOR_UI_SINGLETON_GUARD) {
      throw new Error('AppActorUI cannot be instantiated directly. Use AppActorUI.instance.');
    }
  }

  /** `true` while an active screen presentation is tracked. */
  get isPresenting(): boolean {
    return this.presentations.size > 0;
  }

  /** Returns version and capability metadata for the native screen bridge. */
  async getBridgeInfo(): Promise<AppActorUIBridgeInfo> {
    const response = await execute(UI_METHOD_NAMES.getUiBridgeInfo);
    return AppActorUIBridgeInfo.fromJson(response);
  }

  /** Checks whether the native screen bridge supports every required capability. */
  async checkCapabilities(required: readonly string[]): Promise<AppActorUICapabilityCheck> {
    if (!Array.isArray(required)) {
      throw new Error('required must be an array of capability names.');
    }
    const items = required.map((item, index) => requireString(item, `required[${index}]`));
    const response = await execute(UI_METHOD_NAMES.checkUiCapabilities, { required: items });
    return AppActorUICapabilityCheck.fromJson(response);
  }

  /** Configures screen delivery environment, optional app identifier, and offline fallback packs. */
  async configure(options: AppActorConfigureUIOptions = {}): Promise<void> {
    if (!isRecord(options)) {
      throw new Error('options must be an object.');
    }
    const payload: JsonObject = {};
    if (options.environment !== undefined) {
      if (typeof options.environment !== 'string' || !isValidScreenEnvironment(options.environment)) {
        throw new Error('environment must be "production" or "sandbox".');
      }
      payload.environment = options.environment;
    }
    if (options.appId !== undefined) {
      if (typeof options.appId !== 'string') {
        throw new Error('appId must be a string.');
      }
      payload.app_id = options.appId;
    }
    if (options.fallbackScreens !== undefined) {
      payload.fallback_screens = encodeFallbackScreens(options.fallbackScreens);
    }
    await execute(UI_METHOD_NAMES.configureUi, payload);
  }

  /** Preloads the eligible screen for a placement without presenting it. */
  async preloadPlacement(placementKey: string, options: AppActorPreloadPlacementOptions = {}): Promise<void> {
    const payload = buildPlacementPayload(placementKey, options);
    await execute(UI_METHOD_NAMES.preloadPlacement, payload);
  }

  /** Resolves and presents the eligible screen for a placement as a native modal. */
  async presentPlacement(placementKey: string, options: AppActorPresentPlacementOptions = {}): Promise<void> {
    const payload: JsonObject = {
      ...buildPlacementPayload(placementKey, options),
      ...(options.animated !== undefined ? { animated: options.animated } : {}),
    };
    await this.presentWithEarlyEventBuffer(UI_METHOD_NAMES.presentPlacement, payload, {
      placementKey,
      dismissOnPurchase: options.dismissOnPurchase ?? true,
      onEvent: options.onEvent,
    });
  }

  /** Resolves and presents a screen preview link or token as a native modal. */
  async presentPreview(tokenOrUrl: string, options: AppActorPresentPreviewOptions = {}): Promise<void> {
    requireNonBlank(tokenOrUrl, 'tokenOrUrl');
    const timeoutMs = validateTimeoutMs(options.timeoutMs);
    const payload: JsonObject = {
      token_or_url: tokenOrUrl,
      ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
      ...(options.animated !== undefined ? { animated: options.animated } : {}),
    };
    await this.presentWithEarlyEventBuffer(UI_METHOD_NAMES.presentPreview, payload, {
      placementKey: null,
      dismissOnPurchase: options.dismissOnPurchase ?? true,
      onEvent: options.onEvent,
    });
  }

  /** Dismisses the active screen presentation, returning `false` if none is tracked or dismissal fails. */
  async dismiss(): Promise<boolean> {
    if (this.presentations.size === 0) {
      return false;
    }
    const ids = Array.from(this.presentations.keys());
    const presentationId = ids[ids.length - 1];
    const payload: JsonObject = presentationId !== undefined ? { presentation_id: presentationId } : {};
    try {
      const response = await execute(UI_METHOD_NAMES.dismissScreen, payload);
      return asBoolean(response.dismissed) === true;
    } catch {
      return false;
    }
  }

  /** Registers a host handler for named custom actions emitted by presented screens. */
  async registerScreenAction(name: string, handler: AppActorScreenActionHandler): Promise<void> {
    requireNonBlank(name, 'name');
    if (typeof handler !== 'function') {
      throw new Error('handler must be a function.');
    }
    const normalizedName = name.trim();
    await this.ensureActionListenerReady();

    const previous = this.actionHandlers.get(normalizedName);
    this.actionHandlers.set(normalizedName, handler);
    try {
      await execute(UI_METHOD_NAMES.registerScreenAction, { name: normalizedName });
    } catch (error) {
      if (this.actionHandlers.get(normalizedName) === handler) {
        if (previous) {
          this.actionHandlers.set(normalizedName, previous);
        } else {
          this.actionHandlers.delete(normalizedName);
        }
      }
      throw error;
    }
  }

  /** Unregisters a previously registered custom action handler. */
  async unregisterScreenAction(name: string): Promise<void> {
    requireNonBlank(name, 'name');
    const normalizedName = name.trim();
    this.actionHandlers.delete(normalizedName);
    await execute(UI_METHOD_NAMES.unregisterScreenAction, { name: normalizedName });
  }

  /** Registers or clears the host handler for external URLs and deep links from presented screens. */
  async registerUrlOpener(handler: AppActorScreenUrlOpener | null): Promise<void> {
    if (handler === null) {
      this.urlOpener = null;
      await execute(UI_METHOD_NAMES.setUrlOpenerEnabled, { enabled: false });
      return;
    }
    if (typeof handler !== 'function') {
      throw new Error('handler must be a function or null.');
    }
    await this.ensureUrlListenerReady();

    const previous = this.urlOpener;
    this.urlOpener = handler;
    try {
      await execute(UI_METHOD_NAMES.setUrlOpenerEnabled, { enabled: true });
    } catch (error) {
      if (this.urlOpener === handler) {
        this.urlOpener = previous;
      }
      throw error;
    }
  }

  /** Clears tracked presentation handles and buffered events without removing app-wide handlers. */
  clearActivePresentations(): void {
    this.presentationGeneration += 1;
    this.presentations.clear();
    this.earlyEvents.clear();
  }

  /** Resets in-memory screen UI state and internal subscriptions for tests. */
  resetForTesting(): void {
    this.presentationGeneration += 1;
    this.presentations.clear();
    this.earlyEvents.clear();
    this.actionHandlers.clear();
    this.screenEventListeners.clear();
    this.pendingPresentations = 0;
    this.onEvent = null;
    this.urlOpener = null;

    this.screenEventSubscription?.remove();
    this.screenEventSubscription = undefined;
    this.actionSubscription?.remove();
    this.actionSubscription = undefined;
    this.urlSubscription?.remove();
    this.urlSubscription = undefined;
  }

  private async presentWithEarlyEventBuffer(
    method: string,
    payload: JsonObject,
    metadata: PresentMetadata,
  ): Promise<void> {
    await this.ensureScreenEventReady();
    const generation = this.presentationGeneration;
    this.pendingPresentations += 1;
    try {
      const response = await execute(method, payload);
      const presentationId = requireString(response.presentation_id, 'presentation_id');
      if (generation !== this.presentationGeneration) {
        void execute(UI_METHOD_NAMES.dismissScreen, { presentation_id: presentationId }).catch(() => undefined);
        return;
      }
      this.presentations.set(presentationId, {
        placementKey: metadata.placementKey,
        dismissOnPurchase: metadata.dismissOnPurchase,
        onEvent: metadata.onEvent,
        autoDismissRequested: false,
      });
      const buffered = this.earlyEvents.get(presentationId);
      if (buffered) {
        this.earlyEvents.delete(presentationId);
        for (const event of buffered) {
          this.deliverPresentationEvent(presentationId, event);
        }
      }
    } finally {
      this.pendingPresentations -= 1;
      if (this.pendingPresentations === 0) {
        this.flushUnclaimedEarlyEvents();
      }
    }
  }

  private ensureScreenEventSubscribed(): void {
    this.screenEventSubscription ??= subscribe(SDK_EVENTS.screenEvent, (payload) => {
      this.handleScreenEventPayload(payload);
    });
  }

  private async ensureScreenEventReady(): Promise<boolean> {
    this.ensureScreenEventSubscribed();
    return ensureEventRegistered(SDK_EVENTS.screenEvent);
  }

  private async ensureActionListenerReady(): Promise<boolean> {
    this.actionSubscription ??= subscribe(SDK_EVENTS.screenActionRequested, (payload) => {
      void this.handleActionRequested(payload);
    });
    return ensureEventRegistered(SDK_EVENTS.screenActionRequested);
  }

  private async ensureUrlListenerReady(): Promise<boolean> {
    this.urlSubscription ??= subscribe(SDK_EVENTS.screenUrlOpenRequested, (payload) => {
      void this.handleUrlOpenRequested(payload);
    });
    return ensureEventRegistered(SDK_EVENTS.screenUrlOpenRequested);
  }

  private handleScreenEventPayload(payload: JsonObject): void {
    let event: AppActorScreenEvent;
    try {
      event = AppActorScreenEvent.fromJson(payload);
    } catch (error) {
      if (isDevelopmentRuntime()) {
        console.debug(
          `[AppActorUI] Dropped malformed "${SDK_EVENTS.screenEvent}" event: ` +
            (error instanceof Error ? error.message : String(error)),
        );
      }
      return;
    }

    if (this.presentations.has(event.presentationId)) {
      this.deliverPresentationEvent(event.presentationId, event);
      return;
    }

    if (this.pendingPresentations <= 0) {
      this.notifyScreenEventListeners(event);
      return;
    }

    const existing = this.earlyEvents.get(event.presentationId);
    if (existing) {
      if (existing.length >= MAX_EARLY_EVENTS_PER_ID) {
        existing.shift();
      }
      existing.push(event);
      return;
    }

    while (this.earlyEvents.size >= MAX_EARLY_EVENT_IDS) {
      const oldestKey = this.earlyEvents.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.earlyEvents.delete(oldestKey);
    }
    this.earlyEvents.set(event.presentationId, [event]);
  }

  private flushUnclaimedEarlyEvents(): void {
    if (this.earlyEvents.size === 0) {
      return;
    }
    const unclaimed = Array.from(this.earlyEvents.values());
    this.earlyEvents.clear();
    for (const events of unclaimed) {
      for (const event of events) {
        this.notifyScreenEventListeners(event);
      }
    }
  }

  private notifyScreenEventListeners(event: AppActorScreenEvent): void {
    for (const entry of Array.from(this.screenEventListeners)) {
      try {
        entry.listener(event);
      } catch (error) {
        console.error('[AppActor] An event listener threw:', error);
      }
    }
  }

  private deliverPresentationEvent(presentationId: string, event: AppActorScreenEvent): void {
    const entry = this.presentations.get(presentationId);
    if (!entry) {
      return;
    }
    if (event.type === AppActorScreenEventType.Dismissed) {
      this.presentations.delete(presentationId);
    }
    if (entry.onEvent) {
      try {
        entry.onEvent(event);
      } catch (error) {
        console.error('[AppActorUI] A screen event listener threw:', error);
      }
    }
    if (this.onEvent) {
      try {
        this.onEvent(entry.placementKey, event);
      } catch (error) {
        console.error('[AppActorUI] A screen event listener threw:', error);
      }
    }
    this.notifyScreenEventListeners(event);
    if (
      event.type !== AppActorScreenEventType.Dismissed &&
      this.presentations.get(presentationId) === entry &&
      entry.dismissOnPurchase &&
      !entry.autoDismissRequested &&
      shouldAutoDismiss(event)
    ) {
      entry.autoDismissRequested = true;
      void execute(UI_METHOD_NAMES.dismissScreen, { presentation_id: presentationId }).catch(() => undefined);
    }
  }

  private async handleActionRequested(payload: JsonObject): Promise<void> {
    let callId: string | undefined;
    let actionId: string | undefined;
    let name: string | undefined;
    let screenId: string | null;
    let rawPayload: string | null;
    try {
      callId = optionalString(payload.call_id, 'call_id');
      actionId = optionalString(payload.action_id, 'action_id');
      name = optionalString(payload.name, 'name');
      screenId = optionalString(payload.screen_id, 'screen_id') ?? null;
      rawPayload = optionalString(payload.payload, 'payload') ?? null;
    } catch {
      return;
    }
    if (!callId) {
      return;
    }
    const ids = { call_id: callId, ...(actionId ? { action_id: actionId } : {}) };
    const handler = name && this.actionHandlers.get(name);
    if (!name || !handler) {
      await execute(UI_METHOD_NAMES.completeScreenAction, { ...ids, status: 'unavailable' }).catch(() => undefined);
      return;
    }

    const context: AppActorScreenActionContext = {
      callId,
      actionId: actionId ?? '',
      name,
      screenId,
      params: isRecord(payload.params) ? payload.params : {},
      payload: rawPayload,
    };

    let result: AppActorScreenActionResult;
    try {
      const returned = await handler(context);
      if (returned && typeof returned.status === 'string' && isValidScreenActionStatus(returned.status)) {
        result = returned;
      } else {
        result = { status: 'failed', message: 'Invalid action result status.' };
      }
    } catch (error) {
      result = {
        status: 'failed',
        message: error instanceof Error ? error.message : String(error),
      };
    }

    const responsePayload: JsonObject = {
      ...ids,
      status: result.status,
      ...(result.value != null ? { value: String(result.value) } : {}),
      ...(result.message != null ? { message: String(result.message) } : {}),
    };
    await execute(UI_METHOD_NAMES.completeScreenAction, responsePayload).catch(() => undefined);
  }

  private async handleUrlOpenRequested(payload: JsonObject): Promise<void> {
    let callId: string | undefined;
    let url: string | undefined;
    let screenId: string | null;
    try {
      callId = optionalString(payload.call_id, 'call_id');
      url = optionalString(payload.url, 'url');
      screenId = optionalString(payload.screen_id, 'screen_id') ?? null;
    } catch {
      return;
    }
    if (!callId) {
      return;
    }
    let opened = false;
    if (url && this.urlOpener) {
      try {
        opened = Boolean(
          await this.urlOpener({
            url,
            isDeepLink: asBoolean(payload.is_deep_link) === true,
            screenId,
          }),
        );
      } catch {
        opened = false;
      }
    }

    await execute(UI_METHOD_NAMES.completeUrlOpen, {
      call_id: callId,
      opened,
    }).catch(() => undefined);
  }
}
