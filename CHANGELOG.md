# Changelog

## 0.1.16

- Update appactor-plugin for Android to 0.1.20 to avoid resending an unchanged launch profile when custom attributes are pending. The iOS dependency remains at 0.1.21.

## 0.1.15

- Update AppActorPlugin for iOS to 0.1.21 and appactor-plugin for Android to 0.1.19. New anonymous users can now send their device profile and fetch customer info in one signed request. Includes the iOS fix for a launch acknowledgement arriving during first receipt preparation.

## 0.1.14

- Update AppActorPlugin for iOS to 0.1.19 and appactor-plugin for Android to 0.1.18. Flow screens now cross-fade on replace and reset and slide on push and back. Both platforms respect reduced motion.

## 0.1.13

- Updated the native dependencies to iOS AppActorPlugin 0.1.18 and Android appactor-plugin 0.1.17. The native SDKs prioritize the first two pages, share image downloads across sizes, and prevent stale previews after reset.

## 0.1.12

- Screen presentation, custom action registration, and URL opener registration now throw `AppActorError` if the required native listener cannot register.
- Added `AppActorScreenEventType.AnswersCollected` (`answers_collected`) and exposed `answers` on screen events and custom action contexts.
- Failed automatic dismissals can retry on the next qualifying purchase or restore. After a WebView reload, `dismiss()` can close the active native screen without a tracked presentation ID.
- Updated the native dependencies to iOS `AppActorPlugin` `0.1.17` and Android `com.appactor.sdk:appactor-plugin:0.1.16`.

## 0.1.9

- Updated native pins: iOS `AppActorPlugin` `0.1.14` (GitHub SPM) and Android `com.appactor.sdk:appactor-plugin:0.1.13` (Maven Central), with native SDK stabilization and 2-phase priority-lane media preloading with URL-level image in-flight coalescing.

## 0.1.8

- Updated native pins: iOS `AppActorPlugin` `0.1.13` (GitHub SPM) and Android `com.appactor.sdk:appactor-plugin:0.1.12` (Maven Central), with native checkout integrity, presentation lock, hit-testing, SafeArea/IME, media, and typography parity fixes.

## 0.1.7

- **Breaking:** Aligned `AppActorUI` with iOS `0.1.12` and Android `0.1.11`:
  - `presentPlacement(...)` and `presentPreview(...)` now return `Promise<void>` and support `dismissOnPurchase` (default `true`, owned by the wrapper so events fire before auto-dismiss).
  - Added `AppActorUI.instance.isPresenting`, `AppActorUI.instance.dismiss()`, and global `AppActorUI.instance.onEvent` (`(placementKey, event)` with `null` for previews).
  - Standardized screen event delivery order to local `onEvent` -> global `AppActorUI.onEvent` -> `onScreenEvent` stream, keeping the presentation tracked until native emits `dismissed`.
  - Removed `AppActorScreenHandle`, `dismissScreen(...)`, `AppActorDismissScreenOptions`, `recoverPresentation(...)`, `AppActorPresentationRecoveryState`, `registerPermissionHandler(...)`, and permission handler enums/types/helpers.
- Updated native pins: iOS `AppActorPlugin` `0.1.12` (GitHub SPM) and Android `com.appactor.sdk:appactor-plugin:0.1.11` (Maven Central).

## 0.1.6

- Added direct `AppActorScreenEventType.CustomAction` (`custom_action`) screen event (`name` and optional `payload`) on `onEvent` / `addScreenEventListener` when a screen custom action has no registered `registerScreenAction` handler.
- Updated native pins: iOS `AppActorPlugin` `0.1.9` (GitHub SPM) and Android `com.appactor.sdk:appactor-plugin:0.1.9` (Maven Central).

## 0.1.5

- Updated native pins: iOS `AppActorPlugin` `0.1.8` (GitHub SPM) and Android `com.appactor.sdk:appactor-plugin:0.1.8` (Maven Central), adding native `requestReview`, `<Screen onAppear>`, and optional post-action navigation support.

## 0.1.4

- Updated native pins: iOS `AppActorPlugin` `0.1.7` (GitHub SPM) and Android `com.appactor.sdk:appactor-plugin:0.1.7` (Maven Central).

## 0.1.3

- Updated native pins: iOS `AppActorPlugin` `0.1.6` (GitHub SPM) and Android `com.appactor.sdk:appactor-plugin:0.1.6` (Maven Central), including live iOS intro-offer eligibility updates and Android UI parity fixes.

## 0.1.2

- Added provider JWT authentication support (`AppActorIdentityTokenProvider`, `AppActorOptions.identityTokenProvider`, `AppActor.instance.setIdentityTokenProvider(...)`, and `AppActor.instance.logInWithIdentityToken()`) for Firebase, Supabase, Clerk, and Custom OIDC.
- Updated native pins: iOS `AppActorPlugin` `0.1.5` (GitHub SPM) and Android `com.appactor.sdk:appactor-plugin:0.1.5` (Maven Central).

## 0.1.1

- Updated native pins: iOS `AppActorPlugin` `0.1.3` (GitHub SPM) and Android `com.appactor.sdk:appactor-plugin:0.1.3` (Maven Central), adding media preloading and 75 MiB MP4 disk caching.
- Relaxed placement attribute key validation independently of customer profile attribute rules (non-empty, up to 100 characters).

## 0.1.0

- Added single-package `AppActorUI` screen and placement bridge included in `@appactor/capacitor`.
- **Breaking:** Removed standalone experiment APIs (`getExperiment`, `getExperimentAssignment`, `trackExposure`, `AppActorExperiment`, `AppActorExperimentAssignment`, `AppActorExperimentTarget`).
- **Breaking:** Removed the passive `placement` option from `purchasePackage()`.
- Updated native pins: iOS `AppActorPlugin` `0.1.2` (GitHub SPM) and Android `com.appactor.sdk:appactor-plugin:0.1.2` (Maven Central).

## 0.0.3

- Added `'expired'` status to `AppActorWebPurchaseRedemptionStatus` and `isExpired` getter on `AppActorWebPurchaseRedemptionResult`.
- Updated iOS native layer to `AppActorPlugin` `0.0.3` and Android native layer to `com.appactor.sdk:appactor-plugin:0.0.3`.

## 0.0.2

- Added typed integration APIs (`setIntegrationConsent`, `setIntegrationIdentifier`, `setIntegrationIdentifiers`, `clearIntegrationIdentifier`, `collectDeviceIdentifiers`) and `AppActorOptions.integrationEnvironment`.
- Added `AppActorIntegrationIdentifier`, `AppActorIntegrationConsentPurpose`, `AppActorIntegrationConsentDecision`, and `AppActorIntegrationEnvironment` enums with `WireValue`/`FromString` helpers.
- Updated iOS native layer to `AppActorPlugin` `0.0.2` (updated privacy manifest, zero `AdSupport`/`ATT` linkage) and Android native layer to `com.appactor.sdk:appactor-plugin:0.0.2` (zero `AD_ID` permission).

## 0.0.1

Initial release of `@appactor/capacitor`. Capacitor plugin for AppActor in-app purchases and subscriptions on iOS and Android.

Require Swift Package Manager for the iOS plugin.
