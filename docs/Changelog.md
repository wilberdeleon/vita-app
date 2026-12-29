# Changelog

What changed for the people using VITA, and what developers must know. Newest first. Full history before December 2026: `git show vita-pre-v1-reset:docs/08-Changelog.md`.

## Unreleased: version 1.0 (December 2026)

**Added**

- **Backup & Restore** in Settings. One file with everything you have recorded, photos included, that you can keep anywhere and restore on any iPhone. Restoring checks the whole file first, shows what it holds, asks, and puts everything back if anything goes wrong.
- If a restore can be neither completely finished nor undone, VITA keeps everything, shows a recovery screen and records nothing until it is settled, so nothing you add can be lost. Backups now also check every key and photo name (format version 2; version 1 test backups are refused, so make a new one).

- **Delete Everything** in Settings: every record, photo and setting VITA keeps on your iPhone, including anything it can't read or show. It offers a backup first, asks, finishes even if VITA closes in the middle, and says it is done only once it has checked. If iOS may still hold a temporary copy of a backup you chose, it says that instead of "Everything was deleted". Backups you saved elsewhere are not touched.
- **VITA puts right a change the app closed in the middle of**, and says so the next time it opens: a dose marked as taken, a day cleared or put back, a dose moved to another date, a Journey being started, a photo being added or deleted. It never deletes a dose to do it.
- **VITA can't find your records:** if iOS loses VITA's records, or your phone was set up from an iPhone backup, VITA says so and changes nothing until you decide. It used to open as if it were new.
- **Delete Everything** is also on the screen shown when a restore can be neither finished nor undone. It explains what is lost and asks separately. It is also on the screen shown when VITA can't find or open your records.

**Fixed**

- A list that iOS failed to read once could look empty the next time, and the next save could then erase it. It stays marked as unreadable, and VITA saves nothing until it has been opened again.
- A save tried again after a failure could be reported as saved without being stored.
- After a save or deletion that failed, VITA could show the wrong version of a long list, and the next change then stored it. A failed deletion could become real, a retried entry could appear twice, and a backup could miss a record. VITA now puts the old version back first, and if it can't, changes nothing in that list and makes no backup until it can.
- The same could happen if VITA's code started again in the middle of such a save. What the list held is now kept in a file until the save is confirmed, and put back when VITA opens if it never was. That file is checked first: a damaged one is never used, and VITA then changes nothing.
- If the file that says records were kept here could not be read, or was damaged, VITA opened as usual. It now asks to try again, and leaves the file as it is.
- A phone set up only by restoring a backup had nothing to show that records were kept there, so losing them again looked like a new phone.
- Delete Everything could miss a long list that iOS failed to delete. It now blanks every list first, and says when it can't confirm that everything is gone, also if iOS loses track of the records in the middle. It also reaches what an earlier restore replaced, and long notes about unfinished changes.
- VITA stayed on yesterday when left open past midnight or taken to another time zone. A *Taken* sheet opened before midnight could record on the next day.
- After travel, correcting a dose's amount could move it to another day, and a Journey's first weigh-in could not be corrected or deleted, nor a new one added, if the local date was before the Journey began.
- An edit screen left open could put back an older amount, serving, weight or schedule. It is now refused, and says the record has changed. Deleting from such a screen is refused too, for weight, water and food.
- Undo after deleting puts back exactly what was deleted. It used the screen's copy, which could be older and miss details.
- Temporary copies of progress photos, made by iOS when one is taken or chosen, stayed in VITA's cache. They are now deleted when VITA opens.
- If the app closed while *Taken* was being saved, the day looked unanswered, and marking it again recorded a second dose. A dose could also be left on two days, a starting weight without its Journey, or a photo without its image.
- If VITA's note about an unfinished change is damaged or does not match your records, nothing is removed or replaced because of it, and a dose it may be about cannot be recorded a second time.
- When adding a photo fails, VITA deletes an image only if it is recognizably the copy it was making and no photo uses it. Cleaning up after a failed photo could delete one added later. If VITA can't tell whether an image was deleted, it says so and checks again.
- Adding a custom peptide again after it failed halfway and the app closed made a second one.
- Undoing or moving a record dropped details saved by a newer version of VITA.
- **Records could be silently erased.** If saved data failed to load or was damaged, the next entry replaced all of it and VITA said it had saved. Fixed for weight, Journeys, photos, food, saved foods, favorites, water and peptides.
- Food added while its day was still loading replaced that day's earlier food.
- Food and water logged around midnight could land on the wrong day.
- VITA said "Logged" or "Updated" for food, water and peptides even when the save failed.
- Saving twice at once could lose a record: a dose moved between days could vanish from both, and confirming Taken twice recorded two doses.
- Clearing a routine's day could delete a dose belonging to another routine or another date.
- **Opening a goals screen and saving before it loaded erased the goals.** Saving Fuel setup also turned an 82 fl oz water goal into 82 mL.
- Deleting one of two records with the same id could delete both, or bring the other back later. An old unfinished Journey could become active again after finishing a newer one.
- A photo could be reported deleted while its image stayed on the phone.
- Doses or answers that could not be read looked deleted or unanswered.
- When a change failed halfway and could not be undone, VITA said nothing had changed. It now says what it knows.
- A failed Undo said nothing.
- After a routine's day failed to clear, recording Taken could change the dose that was still saved. Undo could replace a different dose that had the same id.
- A day whose saved answers could not be read could still be answered.
- A screen left open on older information could clear, edit or delete a dose recorded or corrected since. It is now refused, and says the record has changed.
- If saving a Journey reported a failure but had worked, starting the next one deleted the first one's starting weigh-in.

**Changed**

- A failed load now says so and offers Try again, instead of looking empty.
- A change appears on screen once it is stored, not before.
- A dose that answers a planned day can no longer be moved to another date; clear the day and log it on the right one.
- A finished Journey's weigh-ins cannot be changed, and no new Journey can start while a saved one can't be read.

**Removed**

- Code nothing used: the Supabase client and package, the original Journey stages, an old timeline and two components.
- About 247,000 words of documents, replaced by the short set listed in the README. The originals are at `vita-pre-v1-reset`.

Stored data keeps the same names and shapes. No migration is needed. New: the value `vita:installed`, the file `vita-installed.json`, and `vita-writes/`, empty except during a save.

## Sprint 6: Journey (October 2026)

Journeys with a name, start and end; weight logging; progress photos; a timeline with factual milestones; extending and finishing; past Journeys. Expo SDK 58. The invented example data that Journey once showed every user was removed.

## Sprint 5: Identity (September to October 2026)

A shared visual language, the water bottle, a customizable Home and Fuel, calmer Peptides, the BMI tool, haptics and Reduced Motion. Expo SDK 57.

## Sprint 4: Settings and tools (September 2026)

Appearance, units, nutrition goals, and a home for the tools.

## Sprint 3: Water and Peptides (August to September 2026)

Water goals and history. Peptide catalogue, routines, taken and skipped, injection sites and the calculator.

## Sprint 2: Fuel (August 2026)

Food logging with search, barcode scanning, manual entry, saved foods, recents and favorites.

## Sprints 0 and 1: Foundation (July to August 2026)

The app shell, navigation, Home, and light and dark themes.
