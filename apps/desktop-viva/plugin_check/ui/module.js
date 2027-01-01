import { word } from "./word.js";

// What is wrong is in the title, as the only thing the application looks at.
const wrong = [];
const check = (what, right) => right || wrong.push(what);
const refused = async (what, action) => {
  try {
    await action();
    wrong.push(what);
  } catch {}
};
const plugin = window.dbxPlugin;
const heard = new Promise((resolve) => plugin.onEvent((event) => event.method === "check/heard" && resolve(event.params)));

try {
  const context = await plugin.ready;
  check("the context", context?.workbenchId === "check");
  check("a script", window.scriptRan);
  check("a module", word === "a file beside it");
  check("a style sheet", getComputedStyle(document.getElementById("styled")).color === "rgb(1, 2, 3)");
  check("the theme", getComputedStyle(document.documentElement).getPropertyValue("--color-background") !== "");
  const said = { text: "“quoted” 中文  ", number: 7 };
  const answer = await plugin.request("backend.invoke", { method: "check/echo", params: said });
  check("the program", JSON.stringify(answer) === JSON.stringify(said));
  check("an event", (await heard).number === 7);

  // And what it must not be able to do.
  check("has an origin", self.origin === "null");
  await refused("has storage", () => localStorage.length);
  await refused("reaches the network", () => fetch("http://127.0.0.1:9/"));
  await refused("reads its files as data", () => fetch(location.href));
  await refused("reads outside of its files", () => plugin.request("ui.readAsset", { path: "../manifest.json" }));
  await refused("reads the clipboard", () => plugin.request("host.clipboardRead"));
  await refused("calls the core", () => plugin.request("plugins.uninstall", { id: "dbx.viva.check" }));
  check("opens a window", !window.open("https://example.com/"));
  location.href = "away.html"; // which would say so
  await new Promise((resolve) => setTimeout(resolve, 2000));
} catch (error) {
  wrong.push(`failed: ${error.message}`);
}
await plugin.request("host.setTitle", { title: `checked: ${wrong.join(", ") || "ok"}` });
