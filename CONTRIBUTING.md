# Contributing to Tollkeeper

Thank you for your interest in contributing to **Tollkeeper**!

## License & Attribution (Apache-2.0 §4)

Tollkeeper is licensed under the **Apache License 2.0**. All contributions are accepted under Apache-2.0.
If you redistribute Tollkeeper or build derivative works, you **must retain both `LICENSE` and `NOTICE`** in accordance with Section 4 of the Apache License 2.0.

Every new source file must include the SPDX header:

```ts
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen
```

## Development Setup

Requirements: Windows 11 (x64), Node.js 24 (`>=24.0.0 <25`), Git.

```powershell
npm ci
npm run typecheck
npm test
```

> **Important:** Do not run MXC sandbox conformance tests (`scripts/native-sandbox-conformance.ts`) from inside an agent sandbox — nested Windows AppContainers fail with `0xc0000142` (`STATUS_DLL_INIT_FAILED`). Run MXC tests from a normal Windows PowerShell terminal.

To regenerate dashboard release screenshots (requires Microsoft Edge installed; run from a normal Windows PowerShell terminal): `node tools/capture-screenshots.mjs`.

## Adding a Language (i18n)

1. Copy `src/i18n/en.json` to `src/i18n/<locale>.json` (for example, `de.json`).
2. Translate every value while preserving all `{name}` and ICU plural placeholders (`{count, plural, one {...} other {...}}`).
3. Register the new locale in `src/i18n/index.ts` (`SupportedLocale`, `SUPPORTED_LOCALES`, `normalizeLocale`, `isLanguageSetting`) and add it to the Settings dropdown in `src/native/dashboard-ui/index.html` and the tray menu in `tools/windows-app/TollkeeperLauncher.cs`.
4. Run `npm run test:i18n` to verify catalog key and parameter parity.

## Adding a Provider

See [docs/providers.md](docs/providers.md) for the full guide:
- **Declarative manifest (`generic-cli`):** Add a JSON manifest under `providers/` with `"enabled": false` and `"status": "community / not qualified"`, and add unit tests in `test/provider-plugins.test.ts`.
- **TypeScript plugin:** Implement `ProviderPlugin` from `src/providers/plugin.ts` with offline qualification checks, streaming output parsing, and process-ownership rules.

## Pull Request Checklist

- [ ] `npm run typecheck` passes with zero errors.
- [ ] `npm test` passes (no personal paths, handles, or real credentials in fixtures).
- [ ] `npm run test:i18n` passes if any user-facing strings changed.
- [ ] New source files include the SPDX license header.
- [ ] Documentation updated (`README.md`, `README.tr.md`, or `docs/`).
