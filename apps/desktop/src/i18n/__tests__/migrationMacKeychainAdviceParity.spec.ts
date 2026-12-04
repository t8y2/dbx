import { describe, expect, it } from "vitest";
import az from "../locales/az";
import en from "../locales/en";
import es from "../locales/es";
import fr from "../locales/fr";
import id from "../locales/id";
import it_ from "../locales/it";
import ja from "../locales/ja";
import ko from "../locales/ko";
import pl from "../locales/pl";
import ptBR from "../locales/pt-BR";
import ru from "../locales/ru";
import th from "../locales/th";
import tr from "../locales/tr";
import zhCN from "../locales/zh-CN";
import zhTW from "../locales/zh-TW";

const locales: Array<[string, Record<string, unknown>]> = [
  ["az", az],
  ["en", en],
  ["es", es],
  ["fr", fr],
  ["id", id],
  ["it", it_],
  ["ja", ja],
  ["ko", ko],
  ["pl", pl],
  ["pt-BR", ptBR],
  ["ru", ru],
  ["th", th],
  ["tr", tr],
  ["zh-CN", zhCN],
  ["zh-TW", zhTW],
];

// The macOS Keychain recovery advice carries a copy-paste command, so every
// locale must keep the exact command and key file path intact.
describe("migration macOS Keychain advice locale parity", () => {
  it.each(locales)("%s keeps the recovery command and key path", (name, locale) => {
    const advice = (locale as { migration: { errors: Record<string, string> } }).migration.errors.macKeychainAdvice;
    expect(advice, `${name}: migration.errors.macKeychainAdvice`).toBeTypeOf("string");
    expect(advice).toContain("security find-generic-password -s com.dbx.app.secret-store.v1 -a local-data-encryption-key -w");
    expect(advice).toContain("~/Library/Application Support/dbx/secret.key");
  });

  it.each(locales)("%s labels the agent prompt button", (name, locale) => {
    const migration = (locale as { migration: Record<string, unknown> }).migration;
    for (const key of ["copyAgentPrompt", "agentPromptCopied"]) {
      expect(migration[key], `${name}: migration.${key}`).toBeTypeOf("string");
      expect((migration[key] as string).trim()).not.toBe("");
    }
  });
});
