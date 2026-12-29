# Release Checklist

VITA is an **advanced prototype**. It is not ready for TestFlight or the App Store.

"Confirmed" means found in this repository or in Apple's published rules. "To verify" means it needs a device, an account or advice.

## Before anyone else uses it

**Confirmed**

- [x] Phase 1 storage safety approved by Codex (`be8756b`)
- [x] Export and restore approved by Codex (`80619a9`), tested with invented data
- [ ] Export and restore checked on a real iPhone
- [x] Interrupted changes settled at launch approved by Codex (`03d29ae`), tested with invented data
- [ ] Interrupted changes checked on a real iPhone
- [x] Delete everything approved by Codex (`ae1ff17`), tested with invented data
- [ ] Storage reliability, and deleting everything from a restore that cannot be settled: built, corrected after Codex's reviews (last: H3-B, H1-B) and tested with invented data; needs Codex's check
- [ ] Storage reliability checked on a real iPhone: the day changing at midnight and with the time zone; an update over existing records opens as usual
- [ ] **Required:** people can see and settle the records VITA is keeping, and make a backup when one list cannot be read (roadmap, start of phase 5)
- [ ] Delete everything checked on a real iPhone **that holds no real records**
- [ ] Delete a Journey, and a finished one's photos and weigh-ins, on their own
- [ ] The placeholder name in `src/features/auth/AuthProvider.tsx`. Everyone is greeted as the founder
- [ ] `ios.bundleIdentifier`, an EAS project and an owner. None is set
- [ ] A signed production build from EAS Build, checked on a real iPhone. None has been made
- [ ] Camera text that covers progress photos; microphone permission off
- [ ] The founder's email out of the app; a support address instead
- [ ] The USDA key behind a proxy, or USDA removed

**To verify**

- [ ] Tests only: one Jest worker crashed once (SIGSEGV, in `deviceFiles`) and never again. Note any repeat, with the Node version. Nothing points to the app
- [ ] Upgrading over existing data keeps it
- [ ] What survives an iOS backup and restore, with a production build. VITA should say it can't find the records, not open as new
- [ ] On a production build and a phone without real records: a damaged or missing storage index shows "VITA can't find your records". Expo Go gives no way to do this

## Before release

**Confirmed**

- [ ] Atlas tab, "Coming soon" text and the reminder that is never sent: finish or remove ([2.1](https://developer.apple.com/app-store/review/guidelines/#2.1))
- [ ] Privacy policy, in the store and in the app ([5.1.1](https://developer.apple.com/app-store/review/guidelines/#5.1.1))
- [ ] Support address ([1.5](https://developer.apple.com/app-store/review/guidelines/#1.5))
- [ ] **Dose calculator.** Apple accepts these only from manufacturers, hospitals, universities, insurers, pharmacies and other approved bodies, or with regulator approval ([1.4.2](https://developer.apple.com/app-store/review/guidelines/#1.4.2))
- [ ] **Research catalogue.** 96 entries with no medical or legal review, some already out of date on FDA status ([1.4.1](https://developer.apple.com/app-store/review/guidelines/#1.4.1))
- [ ] Unit labels on dose screens: "MG" and "ML" are shown in capitals
- [ ] Readable contrast. Tertiary text is 2.4:1 on light backgrounds; 4.5:1 is the usual minimum
- [ ] Large text: titles cut off and "Journey" breaks in two in the dock
- [ ] Open Food Facts credit wherever its data appears, not only after a scan
- [ ] Preview screens and their made-up data out of the release bundle
- [ ] Food cache limited; it grows with every search
- [ ] App icon without transparency
- [ ] `supportsTablet` off, unless iPad is designed and tested
- [ ] Copyright and licence. `LICENSE` is Expo's MIT template, and the repository is public

**To verify**

- [ ] Whether Peptides is acceptable to App Review in its final form. Describe it openly in the review notes; never hide it
- [ ] [Medical device declaration](https://developer.apple.com/help/app-store-connect/manage-app-information/declare-regulated-medical-device-status)
- [ ] Whether health records may be in an iCloud device backup ([5.1.3](https://developer.apple.com/app-store/review/guidelines/#5.1.3)). Then either include the records or exclude the photos: today only photos are included
- [ ] The name "VITA" is available
- [ ] Encryption declaration, age rating, App Privacy answers
- [ ] VoiceOver, Reduced Motion, smallest and largest iPhone, offline
- [ ] Startup time, memory with many photos, download size

## Accounts and tools

An Apple Developer membership, an Expo account, and a decision on who owns both. EAS profiles exist in `eas.json`; signing and store credentials do not. Builds and submission use EAS Build and EAS Submit, so a local Xcode is not assumed.

## Dependencies

Last checked 19 December 2026.

- **Expo Doctor: 19 of 20.** 15 packages are behind what Expo now recommends for SDK 58 (`expo` 58.0.20 → 58.1.3). Update them together.
- **`npm audit`: 36 advisories** (2 critical, 7 high, 27 moderate). The critical and high ones are in build and test tools (Expo CLI, Metro, Jest), not code that runs in the app; the moderate ones were not reviewed one by one. Never run `npm audit fix --force`.
- `@react-native/jest-preset` is 0.86.3; jest-expo asks for 0.88. Tests only. Update it with Expo, then see whether the workarounds in `jest/` can go.

## Every beta and release

On a signed build, with test data. **Never on a phone that holds real records** until those have been exported and the export checked.

- [ ] Tests and types
- [ ] Update over the previous build, with data
- [ ] Export, delete the app, reinstall, restore
- [ ] Airplane mode
- [ ] Log food, water, weight, a photo and an administration; restart; all there
- [ ] Start, extend and finish a Journey
- [ ] Largest text, VoiceOver, light and dark
