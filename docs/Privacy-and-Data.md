# Privacy and Data

How VITA really behaves today. This is an internal record, **not the public privacy policy**, which does not exist yet and is a release blocker.

## What is stored

Weight, progress photos, food, water, peptide routines and administrations with injection sites, Journey names and dates, goals and display choices. Photos of a person's body are the most sensitive.

It all stays in the app's own storage on the phone. There is no account, server, sync, analytics or crash reporting. VITA does not encrypt records itself or lock with Face ID; they have whatever protection iOS gives an app's files.

## What leaves the phone

| To | What | When |
|---|---|---|
| USDA FoodData Central | Search words or barcode, and VITA's key | Searching or scanning food |
| Open Food Facts | Search words or barcode, and a contact email in the request header | Searching or scanning food |
| The image's own server | A request for the picture | Showing a product image |

As with any request, these services see the phone's network address. Nothing else is sent: no weight, photo, peptide, water or food log.

**To fix before release**

- The contact is a founder's personal email, built into the app and sent from every user's phone. Use a support address.
- The USDA key is also in the app and can be extracted. USDA disables keys it finds in public. Use a small proxy, or drop USDA.

## What can go wrong

**A backup is only as safe as where it is kept.** Settings › Backup & Restore makes one file with every record and progress photo. It is **not encrypted**: anyone with it can read it, and VITA says so before making it. VITA sends it nowhere itself; the person chooses where, through the share sheet, and VITA then deletes its own copy. Without a backup, deleting the app deletes everything.

**Backup checksums are not a signature.** They show a file was not damaged. Anyone with the file can read it, and can change it and its checksums together.

**During a restore**, VITA briefly keeps the records being replaced in a journal file and the replaced photos in a folder of that restore's own, and deletes both once the restore is verified and marked final. If the app closes before the restore is complete, they are used to put everything back at the next launch. If they can be neither used nor deleted, VITA shows a recovery screen and records nothing until it is settled, or until the person deletes everything from there. A backup that fails while being written is deleted, and any backup VITA still holds is deleted at the next launch.

**A new phone loses almost everything.** AsyncStorage keeps itself out of iOS backups by default, and VITA has not changed that. Photo files are in a folder that is normally backed up. After a restore, expect photo files with no record of them, and no weight, food, water, peptide or Journey history. VITA then says it can't find the records, instead of opening as new, and a saved VITA backup brings everything back. This comes from reading the library's source and has not been tested on a device. Whether records should be in iPhone backups is decided with the first production build.

**Expo Go and a real build do not share data.** Records made in Expo Go live inside Expo Go and will not appear in a TestFlight or App Store build. The founder's records need export before that move.

**Some things can only be deleted together.** Photos and weigh-ins in a finished Journey cannot be deleted on their own, nor can a Journey. Deleting everything does include them.

**An image can be left behind.** If saving a photo fails and its copy cannot be deleted, VITA says so and tries again while the app is open. It tries once more the next time it opens, and again at each launch until the copy is gone. It deletes the image only if it can recognize it as that copy; one it cannot, such as a copy cut short, is kept. Copies left by a version from before December 2026 are not found. Deleting everything deletes all of these.

**VITA leaves a small file saying that records were kept here**, so it can tell damaged storage from a new phone. It holds no records, only the names of lists it could not read, or that a restore replaced or wrote, which can include a date. It may be in an iPhone backup. Deleting everything deletes it, except as said below.

**While a long list is being saved, a second file holds what the list held before**, so it can be put back if saving fails or is cut off. It is deleted once the save is confirmed, or at a later opening. If it turns out to be damaged, VITA neither uses nor deletes it, and doesn't open. It stays on the phone but could be in an iPhone backup made in that moment. Deleting everything deletes it.

**A change to two records leaves a short note on the phone** until both are saved, so it can be put right if the app closes in between. It holds the records being changed, stays with VITA's other records, and is deleted when the change is complete. One that cannot be read, or does not match the records, is kept and is included in backups.

**The photo picker makes its own copy.** iOS gives VITA a temporary copy of each photo taken or chosen, and VITA then keeps its own. The temporary one used to stay in the cache; VITA now deletes those each time it opens.

## Deleting everything

Settings › Delete Everything, and the screens VITA shows when a restore can't be settled or its storage is damaged. In Settings it explains, offers a backup first, and asks. It cannot be undone; only a backup saved elsewhere brings records back.

| Deleted | Not deleted |
|---|---|
| Every value VITA has stored (`vita:`), from any version: Journeys, weight, photo records, food, water, favorites, goals, peptide definitions, routines, doses and answers; and display, unit and layout settings | Backups the person saved or shared. They can still hold everything |
| Records that are damaged, contradict each other or are from a newer version, and notes about unfinished changes | The original photos in the photo library |
| Every image in VITA's photo folder, with a record or without | Backups of the whole iPhone, in iCloud or on a computer |
| Restore journals, and images set aside or staged by a restore | Product pictures iOS may have cached, and anything the food services logged |
| Backups VITA still holds, its own copy of a backup chosen to restore, whatever that file is called, and the photo picker's temporary copies | Anything stored by another app or project |
| Saved food search results | Camera and photo permissions, which are in iOS Settings |

- **VITA says it is done only after looking again** and finding none of it. Until then nothing can be recorded, a screen says it is not finished, and it carries on by itself the next time VITA opens.
- **What was recorded afterwards is safe.** A press, a confirmation, an Undo or a checked backup from before the deletion counts for nothing after it. Restoring a saved backup then means choosing it again.
- **Temporary copies of a chosen backup.** iOS makes one, in a folder that Expo Go shares between projects. VITA moves it into its own folder at once, and deletes that with everything else. It deletes nothing in iOS's folder that it was not just handed, because neither the folder nor a file's name shows whose it is. After deleting everything it looks there for VITA backups, and says one of three things: everything was deleted; the records were deleted but a backup copy remains; or the records were deleted but it could not check. The second can happen with a copy left by an earlier version, or if the app closed just as a backup was chosen.
- **It is not forensic erasure.** VITA asks iOS to delete files. Every value is first replaced by blanks, because the storage library does not report a file it could not delete; the phone's memory itself may still keep old copies that no app can reach.
- **When it can't be sure, it says so.** If iOS's storage ever lost track of VITA's records, even while they were being deleted, or VITA's own file about them was damaged, parts of older ones may still be on the phone where VITA can't see them. VITA then says it can't confirm that everything is gone, and keeps one small file that says only that. It does not empty the whole storage folder to be sure, because something else may be stored there. One case it cannot know of: something long that an earlier test version removed, if iOS failed to delete its file without saying so.

## What VITA is built to do

Tested with invented records and simulated failures, not on a real device.

- It does not write over records or goals it could not read. It cannot detect every kind of damage: see "Known limits" in [Architecture](Architecture.md).
- It confirms a change only once storage reports it saved, and says so when it cannot tell. Then it shows what was there before, and makes no backup until it is sure what is stored.
- It calls a photo deleted only when its own copy of the image is gone. The original in the photo library is never touched.
- It does not present records it could not read as missing or unanswered.
- No invented health data appears outside development previews. One exception remains: every user is greeted by the placeholder name.
- It copies a photo in and never changes the original. VITA itself sends the copy nowhere, but **an iOS device backup may include it**; that has not been tested.

## Permissions

| | Use | To fix |
|---|---|---|
| Camera | Barcodes and progress photos | The text mentions only barcodes |
| Photos | Choosing a progress photo | Full access is requested; the system picker may need none |
| Microphone | Nothing | Added by two plugins; turn off |

Not yet checked: whether a photo chosen from the library keeps its location data in VITA's copy.

## If a founder's phone holds real records

Do not delete or reset Expo Go, sign out of it, clear its storage, or test failures on it. Creating a backup only reads, so it is safe to do on that phone. **Never confirm Delete Everything there.** Opening that screen and choosing Cancel is safe. Restoring replaces everything; only do it there with a backup of those same records that has been saved and checked.
