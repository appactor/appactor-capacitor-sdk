# Changelog

## 0.0.3

- Added `'expired'` status to `AppActorWebPurchaseRedemptionStatus` and `isExpired` getter on `AppActorWebPurchaseRedemptionResult`.
- Updated iOS native layer to `AppActorPlugin` `0.0.3` and Android native layer to `com.appactor.sdk:appactor-plugin:0.0.3`.

## 0.0.2

- Added typed integration APIs (`setIntegrationConsent`, `setIntegrationIdentifier`, `setIntegrationIdentifiers`, `clearIntegrationIdentifier`, `collectDeviceIdentifiers`) and `AppActorOptions.integrationEnvironment`.
- Added `AppActorIntegrationIdentifier`, `AppActorIntegrationConsentPurpose`, `AppActorIntegrationConsentDecision`, and `AppActorIntegrationEnvironment` enums with `WireValue`/`FromString` helpers.
- Updated iOS native layer to `AppActorPlugin` `0.0.2` (RevenueCat-aligned privacy manifest, zero `AdSupport`/`ATT` linkage) and Android native layer to `com.appactor.sdk:appactor-plugin:0.0.2` (zero `AD_ID` permission).

## 0.0.1

Initial release of `@appactor/capacitor`. Capacitor plugin for AppActor in-app purchases and subscriptions on iOS and Android.

Require Swift Package Manager for the iOS plugin.
