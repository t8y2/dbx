#!/usr/bin/env node

// Apple's Info.plist specification and Homebrew Cask's `auto_updates true`
// version check expect numeric `major.minor.patch` values in
// `CFBundleShortVersionString` and `CFBundleVersion`. Because DBX promotes a
// tested daily beta build (`vX.Y.Z-beta.YYYYMMDD.N`) to the stable `vX.Y.Z`
// release without rebuilding or re-signing macOS artifacts, beta builds keep
// the full prerelease SemVer in `package.json`, `Cargo.toml`, `tauri.conf.json`
// (`version`), `latest.json`, and DMG filenames, while overriding only the
// macOS `Info.plist` bundle version fields to the clean `X.Y.Z` base version.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const betaTag = /^v(\d+)\.(\d+)\.(\d+)-beta\.(\d{4})(\d{2})(\d{2})\.(\d+)$/;
const stableTag = /^v(\d+\.\d+\.\d+)$/;
const cleanBaseVersion = /^\d+\.\d+\.\d+$/;
const VERSION_PLIST_KEYS = new Set(["CFBundleShortVersionString", "CFBundleVersion"]);

export function parseMacosReleaseTag(tag) {
  const stableMatch = stableTag.exec(tag);
  if (stableMatch) {
    return {
      baseVersion: stableMatch[1],
      fullVersion: stableMatch[1],
      isBeta: false,
    };
  }

  const betaMatch = betaTag.exec(tag);
  if (!betaMatch) {
    throw new Error(`Unsupported release tag for macOS Info.plist version: ${tag}`);
  }

  const [major, minor, patch, year, month, day, sequence] = betaMatch.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error(`Invalid beta build date in ${tag}.`);
  }
  if (sequence < 1) {
    throw new Error(`Beta build sequence must be >= 1 in ${tag}.`);
  }

  const baseVersion = `${major}.${minor}.${patch}`;
  return {
    baseVersion,
    fullVersion: tag.slice(1),
    isBeta: true,
  };
}

export function macosPlistXml(version) {
  if (!cleanBaseVersion.test(version)) {
    throw new Error(`macOS Info.plist version must be a numeric major.minor.patch string: ${version}`);
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>CFBundleShortVersionString</key>",
    `  <string>${version}</string>`,
    "  <key>CFBundleVersion</key>",
    `  <string>${version}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function macosPlistConfigForTag(tag, plistPath = "Info.release-version.plist") {
  const { baseVersion, isBeta } = parseMacosReleaseTag(tag);
  if (!isBeta) return {};
  return {
    bundle: {
      macOS: {
        bundleVersion: baseVersion,
        infoPlist: plistPath,
      },
    },
  };
}

export function writeMacosPlistConfig(tag, configOutput, plistOutput) {
  const parsed = parseMacosReleaseTag(tag);
  const resolvedConfig = resolve(configOutput);
  const resolvedPlist = resolve(plistOutput);
  const relativePlistPath = relative(dirname(resolvedConfig), resolvedPlist).split(sep).join("/");
  if (!relativePlistPath) {
    throw new Error(`Unable to compute relative plist path from ${configOutput} to ${plistOutput}.`);
  }

  const config = macosPlistConfigForTag(tag, relativePlistPath);
  mkdirSync(dirname(resolvedConfig), { recursive: true });
  if (parsed.isBeta) {
    mkdirSync(dirname(resolvedPlist), { recursive: true });
    writeFileSync(resolvedPlist, macosPlistXml(parsed.baseVersion));
  } else {
    rmSync(resolvedPlist, { force: true });
  }
  writeFileSync(resolvedConfig, `${JSON.stringify(config, null, 2)}\n`);
  return { ...parsed, config, relativePlistPath };
}

function decodeXmlEntities(text) {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

export function parsePlistTopLevelEntries(xml) {
  const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, "");
  const tokenPattern = /<(\/)?([A-Za-z_][A-Za-z0-9_:-]*)(?:\s[^>]*?)?(\s*\/)?>|([^<]+)/g;
  const entries = new Map();
  let dictDepth = 0;
  let arrayDepth = 0;
  let rootDictSeen = false;
  let pendingKey = null;
  let captureTag = null;
  let captureText = "";

  for (const match of withoutComments.matchAll(tokenPattern)) {
    const [, closing, tagName, selfClosing, text] = match;
    if (text !== undefined) {
      if (captureTag) captureText += text;
      continue;
    }

    if (captureTag) {
      if (closing && tagName === captureTag) {
        const decoded = decodeXmlEntities(captureText);
        if (captureTag === "key") {
          pendingKey = decoded;
        } else if (pendingKey !== null) {
          entries.set(pendingKey, decoded);
          pendingKey = null;
        }
        captureTag = null;
        captureText = "";
      }
      continue;
    }

    if (tagName === "dict") {
      if (selfClosing) {
        if (dictDepth === 1 && arrayDepth === 0 && pendingKey !== null) {
          entries.set(pendingKey, {});
          pendingKey = null;
        }
      } else if (closing) {
        dictDepth -= 1;
        if (dictDepth === 0 && rootDictSeen) break;
      } else {
        if (dictDepth === 1 && arrayDepth === 0 && pendingKey !== null) {
          entries.set(pendingKey, {});
          pendingKey = null;
        }
        dictDepth += 1;
        if (dictDepth === 1) rootDictSeen = true;
      }
      continue;
    }

    if (tagName === "array") {
      if (selfClosing) {
        if (dictDepth === 1 && arrayDepth === 0 && pendingKey !== null) {
          entries.set(pendingKey, []);
          pendingKey = null;
        }
      } else if (closing) {
        arrayDepth -= 1;
      } else {
        if (dictDepth === 1 && arrayDepth === 0 && pendingKey !== null) {
          entries.set(pendingKey, []);
          pendingKey = null;
        }
        arrayDepth += 1;
      }
      continue;
    }

    if (dictDepth !== 1 || arrayDepth !== 0) continue;

    if (!closing && !selfClosing && tagName === "key") {
      captureTag = "key";
      captureText = "";
      continue;
    }

    if (pendingKey === null) continue;

    if (selfClosing && (tagName === "true" || tagName === "false")) {
      entries.set(pendingKey, tagName === "true");
      pendingKey = null;
    } else if (selfClosing && ["string", "data"].includes(tagName)) {
      entries.set(pendingKey, "");
      pendingKey = null;
    } else if (!closing && !selfClosing && ["string", "integer", "real", "date", "data"].includes(tagName)) {
      captureTag = tagName;
      captureText = "";
    }
  }

  if (!rootDictSeen) {
    throw new Error("Plist does not contain a top-level <dict>.");
  }

  return entries;
}

export function readPlistFileEntries(plistPath) {
  const buffer = readFileSync(plistPath);
  const xml = buffer.subarray(0, 6).toString("ascii") === "bplist" ? execFileSync("plutil", ["-convert", "xml1", "-o", "-", plistPath], { encoding: "utf8" }) : buffer.toString("utf8");
  return parsePlistTopLevelEntries(xml);
}

export function verifyMacosInfoPlist(tag, infoPlistPath, basePlistPath = null) {
  const { baseVersion } = parseMacosReleaseTag(tag);
  const entries = readPlistFileEntries(infoPlistPath);

  for (const key of VERSION_PLIST_KEYS) {
    const actual = entries.get(key);
    if (typeof actual !== "string" || actual.length === 0) {
      throw new Error(`Missing ${key} in ${infoPlistPath}.`);
    }
    if (actual !== baseVersion) {
      throw new Error(`Expected ${key} in ${infoPlistPath} to be ${baseVersion} for ${tag}, found ${actual}.`);
    }
  }

  if (basePlistPath) {
    const baseEntries = readPlistFileEntries(basePlistPath);
    for (const [key, expected] of baseEntries) {
      if (VERSION_PLIST_KEYS.has(key)) continue;
      if (!entries.has(key)) {
        throw new Error(`Merged ${infoPlistPath} is missing ${key} from ${basePlistPath}.`);
      }
      const actual = entries.get(key);
      if (typeof expected !== "object" && actual !== expected) {
        throw new Error(`Merged ${infoPlistPath} changed ${key} from ${JSON.stringify(expected)} to ${JSON.stringify(actual)}.`);
      }
    }
  }

  return {
    baseVersion,
    shortVersion: entries.get("CFBundleShortVersionString"),
    bundleVersion: entries.get("CFBundleVersion"),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === "--verify") {
      const [, tag, infoPlistPath, basePlistPath] = args;
      if (!tag || !infoPlistPath) {
        console.error("Usage: prepare-macos-plist-config.mjs --verify <release_tag> <Info.plist> [base_Info.plist]");
        process.exit(1);
      }
      const verified = verifyMacosInfoPlist(tag, infoPlistPath, basePlistPath || null);
      console.log(`Verified macOS Info.plist (${infoPlistPath}): CFBundleShortVersionString=${verified.shortVersion}, CFBundleVersion=${verified.bundleVersion}.`);
    } else {
      const [tag, configOutput, plistOutput] = args;
      if (!tag || !configOutput || !plistOutput) {
        console.error("Usage: prepare-macos-plist-config.mjs <release_tag> <config_output.json> <plist_output.plist>");
        process.exit(1);
      }
      const result = writeMacosPlistConfig(tag, configOutput, plistOutput);
      console.log(`Wrote ${configOutput}: ${JSON.stringify(result.config)}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
