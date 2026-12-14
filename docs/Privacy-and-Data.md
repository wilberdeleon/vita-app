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

**Nothing can be exported or restored.** Deleting the app deletes everything.

**A new phone loses almost everything.** AsyncStorage keeps itself out of iOS backups by default, and VITA has not changed that. Photo files are in a folder that is normally backed up. After a restore, expect photo files with no record of them, and no weight, food, water, peptide or Journey history. This comes from reading the library's source and has not been tested on a device.

**Expo Go and a real build do not share data.** Records made in Expo Go live inside Expo Go and will not appear in a TestFlight or App Store build. The founder's records need export before that move.

**Not everything can be deleted.** There is no "delete all". Photos and weigh-ins in a finished Journey cannot be deleted, nor can a Journey. Records VITA cannot read are kept but not shown, so deletion in Phase 2 must cover them.

## What VITA guarantees

- A failed or damaged read never leads to an overwrite.
- Nothing is confirmed as saved until it is.
- No invented health data appears outside development previews. One exception remains: every user is greeted by the placeholder name.
- A photo is copied in, the original is never changed, and the copy never leaves the phone.

Limits are in [Architecture](Architecture.md), under "Known limits".

## Permissions

| | Use | To fix |
|---|---|---|
| Camera | Barcodes and progress photos | The text mentions only barcodes |
| Photos | Choosing a progress photo | Full access is requested; the system picker may need none |
| Microphone | Nothing | Added by two plugins; turn off |

Not yet checked: whether a photo chosen from the library keeps its location data in VITA's copy.

## If a founder's phone holds real records

Do not delete or reset Expo Go, sign out of it, clear its storage, or test failures on it. There is no supported way to copy those records off the phone yet. Export comes first in Phase 2 for this reason.
