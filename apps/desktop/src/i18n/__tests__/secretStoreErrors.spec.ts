import { describe, expect, it as test } from "vitest";
import { createI18n } from "vue-i18n";
import { translateBackendError, type BackendErrorTranslate } from "@/i18n/backend-errors";
import { BackendErrorException } from "@/lib/backend/errorUtils";
import en from "@/i18n/locales/en";
import zhCN from "@/i18n/locales/zh-CN";

function translatorFor(locale: "en" | "zh-CN"): BackendErrorTranslate {
  const i18n = createI18n({ legacy: false, locale, messages: { en, "zh-CN": zhCN } });
  return i18n.global.t as unknown as BackendErrorTranslate;
}

describe("backend error translation", () => {
  test("translates local secret-store error codes into localized guidance", () => {
    for (const locale of ["en", "zh-CN"] as const) {
      const t = translatorFor(locale);
      expect(translateBackendError(t, "KEY_PROVIDER_UNAVAILABLE")).toBe(t("backendErrors.secretStore.keyProviderUnavailable"));
      expect(translateBackendError(t, new BackendErrorException("KEY_PROVIDER_UNAVAILABLE"))).toBe(t("backendErrors.secretStore.keyProviderUnavailable"));
      expect(translateBackendError(t, "MISSING_MANAGED_KEY")).toBe(t("backendErrors.secretStore.missingManagedKey"));
      expect(translateBackendError(t, "MISSING_EXTERNAL_KEY")).toBe(t("backendErrors.secretStore.missingExternalKey"));
      expect(translateBackendError(t, "ENCRYPTED_DATA_KEY_MISSING")).toBe(t("backendErrors.secretStore.encryptedDataKeyMissing"));
      expect(translateBackendError(t, "SECRET_KEY_MISMATCH")).toBe(t("backendErrors.secretStore.secretKeyMismatch"));
      expect(translateBackendError(t, "SECRET_KEY_INVALID")).toBe(t("backendErrors.secretStore.secretKeyInvalid"));
      expect(translateBackendError(t, "KEY_FILE_UNAVAILABLE")).toBe(t("backendErrors.secretStore.keyFileUnavailable"));
      expect(translateBackendError(t, "KEYRING_ACCESS_FAILED")).toBe(t("backendErrors.secretStore.keyringAccessFailed"));
      expect(translateBackendError(t, "KEYRING_ACCESS_FAILED: User interaction is not allowed")).toBe(t("backendErrors.secretStore.keyringAccessFailedDetail", { detail: "User interaction is not allowed" }));
      expect(translateBackendError(t, "KEYRING_WRITE_FAILED")).toBe(t("backendErrors.secretStore.keyringWriteFailed"));
      expect(translateBackendError(t, "KEYRING_WRITE_FAILED: Access denied")).toBe(t("backendErrors.secretStore.keyringWriteFailedDetail", { detail: "Access denied" }));
    }
  });
});
