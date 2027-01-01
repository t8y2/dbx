// In place of vue in web-ai.js: modules that the AI code shares with the interface keep some
// state for it.
module.exports = { ref: (value) => ({ value }), shallowReactive: (value) => value, isProxy: () => false, toRaw: (value) => value };
