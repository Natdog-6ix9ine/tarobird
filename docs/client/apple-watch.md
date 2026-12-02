# Apple Watch companion

The production iPhone target embeds the native Watch app and WidgetKit extension.
The Watch inherits the iPhone's Apple pairing; TaroBird's existing phone identity,
TLS pinning and Host permissions remain authoritative. The owner enables sync in
My → profile → Settings → Apple Watch and selects up to twelve ordinary direct
conversations. The Watch never stores Host credentials or opens its own socket.

`AppleWatchBinding` mounts once in the active phone shell. `AppleWatchSession`
owns the selected Host, explicit opt-in and an opaque scope epoch. Adding a
conversation preserves the epoch; removing access, disabling, changing identity,
Host registration or network authority rotates it. View reloads suspend native
delivery without revoking saved authorization. Incomplete same-identity startup
state preserves preferences; read-only/revoked authority disables the companion.

The real phone outbox and Watch delivery journal are written in one IndexedDB
transaction. Native receipt recovery verifies the immutable command and exact
scope; only authoritative message/interaction acknowledgements mean delivered.
Late native callbacks carry an invocation token. A stopped WebView cannot claim
phone acceptance: the Watch retains its command. Handoff validates the selected
conversation, opens it in the foreground or retains a bounded pending request.
Explicit read marking sends the displayed snapshot watermark, leaving later
messages unread; control requests never enter the message outbox.

The Watch provides conversation search, unread filtering, pinning, duplicate-name
short identifiers, system input, editable drafts, recipient/text review, message
receipts, three-question single/multiple/free-text forms, rich-text reading,
table rows, supplementary notes, code and phone continuation. Only selected
recent content is projected; tool traces and hidden card metadata are excluded.
The cache and retry lifetime is 24 hours. Phone acceptance is distinct from Host
receipt, and neither implies AI completion.

## Source ownership and builds

The private `cloveric/tarobird-watch` repository owns Swift and the portable JS
bridge. `client/scripts/watch-vendor.mjs --source /path/to/clean/watch-checkout`
copies committed bytes only, with source revision and 39 file hashes in
`client/src/apple-watch-vendor/source.json`. The default `--check` rejects drift
and unexpected vendored files. Three local declaration files connect the JS
modules to the main client's types. Never hand-edit vendored runtime files.

The App project embeds `com.tarobot.client.watchkitapp` and its widgets, uses the
existing App Group, and registers the Capacitor plugin in the real bridge
controller. App/share/Watch/widget versions use the release manifest. iOS release
validation checks companion IDs, platforms, embedding, privacy manifests and
distribution entitlements. A simulator build is not a signed device installer.

Useful checks:

```sh
node client/scripts/watch-vendor.mjs --check
npx vitest run client/tests/apple-watch-contract.test.ts client/tests/apple-watch-session.test.ts client/tests/apple-watch-storage.test.ts client/tests/connection-revision-scope.test.ts client/tests/connection-independent-sync.test.ts client/tests/storage-incremental-cache.test.ts client/tests/connection-foreground-recovery.test.ts
npm run build --prefix client
npm run test:ios-release --prefix client
npm run version:check
```

## Observed acceptance — 2026-12-03

On Xcode 27.2, isolated iOS/watchOS 27.2 simulators ran the production App, native
WatchConnectivity and an independent real TLS Host. Native UI operations covered
selecting four conversations, persistent drafts, system keyboard input, sending,
actual Codex AI reply, three-question Gateway interaction and acknowledgement,
table/note/code projection, explicit read marking, pinning and phone handoff.
An offline send survived both processes restarting and executed once when the
Host returned. Corrupted phone/Watch caches were preserved instead of overwritten;
restoring exact bytes recovered their scope and delivery journal.

Regression evidence: 63 phone tests in seven files; 30 Swift XCTest, 23 standalone
core checks, 33 JS contracts; 11 packaging/version checks. Production iPhone,
Watch and widget Debug/Release simulator builds passed. Neon directly refined the
Watch UI and reviewed 65 native synthetic screenshots across small/regular/Ultra,
large text and edge cases. Native operational recordings use actual transport;
the deterministic question/table Bot is distinguished from the actual AI Bot.

The final UI vendor pin is `8f8eeaca71876328d4ff93ab44e25ac450e438a4`.
Neon replaced the root vertical page container with hierarchical navigation after
native fast scrolling exposed blank-page/page-stealing behavior. A focused native
XCUITest covered a twelve-conversation list, repeated fast scrolls, Settings and
first/repeated inbox/home routing. Twelve additional size/large-text screenshots
were reviewed. The production companion was then exercised against the real Host
for duplicate-name selection, unread filters, system search and conversation
navigation. Its settings version now reads the installed bundle; `1.7.0` was
observed in the final simulator App. Final embedded Debug/Release builds and
eight iOS release-plan checks passed. Core and phone protocol files were unchanged.
Generic watchOS `simctl openurl` returned error 115; the focused routing test is
not evidence that physical widgets or notification taps have been accepted.

Per the owner's explicit visibility decision, the independent Watch repository
remains private and this main repository remains public. Reviewed vendored source
is intentionally present here. CLI behavior is unaffected by these UI-only edits.

No physical devices were available. Real speech recognition, wrist behavior,
VoiceOver, haptics, mirrored notifications, long-running background scheduling,
power use, device switching/reinstall and production signing remain unverified.
No Release/TestFlight was published and no installed production App was replaced.
GitHub Actions blocked by account billing/allowance are not counted as passed.

The Watch requires its iPhone companion. Independent cellular Host connectivity,
Siri/Shortcuts, arbitrary tool approvals, group sending and attachment playback
are outside this companion's implemented scope. The shared Host protocol and
headless CLI are unchanged; the same message, interaction and read APIs are used.

## Dependency advisory check — 2026-12-03

No production dependency version was changed. `npm audit --omit=dev` on the
client reported cross-spawn 7.0.6, reached through build tooling and Excalidraw's
cross-env dependency. [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)
concerns batch-file command execution on Windows; it is not an iOS/watchOS
execution path. The main Host also pins 7.0.6, so Windows runtime applicability
is separately reported for the owner's decision, without an unrelated upgrade.
Capacitor iOS/SPM 8.6.0 is outside the affected ranges of
[GHSA-rvm3-566m-v7fv](https://github.com/ionic-team/capacitor/security/advisories/GHSA-rvm3-566m-v7fv).
The published security pages for
[RevenueCat purchases-ios](https://github.com/RevenueCat/purchases-ios/security)
(resolved 5.102.3) and
[ion-ios-filesystem](https://github.com/ionic-team/ion-ios-filesystem/security)
(2.0.1) were checked; no applicable published advisory was found there. This is a
dated check of published notices, not a claim of exhaustive vulnerability absence.
