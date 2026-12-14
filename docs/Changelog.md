# Changelog

What changed for the people using VITA, and what developers must know. Newest first. Full history before December 2026: `git show vita-pre-v1-reset:docs/08-Changelog.md`.

## Unreleased: version 1.0, Phase 1 (December 2026)

**Fixed**

- **Records could be silently erased.** If saved data failed to load or was damaged, the next entry replaced all of it and VITA said it had saved. Fixed for weight, Journeys, photos, food, saved foods, favorites, water and peptides.
- Food added while its day was still loading replaced that day's earlier food.
- Food and water logged around midnight could land on the wrong day.
- VITA said "Logged" or "Updated" for food, water and peptides even when the save failed.
- Marking a dose taken could store half the record if storage failed partway. Moving a dose to another day could lose it.

**Changed**

- A failed load now says so and offers Try again, instead of looking empty.
- A change appears on screen once it is stored, not before.

**Removed**

- Code nothing used: the Supabase client and package, the original Journey stages, an old timeline and two components.
- About 247,000 words of documents, replaced by the short set listed in the README. The originals are at `vita-pre-v1-reset`.

Stored data keeps the same names and shapes. No migration is needed.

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
