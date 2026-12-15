import type { Locale } from "./index";

// Shared with settings without loading vue-i18n. Temporary language previews
// must not change the default download source.
export const localePreference: { value: Locale } = { value: "en" };
