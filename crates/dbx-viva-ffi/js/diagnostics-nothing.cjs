// In place of vue and of the shell of MongoDB for web-diagnostics.js: what the sources
// around the diagnostics make of them as they are loaded is never looked at.
const nothing = new Proxy(function () {}, {
  get: (_, name) => (name === Symbol.toPrimitive ? () => "" : nothing),
  apply: () => nothing,
  construct: () => nothing,
});
// Every name is inherited, which is what esbuild's copy of a module keeps.
module.exports = Object.create(new Proxy({}, { get: (_, name) => (name === "__esModule" ? undefined : nothing) }));
