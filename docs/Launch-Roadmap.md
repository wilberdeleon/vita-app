# Launch Roadmap

The only plan. It replaces the Sprint 0–9 roadmap. Each phase needs its own authorization, and nothing outside a phase is started early.

| Phase | Outcome | Status |
|---|---|---|
| 1. Foundation reset | Records cannot be silently lost; one clean, recoverable baseline | Done. Approved by Codex at `be8756b`, December 2026 |
| 2. Data ownership | People can export, restore and delete everything | 2.1, backup and restore: approved by Codex at `80619a9`, December 2026. 2.2, interrupted changes: approved by Codex at `03d29ae`, December 2026. 2.3, deleting everything: approved by Codex at `ae1ff17`, December 2026. 2.4, storage reliability: Codex has approved everything but two last corrections (H3-B, checking what was kept before a change; H1-B, deleting everything from the damaged-storage screen); made, awaiting its check. None checked on an iPhone yet. The rest not authorized |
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
- **2.3 Deleting everything (approved by Codex at `ae1ff17`; iPhone check outstanding).** One confirmed action in Settings deletes every record, photo and setting VITA keeps on the phone, whether or not VITA can read or show it. It finishes even if interrupted, and says it is done only once that is checked. Nothing from before it can delete or bring back anything after it.
- **2.4 Storage reliability (corrected after Codex's review, awaiting its check; iPhone check outstanding).** VITA no longer opens as new when iOS has lost its records, never treats a list it could not read as empty, and says when it cannot be sure that everything is deleted. Someone stuck in a restore that cannot be settled can delete everything from that screen, separately confirmed. The day changes at midnight and with the time zone, and an old form, a deletion or an Undo cannot undo a newer change. After a save that failed or was cut off, VITA does not trust what iOS answers until iOS has stored it, also after its JavaScript has started again. What cannot be solved from inside the app is under "Known limits" in [Architecture](Architecture.md).
- **Look at and settle doubtful records:** moved to the start of phase 5, with exactly what it needs. Until then such records stay locked and safe.
- **Delete one thing:** a Journey, or a completed Journey's weigh-ins and photos, without deleting everything. Include records VITA holds but cannot show.
- **Old weigh-ins** from before Journeys exist but appear nowhere. Show them.
- **Device backup:** what happens today is known and explained to the person; the decision needs a production build, so it is in phase 5.

Done when export, wipe and restore returns everything, and the interrupted cases are tested.

## 3. Final product identity

Approve direction on real screens first. Then Today, navigation with a proper home for Peptides, onboarding, the real user's name, simpler Fuel and customization, readable contrast, large text.

Done when someone new understands the app and starts a Journey within a minute, unaided.

## 4. Signature experience

Real weight trend · Then vs Now · the finished-Journey summary · viewing past days of food and water. The trend and comparison exist only as development previews; neither is finished.

Done when a Journey can be started, recorded, compared, finished, revisited and deleted.

## 5. Production hardening

**First: look at and settle records VITA is keeping.** Required before the beta. It is placed here so that it uses the approved design and lands before anyone else's records are at stake. One plain list, reached from Backup & Restore, and no more than this:

1. **What is held:** unreadable lists and goals, records that contradict each other, a held Journey, damaged or conflicting notes, and images VITA cannot recognize. For each: what kind, which day or name if known, and what it stops the person doing. Opening it changes nothing.
2. **A backup that says what it leaves out.** Today one unreadable list stops every backup, and the only way out is to delete everything and restore an older one. It must save everything readable, and the raw text of the rest where there is any, and say plainly that it is not complete. It must never pass for a complete backup.
3. **Settle one at a time,** separately confirmed and only after such a copy is offered: remove a damaged item, or choose which of two versions to keep. Nothing else changes.

Not included: editing raw data, merging, guessing which version is right, or repairing iOS's storage.

**Device backup: decide, then build and test.** Records are left out of iPhone backups and photo files are in them. The setting (`RCTAsyncStorageExcludeFromBackup`) exists only in a production build. Either include the records or leave the photos out, so that the two always travel together. Including them puts health records in iCloud backups, which Apple's rules may not allow: see the [checklist](Release-Checklist.md).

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
