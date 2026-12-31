import type { JsonObject } from './internal/json';
import {
  asBoolean,
  asStringArray,
  isRecord,
  optionalInteger,
  optionalString,
  optionalStringArray,
  ownValue,
  requireString,
} from './internal/json';

/** Target environment for live screen placements. */
export enum AppActorScreenEnvironment {
  Production = 'production',
  Sandbox = 'sandbox',
}

/** Status returned by a registered screen custom action handler. */
export enum AppActorScreenActionStatus {
  Completed = 'completed',
  Cancelled = 'cancelled',
  Failed = 'failed',
  Ignored = 'ignored',
  Denied = 'denied',
  Restricted = 'restricted',
  Unavailable = 'unavailable',
}

/** Terminal outcome kind for a purchase started inside a presented screen. */
export enum AppActorScreenPurchaseOutcomeType {
  Success = 'success',
  Queued = 'queued',
  Pending = 'pending',
  Cancelled = 'cancelled',
  Failed = 'failed',
  Unknown = 'unknown',
}

/** Terminal outcome kind for a restore started inside a presented screen. */
export enum AppActorScreenRestoreOutcomeType {
  Success = 'success',
  Cancelled = 'cancelled',
  Failed = 'failed',
  Unknown = 'unknown',
}

/** Event type emitted by a presented screen. */
export enum AppActorScreenEventType {
  Presented = 'presented',
  Dismissed = 'dismissed',
  Purchase = 'purchase',
  Restore = 'restore',
  AnswersCollected = 'answers_collected',
  CustomAction = 'custom_action',
  CustomActionCompleted = 'custom_action_completed',
  CustomActionFailed = 'custom_action_failed',
  FlowRequested = 'flow_requested',
  OfferCodeRedemptionRequested = 'offer_code_redemption_requested',
  ManageSubscriptionsRequested = 'manage_subscriptions_requested',
  Unknown = 'unknown',
}

const SCREEN_ENVIRONMENTS: ReadonlySet<string> = new Set(Object.values(AppActorScreenEnvironment));
const ACTION_STATUSES: ReadonlySet<string> = new Set(Object.values(AppActorScreenActionStatus));

const EVENT_TYPE_MAP: Record<string, AppActorScreenEventType> = {
  presented: AppActorScreenEventType.Presented,
  dismissed: AppActorScreenEventType.Dismissed,
  purchase: AppActorScreenEventType.Purchase,
  restore: AppActorScreenEventType.Restore,
  answers_collected: AppActorScreenEventType.AnswersCollected,
  custom_action: AppActorScreenEventType.CustomAction,
  custom_action_completed: AppActorScreenEventType.CustomActionCompleted,
  custom_action_failed: AppActorScreenEventType.CustomActionFailed,
  flow_requested: AppActorScreenEventType.FlowRequested,
  offer_code_redemption_requested: AppActorScreenEventType.OfferCodeRedemptionRequested,
  manage_subscriptions_requested: AppActorScreenEventType.ManageSubscriptionsRequested,
};

const PURCHASE_OUTCOME_MAP: Record<string, AppActorScreenPurchaseOutcomeType> = {
  success: AppActorScreenPurchaseOutcomeType.Success,
  queued: AppActorScreenPurchaseOutcomeType.Queued,
  pending: AppActorScreenPurchaseOutcomeType.Pending,
  cancelled: AppActorScreenPurchaseOutcomeType.Cancelled,
  failed: AppActorScreenPurchaseOutcomeType.Failed,
};

const RESTORE_OUTCOME_MAP: Record<string, AppActorScreenRestoreOutcomeType> = {
  success: AppActorScreenRestoreOutcomeType.Success,
  cancelled: AppActorScreenRestoreOutcomeType.Cancelled,
  failed: AppActorScreenRestoreOutcomeType.Failed,
};

export function isValidScreenEnvironment(value: string): value is AppActorScreenEnvironment {
  return SCREEN_ENVIRONMENTS.has(value);
}

export function isValidScreenActionStatus(value: string): value is AppActorScreenActionStatus {
  return ACTION_STATUSES.has(value);
}

/** Metadata reported by the native screen bridge. */
export class AppActorUIBridgeInfo {
  constructor(
    readonly contractVersion: number,
    readonly sdkVersion: string,
    readonly platform: string,
    readonly capabilities: readonly string[],
  ) {}

  static fromJson(json: JsonObject): AppActorUIBridgeInfo {
    return new AppActorUIBridgeInfo(
      optionalInteger(json.contract_version, 'contract_version') ?? 0,
      optionalString(json.sdk_version, 'sdk_version') ?? '',
      optionalString(json.platform, 'platform') ?? '',
      asStringArray(json.capabilities, 'capabilities'),
    );
  }
}

/** Result of checking whether required screen capabilities are supported natively. */
export class AppActorUICapabilityCheck {
  constructor(
    readonly supported: boolean,
    readonly missing: readonly string[],
  ) {}

  static fromJson(json: JsonObject): AppActorUICapabilityCheck {
    return new AppActorUICapabilityCheck(asBoolean(json.supported) === true, asStringArray(json.missing, 'missing'));
  }
}

function nullableStringArray(value: unknown, fieldName: string): string[] | null {
  return value == null ? null : optionalStringArray(value, fieldName);
}

/** Outcome payload for a purchase event emitted by a screen. */
export interface AppActorScreenPurchaseOutcome {
  readonly outcome: AppActorScreenPurchaseOutcomeType;
  readonly packageKey: string | null;
  readonly productId: string | null;
  readonly transactionId: string | null;
  readonly activeEntitlementKeys: readonly string[] | null;
  readonly code: string | null;
  readonly message: string | null;
}

/** Outcome payload for a restore event emitted by a screen. */
export interface AppActorScreenRestoreOutcome {
  readonly outcome: AppActorScreenRestoreOutcomeType;
  readonly activeEntitlementCount: number | null;
  readonly activeEntitlementKeys: readonly string[] | null;
  readonly code: string | null;
  readonly message: string | null;
}

/** Lifecycle, commerce, or action event emitted by a presented native screen. */
export class AppActorScreenEvent {
  constructor(
    readonly presentationId: string,
    readonly type: AppActorScreenEventType,
    readonly purchase?: AppActorScreenPurchaseOutcome,
    readonly restore?: AppActorScreenRestoreOutcome,
    readonly name?: string,
    readonly value?: string,
    readonly message?: string,
    readonly flowId?: string,
    readonly payload?: string,
    readonly answers?: Record<string, unknown>,
  ) {}

  static fromJson(json: JsonObject): AppActorScreenEvent {
    const presentationId = requireString(json.presentation_id, 'presentation_id');
    const rawType = requireString(json.type, 'type');
    const type = ownValue(EVENT_TYPE_MAP, rawType) ?? AppActorScreenEventType.Unknown;

    switch (type) {
      case AppActorScreenEventType.Purchase: {
        const rawOutcome = optionalString(json.outcome, 'outcome');
        const outcome = rawOutcome
          ? (ownValue(PURCHASE_OUTCOME_MAP, rawOutcome) ?? AppActorScreenPurchaseOutcomeType.Unknown)
          : AppActorScreenPurchaseOutcomeType.Unknown;
        return new AppActorScreenEvent(presentationId, type, {
          outcome,
          packageKey: optionalString(json.package_key, 'package_key') ?? null,
          productId: optionalString(json.product_id, 'product_id') ?? null,
          transactionId: optionalString(json.transaction_id, 'transaction_id') ?? null,
          activeEntitlementKeys: nullableStringArray(json.active_entitlement_keys, 'active_entitlement_keys'),
          code: optionalString(json.code, 'code') ?? null,
          message: optionalString(json.message, 'message') ?? null,
        });
      }
      case AppActorScreenEventType.Restore: {
        const rawOutcome = optionalString(json.outcome, 'outcome');
        const outcome = rawOutcome
          ? (ownValue(RESTORE_OUTCOME_MAP, rawOutcome) ?? AppActorScreenRestoreOutcomeType.Unknown)
          : AppActorScreenRestoreOutcomeType.Unknown;
        return new AppActorScreenEvent(presentationId, type, undefined, {
          outcome,
          activeEntitlementCount: optionalInteger(json.active_entitlement_count, 'active_entitlement_count') ?? null,
          activeEntitlementKeys: nullableStringArray(json.active_entitlement_keys, 'active_entitlement_keys'),
          code: optionalString(json.code, 'code') ?? null,
          message: optionalString(json.message, 'message') ?? null,
        });
      }
      case AppActorScreenEventType.AnswersCollected:
        return new AppActorScreenEvent(
          presentationId,
          type,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          isRecord(json.answers) ? json.answers : undefined,
        );
      case AppActorScreenEventType.CustomAction:
        return new AppActorScreenEvent(
          presentationId,
          type,
          undefined,
          undefined,
          optionalString(json.name, 'name'),
          undefined,
          undefined,
          undefined,
          optionalString(json.payload, 'payload'),
        );
      case AppActorScreenEventType.CustomActionCompleted:
        return new AppActorScreenEvent(
          presentationId,
          type,
          undefined,
          undefined,
          optionalString(json.name, 'name'),
          optionalString(json.value, 'value'),
        );
      case AppActorScreenEventType.CustomActionFailed:
        return new AppActorScreenEvent(
          presentationId,
          type,
          undefined,
          undefined,
          optionalString(json.name, 'name'),
          undefined,
          optionalString(json.message, 'message'),
        );
      case AppActorScreenEventType.FlowRequested:
        return new AppActorScreenEvent(
          presentationId,
          type,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          optionalString(json.flow_id, 'flow_id'),
        );
      default:
        return new AppActorScreenEvent(presentationId, type);
    }
  }
}

/** Context passed to a registered screen custom action handler. */
export interface AppActorScreenActionContext {
  readonly callId: string;
  readonly actionId: string;
  readonly name: string;
  readonly screenId: string | null;
  readonly params: JsonObject;
  readonly answers: Record<string, unknown>;
  readonly payload: string | null;
}

/** Outcome returned by a screen custom action handler. */
export interface AppActorScreenActionResult {
  readonly status: AppActorScreenActionStatus | `${AppActorScreenActionStatus}`;
  readonly value?: string | null;
  readonly message?: string | null;
}

/** Callback invoked when a presented screen triggers a named custom action. */
export type AppActorScreenActionHandler = (
  context: AppActorScreenActionContext,
) => AppActorScreenActionResult | Promise<AppActorScreenActionResult>;

/** Request payload passed to the host URL opener when a screen opens an external link. */
export interface AppActorScreenUrlOpenRequest {
  readonly url: string;
  readonly isDeepLink: boolean;
  readonly screenId: string | null;
}

/** Callback invoked when a presented screen requests opening an external URL or deep link. */
export type AppActorScreenUrlOpener = (request: AppActorScreenUrlOpenRequest) => boolean | Promise<boolean>;
