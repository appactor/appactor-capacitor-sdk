import type { PluginListenerHandle } from '@capacitor/core';

import { addNativeListener, isDevelopmentRuntime } from './bridge';
import type { NativeEventEnvelope } from './definitions';
import type { JsonObject } from './internal/json';
import { asString, isRecord } from './internal/json';

/** The SDK event names; native delivers each event under its own name. */
export const SDK_EVENTS = {
  customerInfoUpdated: 'customer_info_updated',
  receiptPipelineEvent: 'receipt_pipeline_event',
  purchaseIntentReceived: 'purchase_intent_received',
  deferredPurchaseResolved: 'deferred_purchase_resolved',
  sdkLog: 'sdk_log',
  identityTokenRequested: 'identity_token_requested',
  screenEvent: 'screen_event',
  screenActionRequested: 'screen_action_requested',
  screenPermissionRequested: 'screen_permission_requested',
  screenUrlOpenRequested: 'screen_url_open_requested',
} as const;

export type AppActorEventSubscription = {
  remove: () => void;
};

type PayloadListener = (payload: JsonObject) => void;

const listenersByEvent = new Map<string, Set<PayloadListener>>();

// Events stay registered for the page lifetime once subscribed; log listeners attach on demand.
// Calling `removeAllListeners()` or an uncommitted iOS navigation drops listeners until reload.
const registrations = new Map<string, Promise<PluginListenerHandle | undefined>>();

type Receiver = (eventName: string, event: NativeEventEnvelope) => void;

function startRegistration(eventName: string, receive: Receiver): Promise<PluginListenerHandle | undefined> {
  const existing = registrations.get(eventName);
  if (existing) {
    return existing;
  }
  // Without the native plugin the registration fails; drop the entry so a later attempt can retry.
  const registration: Promise<PluginListenerHandle | undefined> = addNativeListener(eventName, (event) =>
    receive(eventName, event),
  ).catch(() => {
    if (registrations.get(eventName) === registration) {
      registrations.delete(eventName);
    }
    return undefined;
  });
  registrations.set(eventName, registration);
  return registration;
}

function register(eventName: string, receive: Receiver): void {
  void startRegistration(eventName, receive);
}

/**
 * Ensures the native listener for `eventName` has finished registering before a native command
 * that may emit it runs. Returns `false` when registration fails (for example on the web).
 */
export async function ensureEventRegistered(eventName: string, receive: Receiver = dispatch): Promise<boolean> {
  return (await startRegistration(eventName, receive)) != null;
}

function unregister(eventName: string): void {
  const registration = registrations.get(eventName);
  registrations.delete(eventName);
  registration?.then((handle) => handle?.remove()).catch(() => undefined);
}

function listenersOf(eventName: string): PayloadListener[] {
  return Array.from(listenersByEvent.get(eventName) ?? []);
}

function decodePayload(json?: string): JsonObject | null {
  if (!json) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function notify(listeners: readonly PayloadListener[], payload: JsonObject): void {
  for (const listener of listeners) {
    try {
      listener(payload);
    } catch (error) {
      console.error('[AppActor] An event listener threw:', error);
    }
  }
}

function dispatch(eventName: string, event: NativeEventEnvelope): void {
  const listeners = listenersOf(eventName);
  const payload = listeners.length > 0 ? decodePayload(event?.json) : null;
  if (payload) {
    notify(listeners, payload);
  }
}

/*
 * Whether customer info has reached this page, from native or replayed by configure(). Once it
 * has, the page has a state, and native sends it every change after that.
 */
let customerInfoReceived = false;

function receiveCustomerInfo(eventName: string, event: NativeEventEnvelope): void {
  customerInfoReceived = true;
  dispatch(eventName, event);
}

export function hasReceivedCustomerInfo(): boolean {
  return customerInfoReceived;
}

export function hasCustomerInfoListeners(): boolean {
  return (listenersByEvent.get(SDK_EVENTS.customerInfoUpdated)?.size ?? 0) > 0;
}

/** Hands customer info that native already had to this page's listeners, as if native had sent it. */
export function replayCustomerInfo(payload: JsonObject): void {
  customerInfoReceived = true;
  notify(listenersOf(SDK_EVENTS.customerInfoUpdated), payload);
}

// Buffers iOS purchase intents received between listeners (max 5 min / 10 intents; cleared on
// reset or page reload).
const INTENT_LIFETIME_MS = 5 * 60 * 1000;
const MAX_HELD_INTENTS = 10;
let heldIntents: NativeEventEnvelope[] = [];
let resetsInFlight = 0;

function receiveIntent(eventName: string, event: NativeEventEnvelope): void {
  // During a reset an intent belongs to the user being signed out.
  if (resetsInFlight > 0 || Date.now() - (event.receivedAt ?? Date.now()) > INTENT_LIFETIME_MS) {
    return;
  }
  if (listenersOf(eventName).length === 0) {
    heldIntents = [...heldIntents, event].slice(-MAX_HELD_INTENTS);
    return;
  }
  dispatch(eventName, event);
}

function releaseHeldIntents(): void {
  const held = heldIntents;
  heldIntents = [];
  held.forEach((event) => receiveIntent(SDK_EVENTS.purchaseIntentReceived, event));
}

export function subscribe(eventName: string, listener: PayloadListener): AppActorEventSubscription {
  const listeners = listenersByEvent.get(eventName) ?? new Set<PayloadListener>();
  listenersByEvent.set(eventName, listeners);
  listeners.add(listener);

  if (eventName === SDK_EVENTS.purchaseIntentReceived) {
    register(eventName, receiveIntent);
    if (heldIntents.length > 0) {
      // Once the caller holds its subscription, as with an intent that arrives live.
      void Promise.resolve().then(releaseHeldIntents);
    }
  } else {
    register(eventName, eventName === SDK_EVENTS.customerInfoUpdated ? receiveCustomerInfo : dispatch);
  }

  return {
    remove: () => {
      listeners.delete(listener);
      if (eventName === SDK_EVENTS.sdkLog && listeners.size === 0) {
        unregister(eventName);
      }
    },
  };
}

function mirrorSdkLog(payload: JsonObject): void {
  const level = (asString(payload.level) ?? 'info').toUpperCase();
  const category = asString(payload.category) ?? '';
  const message = asString(payload.message) ?? '';
  console.debug(`[AppActor/${level}] ${category}: ${message}`);
}

let sdkLogMirror: AppActorEventSubscription | undefined;

/** Called by `configure()`: debug builds print SDK log lines to the WebView console, as the other AppActor SDKs do. */
export function setSdkLogMirroring(enabled: boolean): void {
  if (enabled) {
    sdkLogMirror ??= subscribe(SDK_EVENTS.sdkLog, mirrorSdkLog);
  } else {
    sdkLogMirror?.remove();
    sdkLogMirror = undefined;
  }
}

/** Called when `reset()` starts: stops the log mirroring and drops the previous user's purchase intents. */
export function beginReset(): void {
  resetsInFlight += 1;
  heldIntents = [];
  setSdkLogMirroring(false);
}

/** Called when `reset()` settles; intents from here on belong to the next user. */
export function endReset(): void {
  resetsInFlight -= 1;
}

/** One kind of SDK event, decoded into its model. Subscribe with `listen`, stop with `remove()`. */
export class AppActorEventStream<T> {
  constructor(
    private readonly eventName: string,
    private readonly decoder: (payload: JsonObject) => T,
  ) {}

  addListener(listener: (value: T) => void): AppActorEventSubscription {
    return subscribe(this.eventName, (payload) => {
      let decoded: T;
      try {
        decoded = this.decoder(payload);
      } catch (error) {
        if (isDevelopmentRuntime()) {
          console.debug(
            `[AppActor] Dropped malformed "${this.eventName}" event: ` +
              (error instanceof Error ? error.message : String(error)),
          );
        }
        return;
      }
      listener(decoded);
    });
  }

  listen(listener: (value: T) => void): AppActorEventSubscription {
    return this.addListener(listener);
  }
}
