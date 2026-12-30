<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Workbench localization

The browser loads one dictionary through `loadLocale`. The preferences are `system`, `en` and `zh-CN`. The system option selects Simplified Chinese for a Chinese browser language and English otherwise. The UI subscribes to language changes when following the system. A slower earlier request cannot replace a later choice.

Add each key to both dictionaries with matching ICU arguments. Use the locale helpers for dates, numbers, lists and byte quantities. Keep identifiers, typed commands and server-provided names intact. Render untrusted values as text. Add a localized recovery action for a new error code and keep the generic fallback.

Use `pnpm --filter @sandbox/i18n test` for dictionary and formatting checks. Run `pnpm web && pnpm assets` to check that an unused language stays outside the initial page. Verify both languages in the rendered application, including long paths and large counts.
