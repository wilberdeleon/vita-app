# Launch Roadmap

The only plan. It replaces the Sprint 0–9 roadmap. Each phase needs its own authorization, and nothing outside a phase is started early.

| Phase | Outcome | Status |
|---|---|---|
| 1. Foundation reset | Records cannot be silently lost; one clean, recoverable baseline | Done. Approved by Codex at `be8756b`, December 2026 |
| 2. Data ownership | People can export, restore and delete everything | 2.1, backup and restore: approved by Codex at `80619a9`, December 2026. 2.2, interrupted changes: approved by Codex at `03d29ae`, December 2026. 2.3, deleting everything: built; Codex approved P1, P3, P4 and P5 at `3129951`; P2-A corrected, awaiting its verification. None checked on an iPhone yet. The rest not authorized |
| 3. Product identity | One clear, finished-looking app | Not authorized |
| 4. Signature experience | Journey delivers its payoff | Not authorized |
| 5. Production hardening | A trustworthy release build | Not authorized |
| 6. Beta | Other people use it without losing anything | Not authorized |
| 7. Release | VITA 1.0 is public | Not authorized |

## 1. Foundation reset

Baseline tag and release branch · storage safety · verified dead code removed · this documentation · corrections from independent review.

## 2. Data ownership and reliability

Comes first because, today, a lost phone is a lost history.

- **2.1 Backup and restore (approved by Codex at `80619a9`; iPhone check outstanding).** Export to one file the person keeps: every collection, photos included, with a format version. Restore from that file: check all of it before writing any of it, never merge, undo on failure.
- **2.2 Interrupted changes (approved by Codex at `03d29ae`; iPhone check outstanding).** A change to two records that the app closes in the middle of is settled at the next launch: a dose without its answer or on two days, a starting weigh-in without its Journey, a photo without its record or its image.
- **2.3 Deleting everything (built; Codex approved P1, P3, P4 and P5 at `3129951`; P2-A corrected, awaiting its verification; iPhone check outstanding).** One confirmed action in Settings deletes every record, photo and setting VITA keeps on the phone, whether or not VITA can read or show it. It finishes even if interrupted, and says it is done only once that is checked. Nothing from before it can delete or bring back anything after it.
- **Way out of a restore that cannot be settled (required before release; not started, needs authorization).** The recovery screen offers only Try Again, so a person whose restore can never be settled is locked out for good. It must also offer to delete everything, separately confirmed. That uses the existing deletion, says plainly that the remaining records and what could still recover them are destroyed, and is verified before VITA opens. It must not bring back "Keep Everything as It Is".
- **Recover unreadable data.** Phase 1 keeps it safe but leaves that collection locked. Offer to export the raw copy and start fresh, with consent. The same for goals, for records that contradict each other, and for a held Journey, which blocks starting a new one.
- **Look at and settle doubtful records.** Show, without changing anything, what 2.2 keeps because it cannot decide: damaged or conflicting notes and what they are about, and images it cannot recognize. Then let the person decide. Until then the only way out of a restore that cannot be settled, or a damaged note, is to keep it or to delete everything, and nobody should have to lose real history for that. It needs: what each one is about and which records it holds back; a copy the person can save first; and settling one without touching the rest. From the restore recovery screen, which offers only Try Again, neither that nor deleting everything can be reached; see the way out above.
- **Delete one thing:** a Journey, or a completed Journey's weigh-ins and photos, without deleting everything. Include records VITA holds but cannot show.
- **Old weigh-ins** from before Journeys exist but appear nowhere. Show them.
- **The storage index and large values (2.4).** The storage library does not report a failure to delete a value over 1,024 characters. It also starts empty if its index is damaged. Keep separate evidence that records existed, so VITA can warn instead of welcoming a new user.
- **Dates:** roll over at midnight while open; decide what travel between time zones means.
- **Device backup:** decide and test. Records are excluded from iOS backup today while photo files are not.

Done when export, wipe and restore returns everything, and the interrupted cases are tested.

## 3. Final product identity

Approve direction on real screens first. Then Today, navigation with a proper home for Peptides, onboarding, the real user's name, simpler Fuel and customization, readable contrast, large text.

Done when someone new understands the app and starts a Journey within a minute, unaided.

## 4. Signature experience

Real weight trend · Then vs Now · the finished-Journey summary · viewing past days of food and water. The trend and comparison exist only as development previews; neither is finished.

Done when a Journey can be started, recorded, compared, finished, revisited and deleted.

## 5. Production hardening

App identity and cloud builds with EAS · permissions · Expo and dependency updates · food provider key, contact and credit · previews out of the release bundle · photo size, food cache, profiling · VoiceOver and small iPhones · privacy policy and support page.

Done when every "before release" item in the [Release Checklist](Release-Checklist.md) is closed.

## 6. Beta

Signed TestFlight builds, 10–20 people, updates over existing data.

Done after two weeks with no lost records and no repeatable crash.

## 7. Release

Store page, review, launch.

## Old plans

| Item | Now |
|---|---|
| 6.7 Timeline | Built. Approved by the founder on a physical iPhone, as stated in the Phase 1 authorization |
| 6.8 Trends and Then vs Now | Phase 4. Never authorized or finished |
| 6.9 Journey audit | Part of phases 5 and 6 |
| Sprint 7 Advanced photos, Sprint 8 Atlas | After launch |
| Sprint 9 Polish and launch | Phases 3 to 7 |
