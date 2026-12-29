#!/usr/bin/env node
// 针对嵌入式桌面外壳（麒麟 / UOS + WebKitGTK 4.0）对 dist-kylin/index.html 做两件事：
//
// 1) 注入 ES2023 shim（toSorted/toReversed/toSpliced/with、Object/Map.groupBy、
//    Promise.withResolvers）。外壳用 WebContext，运行时 run_javascript 无法保证早于
//    页面脚本；内联经典脚本在 <head> 里会先于 vite 的 type=module 脚本执行，顺序确定。
// 2) 关掉「检测到 Safari 16.0，建议升级浏览器」降级横幅：外壳里的 WebKit 是随系统固定
//    的（麒麟/UOS 无法升级 WebKitGTK），这条提示只会误导用户；同时把
//    window.__DBX_EMBEDDED_SHELL__ 置为 true，供后续规则识别。
//
// 两步各自幂等；结构漂移时 fail-closed（拒绝静默跳过）。
// 用法：node scripts/kylin/inject-web-polyfill.mjs --dir dist-kylin
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const MARKER = "dbx-kylin-polyfill";
// 不要伪造 __TAURI_INTERNALS__：isTauriRuntime() 正是判断这个对象是否存在，
// 伪造会让整个应用走进 Tauri 分支（迁移向导、invoke 返回 undefined 等）。
const FLAG = "window.__DBX_EMBEDDED_SHELL__ = true;";
const BANNER_RULE_FROM =
  'const dismissedDegraded = report.tier === "degraded" && storage("localStorage", BANNER_KEY) === "1";';
const BANNER_RULE_TO =
  'const dismissedDegraded = report.tier === "degraded" && (window.__DBX_EMBEDDED_SHELL__ === true || storage("localStorage", BANNER_KEY) === "1");';

const COLLECTOR = `<script>/* DBX: 把页面与 console 错误留给外壳探针 */
(function () {
  if (window.__dbxSmoke) return;
  var state = { errors: [], rejections: [] };
  window.__dbxSmoke = state;
  window.addEventListener("error", function (event) {
    try { state.errors.push(String((event && event.message) || (event && event.target && event.target.tagName) || (event && event.type))); } catch (ignored) {}
  }, true);
  window.addEventListener("unhandledrejection", function (event) {
    try { state.rejections.push(String(event && event.reason && (event.reason.stack || event.reason.message) || event.reason)); } catch (ignored) {}
  });
  ["error", "warn"].forEach(function (level) {
    var original = console[level] ? console[level].bind(console) : function () {};
    console[level] = function () {
      try {
        var text = Array.prototype.map.call(arguments, function (arg) {
          try { return arg && arg.stack ? String(arg.stack) : String(arg); } catch (ignored) { return "?"; }
        }).join(" ");
        state.errors.push("console." + level + ": " + text.slice(0, 400));
      } catch (ignored) {}
      original.apply(null, arguments);
    };
  });
})();
</script>
`;

const POLYFILL = `<script id="${MARKER}">/* DBX: WebKitGTK 2.38 (JSC/Safari 16.0) ES2023 shims */
(function () {
  var define = function (target, name, fn) {
    if (typeof target[name] === "function") return;
    try {
      Object.defineProperty(target, name, { configurable: true, writable: true, value: fn });
    } catch (ignored) {
      target[name] = fn;
    }
  };
  define(Array.prototype, "toSorted", function (compare) {
    var copy = this.slice();
    copy.sort(compare);
    return copy;
  });
  define(Array.prototype, "toReversed", function () {
    return this.slice().reverse();
  });
  define(Array.prototype, "toSpliced", function (start, deleteCount) {
    var copy = this.slice();
    Array.prototype.splice.apply(copy, Array.prototype.slice.call(arguments));
    return copy;
  });
  define(Array.prototype, "with", function (index, value) {
    var copy = this.slice();
    var i = index < 0 ? copy.length + index : index;
    if (i < 0 || i >= copy.length) throw new RangeError("Invalid index");
    copy[i] = value;
    return copy;
  });
  var group = function (items, callback) {
    var result = {};
    var array = Array.prototype.slice.call(items);
    for (var i = 0; i < array.length; i++) {
      var key = callback(array[i], i);
      if (!Object.prototype.hasOwnProperty.call(result, key)) result[key] = [];
      result[key].push(array[i]);
    }
    return result;
  };
  if (typeof Object.groupBy !== "function") Object.groupBy = group;
  if (typeof Map.groupBy !== "function") {
    Map.groupBy = function (items, callback) {
      var result = new Map();
      var array = Array.prototype.slice.call(items);
      for (var i = 0; i < array.length; i++) {
        var key = callback(array[i], i);
        if (!result.has(key)) result.set(key, []);
        result.get(key).push(array[i]);
      }
      return result;
    };
  }
  if (typeof Promise.withResolvers !== "function") {
    Promise.withResolvers = function () {
      var deferred = {};
      deferred.promise = new Promise(function (resolve, reject) {
        deferred.resolve = resolve;
        deferred.reject = reject;
      });
      return deferred;
    };
  }
})();
</script>
`;

function parseArgs(argv) {
  const args = { dir: "dist-kylin" };
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--dir") args.dir = argv[++index];
    else if (argv[index] === "-h" || argv[index] === "--help") {
      console.log("usage: inject-web-polyfill.mjs [--dir dist-kylin]");
      process.exit(0);
    }
  }
  return args;
}

const { dir } = parseArgs(process.argv.slice(2));
const indexPath = path.join(dir, "index.html");
let html = await readFile(indexPath, "utf8");
const original = html;

// 1) 降级横幅
if (html.includes(BANNER_RULE_FROM)) {
  html = html.replace(BANNER_RULE_FROM, BANNER_RULE_TO);
} else if (!html.includes(BANNER_RULE_TO)) {
  console.error(`inject-web-polyfill: ${indexPath} 里找不到降级横幅判定，上游结构可能变了（fail-closed）`);
  process.exit(1);
}

// 2) 外壳标记 + shim（标记与 shim 独立幂等，避免只补其中一个）
const headMatch = html.match(/<head[^>]*>/i);
if (!headMatch) {
  console.error(`inject-web-polyfill: ${indexPath} 里找不到 <head>`);
  process.exit(1);
}
if (!html.includes(FLAG)) {
  const insertAt = headMatch.index + headMatch[0].length;
  html = `${html.slice(0, insertAt)}\n<script>${FLAG}</script>${html.slice(insertAt)}`;
}
if (!html.includes("window.__dbxSmoke = state")) {
  const head = html.match(/<head[^>]*>/i);
  const insertAt = head.index + head[0].length;
  html = `${html.slice(0, insertAt)}\n${COLLECTOR}${html.slice(insertAt)}`;
}
if (!html.includes(`id="${MARKER}"`)) {
  const head = html.match(/<head[^>]*>/i);
  const insertAt = head.index + head[0].length;
  html = `${html.slice(0, insertAt)}\n${POLYFILL}${html.slice(insertAt)}`;
}

if (html !== original) {
  await writeFile(indexPath, html);
}

// 校验：shim 必须排在所有 type=module 脚本之前
const polyfillAt = html.indexOf(`id="${MARKER}"`);
const firstModuleAt = html.search(/<script[^>]*type="module"/i);
if (polyfillAt === -1 || (firstModuleAt !== -1 && polyfillAt > firstModuleAt)) {
  console.error("inject-web-polyfill: shim 未注入或位置晚于 module 脚本，执行顺序无保证");
  process.exit(1);
}

console.log(
  html === original
    ? "inject-web-polyfill: 已是最新，跳过"
    : "inject-web-polyfill: 已注入 ES2023 shim 并关闭降级横幅",
);
