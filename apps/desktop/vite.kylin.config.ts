import { mergeConfig, type ConfigEnv, type UserConfig } from "vite";
import base from "./vite.config";

/**
 * Kylin V10 (麒麟 V10) ships WebKitGTK 4.0. Its JavaScriptCore is JSC 2.38,
 * i.e. the engine that roughly corresponds to iOS/Safari 16.0 — NOT to the
 * Safari version of the same year the app ships on macOS.
 *
 * Why exactly `es2020` + `safari15.4`:
 *
 * - `safari15.4` is the newest esbuild/SWC target whose promised feature set
 *   JSC 2.38 still parses without white-screening the page. Anything newer
 *   lets the emitter keep syntax that JSC 2.38 rejects at PARSE time, and a
 *   parse error in a module chunk kills the whole boot, not just one feature:
 *   `class X { static { … } }` (static blocks, Safari 16.4+), regex
 *   lookbehind `(?<=`/`(?<!` (Safari 16.4+), `toSorted/toReversed/toSpliced/
 *   with`, `Object.groupBy/Map.groupBy` and `Promise.withResolvers` all have
 *   to be lowered or avoided, because they are used from the app shell.
 * - `es2020` keeps the runtime surface conservative for the same engine:
 *   optional chaining / nullish coalescing are fine, but anything newer that
 *   the bundler would otherwise pass through (`||=`, class fields) gets
 *   down-levelled, so a missed polyfill is a runtime TypeError instead of a
 *   SyntaxError.
 * - `cssTarget: "safari15.4"` pins CSS lowering to the same engine. It
 *   deliberately does NOT make the CSS safe on its own: color-mix(),
 *   MQ4 range syntax and oklch() are left untouched by the bundler. Those are
 *   handled as an explicit post-build pass by
 *   `scripts/kylin/patch-web-assets.mjs` and gated by
 *   `scripts/kylin/verify-web-compat.mjs`, which is why the output goes to a
 *   separate `dist-kylin` rather than overwriting the normal `dist`.
 *
 * Everything else (plugins, aliases, proxy, chunking, base path) has to stay
 * byte-identical to the main build, so this file owns exactly the four
 * `build` overrides below and merges them onto the resolved main config.
 */
const KYLIN_BUILD_ENV: ConfigEnv = { command: "build", mode: "production" };

const kylinBuildOverrides: UserConfig = {
  build: {
    target: ["es2020", "safari15.4"],
    cssTarget: "safari15.4",
    outDir: "../../dist-kylin",
    emptyOutDir: true,
  },
};

/** `vite.config.ts` exports `defineConfig(async () => ({ … }))`, i.e. a function. */
async function resolveBaseConfig(): Promise<UserConfig> {
  if (typeof base === "function") {
    return await (base as (env: ConfigEnv) => UserConfig | Promise<UserConfig>)(KYLIN_BUILD_ENV);
  }
  return base as UserConfig;
}

export default async function kylinConfig(): Promise<UserConfig> {
  return mergeConfig(await resolveBaseConfig(), kylinBuildOverrides);
}
