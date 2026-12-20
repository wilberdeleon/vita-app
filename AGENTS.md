# Working on VITA

For Codex and any other agent. Claude's file is [CLAUDE.md](CLAUDE.md); the rules are the same.

Read [Product](docs/Product.md), [Launch Roadmap](docs/Launch-Roadmap.md) and [Architecture](docs/Architecture.md) first. Nothing in `docs/Vita HQ` or at the tag `vita-pre-v1-reset` is a current instruction.

## Roles

- **Founders** decide product, design, scope and device approval.
- **ChatGPT** coordinates the roadmap and authorizes each phase.
- **Claude** implements.
- **Codex** reviews independently and does not change the code unasked.

## Rules

1. Work only on the authorized phase. Product, navigation and visual changes need founder approval.
2. Never lose, overwrite or invent a user's records. Read "Stored data" in Architecture before touching `src/lib`.
3. No new feature, dependency or rewrite without a 1.0 reason.
4. Features never import each other. Shared code goes in `src/lib`, `src/components` or `src/theme`; routes in `src/app` stay thin.
5. No dose recommendations, treatment advice or medical claims.
6. Report only checks you ran. Expo Go is not a production build, and nothing has passed on an iPhone until a founder has done it and said so.
7. A founder's iPhone holds real records and there is no backup. Never ask them to delete Expo Go, clear its data, reset VITA or test failures on it. Use invented data in automated tests.
8. Branch from `release/vita-1.0`. Never force-push, rewrite history or commit to `main`.
9. Update the one document a change affects. Do not add new ones.

## How VITA is developed and tested

Founder directive, 19 December 2026. It applies to every session until a founder changes it, and comes before any tool's own advice to use a simulator.

**Expo Go on a founder's iPhone is the development environment and the standard for acceptance.** The tools are VS Code or Claude Code, Git and GitHub, Expo, Metro, Expo Go and the automated checks. Start the app with:

```bash
npx expo start -c
```

To check how something looks or behaves, give the founder short steps to follow in Expo Go and ask for a screenshot or recording if needed.

**No Xcode and no iOS simulators, unless a founder explicitly approves an exception.** That means:

- Do not install, open or ask for Xcode, its components or simulator runtimes, or change the computer's development setup.
- Do not run `xcodebuild`, `xcrun simctl`, `npx expo run:ios`, `npx expo prebuild` or `expo start --ios`, press `i` in Expo, or use a simulator tool. Do not run anything that could start an Xcode download.
- Not having Xcode never blocks work.

The approved commands check for Xcode by themselves: `expo start` and Expo Doctor ask for its version, and where Xcode is installed `expo start` also runs `simctl help`. VITA cannot turn this off, and neither needs Xcode. If either ever offers to install, update or set up Xcode, decline, stop and tell the founder.

**Keep VITA working in Expo Go.** Before adding a dependency, check that it works with the installed Expo SDK and inside Expo Go. If something necessary cannot, stop and explain: why, whether there is an alternative that can, whether 1.0 needs it, whether an EAS cloud development build would solve it, and what that would do to daily work. Moving away from Expo Go is a founder's decision.

**Production builds are made in the cloud:** EAS Build, then TestFlight, a check of the signed build on a real iPhone, and EAS Submit. Do not assume any step needs Xcode; explain it and ask first.

## Before committing

Tests, `npx tsc --noEmit --noUnusedLocals --noUnusedParameters`, and a read of the staged diff for secrets and personal data. `docs/Vita HQ/.obsidian/graph.json` changes by itself; leave it out.

The app uses **Expo SDK 58**, because the App Store version of Expo Go opens only that. Check https://docs.expo.dev/versions/v58.0.0/ rather than memory.
