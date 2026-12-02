# TaroBird Cloud accounts and mobile purchases

This source preview adds **Cloud account & membership** to native setup and settings when the build includes the Cloud service origin. Sign in with Apple or Google in the system browser, enter the code displayed by TaroBird, and approve the device. Sign in to the same account on each device to see the same membership. To alternate between Apple and Google sign-in, link the second identity while signed in to the current TaroBird account. This also works when Apple uses a private relay email.

| Build | Account and membership | Purchase, restore and store management |
|---|---|---|
| macOS and Windows | Sign in and view membership | Use the mobile app |
| iOS | Sign in and view membership | App Store |
| Google Play Android | Sign in and view membership | Google Play |
| GitHub Android APK | Sign in and view membership | Use a supported store build |

```mermaid
sequenceDiagram
    participant App as Desktop or mobile App
    participant Browser as System browser
    participant Cloud as Cloud account service
    participant Store as iOS App Store or Google Play
    participant RC as RevenueCat
    App->>Cloud: Start device sign-in
    App->>Browser: Open account page
    Browser->>Browser: Apple or Google OAuth with PKCE
    Browser->>Cloud: Approve the entered device code
    App->>Cloud: Redeem with a separate device secret
    Cloud-->>App: Revocable device credential
    App->>Cloud: Read membership
    opt Supported mobile store build
        App->>Cloud: Bind the store SDK to the signed-in account
        opt Purchase
            App->>Cloud: Reserve checkout for this account and store
            App->>Cloud: Native bridge claims the reservation and starts the protection window
            Cloud-->>App: Single-use purchase permission
            App->>Store: Purchase
        end
        opt Restore
            App->>Store: Restore purchases
        end
        Store-->>RC: Store subscription status
        RC-->>Cloud: Notification and verified subscription data
        App->>Cloud: Refresh membership
    end
    App->>Cloud: Read membership on any signed-in device
```

The installed App accepts a fixed HTTPS account-service origin at build time. Sign-in uses the system browser and a short-lived code. Browsers retain their own provider session. The native App saves the Cloud device credential in OS-protected storage and uses a fixed set of Cloud operations. Desktop packages contain no purchase SDK or purchase operations. Only the Google Play Android build packages the Play billing bridge. Store transactions use the Cloud account's immutable ID. The control plane verifies paid access before applying it. Manage or cancel an existing subscription through the store that billed it.

The Cloud membership and a Host's paired-device authorization are independent. The existing LAN, Tailscale and self-hosted relay routes work without a Cloud account. CLI users use the existing managed Host and relay commands. Consumer Cloud sign-in and store UI are native App features.

For builds that need the preview, set `TAROBIRD_CLOUD_ORIGIN` to the configured HTTPS origin. Electron packaging, Android Gradle and the iOS build script read that variable. For a direct Xcode build, pass the same value as a build setting. Leave it unset for ordinary builds. Use isolated accounts and both store sandboxes to verify purchase, restore, renewal, cancellation, expiry, refund and cross-device entitlement before release. Real store availability requires approval in each store.

[App Store review guidelines](https://developer.apple.com/app-store/review/guidelines/) · [Google Play billing policy](https://support.google.com/googleplay/android-developer/answer/9858738) · [RevenueCat customer identity](https://www.revenuecat.com/docs/customers/identifying-customers)


### Moving between iPhone and Android

Sign in using the Apple or Google identity used for the original purchase. To add a different sign-in method, open **Manage sign-in methods** while signed in to that same account. An Apple private relay address can differ from a Google address. Each device should show the same cloud account ID suffix and store source.

A store build checks the current offer, binds the authenticated cloud UUID and reserves checkout for up to 15 minutes. Immediately before opening the payment sheet, the native bridge claims that reservation for the current store. Cloud records a 72-hour protection window first, so closing the app or losing the store callback will not reopen checkout after 15 minutes. An existing active or grace-period subscription, a competing checkout, or a failed server check stops a new purchase. An explicit cancellation or verified payment releases the hold early. A confirmed pending payment can extend the hold once. The original store handles payment and approval, including transactions that complete after the protection window. Restore remains available on the purchasing platform. If both stores already have an active subscription, review auto-renewal in each store.

Deploy the Cloud checkout confirmation endpoint before enabling purchases in these app builds.
