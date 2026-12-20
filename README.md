# VITA

A personal health companion that helps people document meaningful chapters of their lives: everyday health observations, kept as a truthful long-term history.

iPhone first. Everything a person records stays on their device.

## Status

Preparing version 1.0 on `release/vita-1.0`. VITA is an advanced prototype: it runs in Expo Go and is well tested, but no production build has been made and it is not ready for other people's data yet. [Launch Roadmap](docs/Launch-Roadmap.md) says what is left; [Release Checklist](docs/Release-Checklist.md) lists the blockers.

`main` is older: it lacks Journey and Expo SDK 58.

## Run it

```bash
npm install
cp .env.example .env
npx expo start -c
```

Scan the code with Expo Go on an iPhone. That is how VITA is developed and tested; Xcode and simulators are not used ([why and how](AGENTS.md#how-vita-is-developed-and-tested)). Food search works without keys, with fewer results.

## Check it

```bash
npm test
npx tsc --noEmit --noUnusedLocals --noUnusedParameters
npx expo-doctor
npx expo export --platform ios --output-dir /tmp/vita-export
```

The last one proves the JavaScript bundles for release. It is not an app build.

## Documents

| | |
|---|---|
| [Product](docs/Product.md) | What VITA is, who it is for, what 1.0 contains |
| [Launch Roadmap](docs/Launch-Roadmap.md) | The only plan |
| [Release Checklist](docs/Release-Checklist.md) | Blockers and requirements |
| [Architecture](docs/Architecture.md) | How the code and stored data work |
| [Privacy and Data](docs/Privacy-and-Data.md) | What is stored, what leaves the device, what can go wrong |
| [Design System](docs/Design-System.md) | Tokens, patterns, accessibility |
| [Changelog](docs/Changelog.md) | What changed |

Everything written before December 2026 is at the tag `vita-pre-v1-reset`:

```bash
git show vita-pre-v1-reset:docs/04-Master-Roadmap.md
```

`docs/Vita HQ` is the founders' Obsidian notebook. It is background, not instructions, and parts of it are out of date.

## Founders

Wilber De Leon and Santiago Vazquez.
