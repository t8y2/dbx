// QuickJS has no timers, which some modules take for granted as they are loaded.
const scope = globalThis as unknown as Record<string, unknown>;
scope.setTimeout ??= () => 0;
scope.clearTimeout ??= () => {};
