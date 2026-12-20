# Design System

What exists today. The final visual direction belongs to Phase 3 and needs founder approval; until then, fix and reuse, do not restyle. `src/theme/tokens.ts` is the source for every value.

## Foundation

**Colour.** Cream and white in light mode (`#F8F6F2`, `#FFFFFF`), pure black and `#1A1B1D` in dark. Take surfaces and text from `useTheme().surfaces`, never from `palette`, or dark mode breaks.

| Meaning | Colour |
|---|---|
| VITA and Journey | Gold `#D4B27A`; `#8A6A2C` on light |
| Fuel | Orange `#F2670F` |
| Water | Blue `#2F80ED` |
| Peptides (and Atlas) | Purple `#7C3AED` |

Feature colour marks objects, progress and state. The main button is neutral. Today some screens still use coloured main buttons: Save goal, Log Food, Save log, Confirm Taken.

**Type.** System font: display 32, title 24, heading 17, body 15, caption 13, micro 11. One large number per screen. The Home quote is the only serif.

**Space.** 4, 8, 12, 16, 20, 24, 32. **Corners.** Cards 20, controls 16, chips 12.

**Motion.** 90 ms press, 180 ms change, 260 ms sheet, 700 ms progress. Motion confirms a change; nothing moves for decoration. With Reduced Motion, go straight to the end state.

**Haptics** through `vitaHaptic`: `selection`, `confirm` (something was saved), `complete` (a daily goal, rare), `warn` (it failed). One per action, and never before the save lands.

## Patterns

- **Content sits on the background by default.** Use a card only to group things that belong together, and glass only for the dock.
- **Sheet or screen?** A sheet (`VitaSheet`) for a quick decision in place; a screen for anything worth going back to.
- **Undo rather than ask.** Ask first only when something cannot be undone, and say what is kept.
- **Empty is not failed.** `EmptyState` when there is nothing; `LoadFailure` when VITA could not read it.
- **Toasts appear behind open sheets.** A sheet shows its own error.
- **Completion settles.** No confetti, badges, streaks or scores.
- **No red for a person's body or choices.** Red is for deleting and for errors.

## Accessibility

Required for anything new:

- Text at 4.5:1 or better, large text 3:1. **`textTertiary` fails in light mode at 2.4:1** and is used widely; do not use it for anything people need to read.
- Never colour alone, never motion alone.
- Every control has a spoken label; every visual has a text equivalent.
- Layouts survive the largest text size. Numbers are never cut off.
- Touch targets of at least 44 points.

## Known problems

Seen on a simulator on 13 December 2026, before simulators were retired. Not yet confirmed on an iPhone:

- Home and Fuel show the same Water and Peptides cards, and Journey is missing from Home.
- Large text: "My Journ…", "Food det…", "PROT…", and "Journey" split over two lines in the dock.
- The dock covers content, including Fuel's Add food button.
- Water's card crowds its caption against its button.
- Food Log uses an older style than Fuel: boxed cards, and green for protein where Fuel uses indigo.
- Dates and times are typed as text ("YYYY-MM-DD").
- "Selected days" touches the edges of its tab in routine setup.
- The Log Weight form slides ahead of its sheet while the keyboard opens.
