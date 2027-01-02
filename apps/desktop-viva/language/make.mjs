// Writes tables/: the texts of the web client in every language it has, for language.go.
// Run it after the locale files of the web client or texts.json change. It needs Node 22.15
// or later and no packages:
//
//   node apps/desktop-viva/language/make.mjs
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = import.meta.dirname;
const source = path.join(here, "../../desktop/src");
const locales = path.join(source, "i18n/locales");
const tables = path.join(here, "tables");
const languages = ["az", "es", "fr", "id", "it", "ja", "ko", "pl", "pt-BR", "ru", "th", "tr", "zh-CN", "zh-TW"];

// The parts of the web client this client does not have. Their texts are a third of all.
const unused = new Set(
  "damengDump damengUserAdmin docs doltVersionControl migration nativeJobs oceanbaseCloneDialog oceanbasePrimaryKey oracleDatapump oracleSecurity plDebug starrocksLayout xuguUserPermissions".split(" "),
);
// What is used of them all the same: the comparison of two texts, which etcd has too, and the name of the documentation.
const used = new Set(["inlineCompare", "diffStats", "previousDifference", "nextDifference", "currentVersionContent", "publishVersionContent"].map((name) => `nacos.${name}`).concat("docs.title", ["dropIndex", "keepIndex", "indexPolicy", "incompleteMetadata", "committed", "rejected", "unknown", "notExecuted"].map((name) => `oceanbasePrimaryKey.${name}`), ["chooseObjects", "filter", "objectName", "owner", "grantOption", "incomplete", "sourceNotice", "limited", "managementHint", "noGrants", "privilege", "memberships", "bounded", "invalidObjectSelection", "directSqlNotice", "searchOwner", "currentUser", "users", "roles", "roleGrants", "systemGrants", "objectGrants", "columnGrants", "grantee", "unknownGrantor", "unknown", "readDetails", "loaded", "empty", "denied", "unavailable", "error", "unsupported", "full", "truncated", "notice", "searchObjects", "all", "accountUnavailable", "role"].map((name) => `oracleSecurity.${name}`)));

// The locale files import each other the way a bundler reads it, without extensions.
registerHooks({
  resolve(name, context, next) {
    if (name.startsWith("@/")) name = pathToFileURL(path.join(source, name.slice(2))).href;
    if (/^(\.|file:)/.test(name) && !/\.[cm]?[jt]s$/.test(name)) {
      const url = new URL(name, context.parentURL).href;
      for (const suffix of [".ts", "/index.ts"]) if (existsSync(fileURLToPath(url + suffix))) return next(url + suffix, context);
    }
    return next(name, context);
  },
});

/** The messages of a locale by their path, such as "diagram.layers". */
function flat(messages, prefix = "", all = {}) {
  for (const [name, value] of Object.entries(messages)) {
    if (typeof value === "string") {
      if (!unused.has(prefix.split(".")[0]) || used.has(prefix + name)) all[prefix + name] = value;
    } else if (value && typeof value === "object") flat(value, `${prefix}${name}.`, all);
  }
  return all;
}

const load = async (name) => flat((await import(pathToFileURL(path.join(locales, `${name}.ts`)).href)).default);

// A value in a text is \x02, followed in a translation by which value of the English text it
// is, as a letter from A on. Translations have them in another order.
const VALUE = "\x02";
const literal = (text) => text.replace(/\{'([^']*)'\}/g, "$1"); // vue-i18n escapes braces so
const PLACE = /\{\s*(\w+)\s*\}/g;
const english = (text) => literal(text.replace(PLACE, VALUE));
function translated(text, from) {
  const values = [...from.matchAll(PLACE)].map((match) => match[1]);
  if ([...text.matchAll(PLACE)].some((match) => !values.includes(match[1]))) return ""; // it is of another text
  return literal(text.replace(PLACE, (_, name) => VALUE + String.fromCharCode(65 + values.indexOf(name))));
}

// "one row | many rows" are two texts for the two forms English has.
const forms = (text) => (text.includes(" | ") ? text.split(" | ").map((form) => form.trim()) : [text]);

const { choose, add } = JSON.parse(readFileSync(path.join(here, "texts.json"), "utf8"));
const en = await load("en");
const texts = new Map(); // English to the paths that have it, with which of the forms
for (const [name, text] of Object.entries(en)) {
  const all = forms(text);
  for (const [at, form] of [[0, all[0]], [-1, all.at(-1)]]) {
    const places = texts.get(form) ?? [];
    if (!places.some((place) => place.name === name)) places.push({ name, at });
    texts.set(form, places);
  }
}
for (const text of Object.keys(add)) if (texts.has(text)) throw new Error(`the web client has ${JSON.stringify(text)} by now: take it out of texts.json`);
for (const [text, name] of Object.entries(choose)) if (!texts.get(text)?.some((place) => place.name === name)) throw new Error(`${name} is not ${JSON.stringify(text)}`);

// trIn names the path of a text that has several meanings.
const named = new Set();
for (const file of readdirSync(path.join(here, ".."))) {
  if (!file.endsWith(".go")) continue;
  for (const [, name, text] of readFileSync(path.join(here, "..", file), "utf8").matchAll(/\btrIn\("([^"]+)", ("(?:[^"\\]|\\.)*")/g)) {
    if (en[name] !== JSON.parse(text)) throw new Error(`${file}: ${name} is ${JSON.stringify(en[name])}, not ${text}`);
    named.add(name);
  }
}

const rows = [...[...texts.keys()].filter((text) => text.trim()), ...Object.keys(add)];
const line = (text) => text.replaceAll("\\", "\\\\").replaceAll("\n", "\\n");
rmSync(tables, { recursive: true, force: true });
mkdirSync(tables);
const write = (name, lines) => writeFileSync(path.join(tables, `${name}.gz`), gzipSync(lines.map(line).join("\n"), { level: 9 }));
write("en", [...rows.map(english), ...[...named].map((name) => `\x01${name}`)]);

for (const language of languages) {
  const messages = await load(language);
  const at = ({ name, at }) => (messages[name] === undefined ? undefined : forms(messages[name]).at(at));
  const best = (text) => {
    if (add[text]) return add[text][language];
    if (choose[text]) return at(texts.get(text).find((place) => place.name === choose[text]));
    // What most of the places say. A place without a translation has the English text, which
    // counts only for abbreviations: SQL stays SQL.
    const votes = new Map();
    for (const place of texts.get(text)) if (at(place) && (at(place) !== text || !/[a-z]/.test(text))) votes.set(at(place), (votes.get(at(place)) ?? 0) + 1);
    return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0];
  };
  const say = (text, from) => (text && text !== from ? translated(text, from) : ""); // nothing: it stays English
  // Chinese has every text, so one that is as in English is meant to be: a Core of Solr. The
  // others may only lack it, and say what they say elsewhere.
  const meant = (name) => (language.startsWith("zh") && messages[name] === en[name] ? translated(en[name], en[name]) : say(messages[name], en[name]));
  write(language, [...rows.map((text) => say(best(text), text)), ...[...named].map(meant)]);
}

// A test compares this with the files, as for web-sql.js.
const hash = createHash("sha256");
const sources = readdirSync(locales, { recursive: true }).filter((name) => name.endsWith(".ts") && !name.endsWith(".spec.ts")).map((name) => path.join(locales, name));
for (const file of [...sources.sort(), path.join(here, "texts.json"), path.join(here, "make.mjs")]) hash.update(readFileSync(file));
writeFileSync(path.join(tables, "sources.sha256"), `${hash.digest("hex")}\n`);
console.log(`${rows.length} texts in ${languages.length} languages`);
