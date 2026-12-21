// Kylin V10 ships JSC 2.38. Only adapt the known inline Terminal UI in
// memory. Keep the signed package, sandbox flags, CSP and SDK unchanged.
(function () {
  try {
    new RegExp("(?<=a)b");
    return;
  } catch (_) {}

  const proto = HTMLIFrameElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "srcdoc");
  if (!descriptor || !descriptor.set || !descriptor.configurable) return;

  // Preserve adjacent newline entities and skip those escaped by an odd
  // number of backslashes. The formatter consumes this via matchAll.
  function* newlineMatches(text) {
    const entities = /\\*(?:&NewLine;|&#0*10;|&#[Xx]0*[Aa];)/g;
    for (const match of text.matchAll(entities)) {
      if (match[0].indexOf("&") % 2 === 0) yield match;
    }
  }

  function splitWords(text) {
    const parts = [];
    let start = 0;
    for (let i = 1; i < text.length - 1; i++) {
      if (text[i] === " " && text[i - 1] !== " " && text[i + 1] !== " ") {
        parts.push(text.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(text.slice(start));
    return parts;
  }

  // Keep xterm's measuring span in layout but out of the visible text.
  const styles = `<style>
    .xterm-char-measure-element { position: absolute; visibility: hidden; }
    .terminal-host:has(~ .terminal-prompt-hints) { margin-bottom: 32px; }
    .terminal-prompt-hints { left: 8px !important; top: auto !important; bottom: 3px !important; }
  </style>`;

  function adapt(html) {
    if (typeof html !== "string" || !html.includes("<title>Terminal</title>") ||
        !html.includes("window.dbxPlugin = Object.freeze(")) return html;
    const start = html.indexOf('<script type="module">');
    const end = html.indexOf("</script>", start);
    if (start < 0 || end < 0) return html;
    const original = html.slice(start, end);
    let code = original;
    // The markdown autolinker already checks the character before the
    // address in its match callback. Preserve its two capture groups.
    code = code.replace(String.raw`/(?<=^|\s|\p{P}|\p{S})([-.\w+]+)@`, String.raw`/([-.\w+]+)@`)
      .replace(String.raw`/(?<!\\)(?:\\\\)*(?:&NewLine;|&#0*10;|&#[Xx]0*[Aa];)/g`,
               `({[Symbol.matchAll]:${newlineMatches}})`)
      .replace(".split(/(?<!^| ) (?! |$)/)", `.split({[Symbol.split]:${splitWords}})`);
    // PDF.js has three static blocks. Match only their known boundaries,
    // leaving CSS, strings and unrelated classes alone.
    code = code.replace(/static\{([^{};]*?\.workerSrc\|\|=[\s\S]{1,900}?return this\.create\(\w+\)\})\}constructor\(/,
      "static #dbxInit=(()=>{$1})();constructor(")
      .replace(/static\{(for\(let [^{}]+?this\._checkDisablePreferences=[^{}]+?)\}static get\(/,
        "static #dbxInit=(()=>{$1})();static get(")
      .replace(/static\{(typeof window[^{}]+?this\.initializeFromPort\(self\))\}static setup\(/,
        "static #dbxInit=(()=>{$1})();static setup(");
    if (code === original) return html;
    return html.slice(0, start) + styles + code + html.slice(end);
  }
  Object.defineProperty(proto, "srcdoc", {
    ...descriptor,
    set(value) { descriptor.set.call(this, adapt(value)); },
  });
})();
