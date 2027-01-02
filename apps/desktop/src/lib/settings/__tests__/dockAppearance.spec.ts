import { createPinia, setActivePinia } from "pinia";
import * as api from "@/lib/backend/api";
import { DEFAULT_DESKTOP_SETTINGS, useSettingsStore } from "@/stores/settingsStore";
import { ref, nextTick } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { followDockAppearance } from "../dockAppearance";

afterEach(() => {
  vi.useRealTimers();
});

it("subscribes only while enabled, reacts immediately and performs no periodic reads", async () => {
  vi.useFakeTimers();
  const enabled = ref(false);
  const read = vi.fn().mockResolvedValue(true);
  let icon: "default" | "black" = "default";
  const set = vi.fn(async (value: "default" | "black") => {
    icon = value;
  });
  const remove = vi.fn();
  let notify!: () => void;
  const listen = vi.fn(async (refresh: () => void) => {
    notify = refresh;
    return remove;
  });
  const stop = followDockAppearance(
    () => enabled.value,
    read,
    () => icon,
    set,
    listen,
  );
  expect(listen).not.toHaveBeenCalled();
  enabled.value = true;
  await nextTick();
  await vi.advanceTimersByTimeAsync(0);
  expect(set).toHaveBeenCalledExactlyOnceWith("black");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledOnce();
  notify();
  await vi.advanceTimersByTimeAsync(0);
  expect(set).toHaveBeenCalledOnce();
  read.mockResolvedValue(false);
  notify();
  await vi.advanceTimersByTimeAsync(0);
  expect(set).toHaveBeenLastCalledWith("default");
  enabled.value = false;
  await nextTick();
  expect(remove).toHaveBeenCalledOnce();
  notify();
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(3);
  stop();
});

it("removes a listener whose registration completes after the watcher stops", async () => {
  const remove = vi.fn();
  const read = vi.fn();
  const stop = followDockAppearance(
    () => true,
    read,
    () => "default",
    async () => {},
    async () => remove,
  );
  stop();
  await nextTick();
  expect(remove).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
});

it("reconciles an icon restored from another device without restarting the listener or watching its own writes", async () => {
  vi.useFakeTimers();
  const enabled = ref(true);
  const desktop = ref<{ icon_theme: "default" | "black" }>({ icon_theme: "black" });
  const read = vi.fn().mockResolvedValue(true);
  const listen = vi.fn().mockResolvedValue(vi.fn());
  const set = vi.fn(async (icon_theme: "default" | "black") => {
    desktop.value = { icon_theme };
  });
  const stop = followDockAppearance(
    () => enabled.value,
    read,
    () => desktop.value.icon_theme,
    set,
    listen,
  );
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(set).not.toHaveBeenCalled();
    // A restored desktop snapshot can change the icon while follow mode stays on.
    desktop.value = { icon_theme: "default" };
    await vi.advanceTimersByTimeAsync(0);
    expect(set).toHaveBeenCalledExactlyOnceWith("black");
    expect(desktop.value.icon_theme).toBe("black");
    expect(listen).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(2);
    enabled.value = false;
    desktop.value = { icon_theme: "default" };
    await vi.advanceTimersByTimeAsync(0);
    expect(desktop.value.icon_theme).toBe("default");
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    stop();
  }
});

it("rechecks an external change during a save but does not retry a failed save on rollback", async () => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const icon = ref<"default" | "black">("default");
  const read = vi.fn().mockResolvedValue(true);
  let finish!: () => void;
  const set = vi.fn(async (value: "default" | "black") => {
    const previous = icon.value;
    icon.value = value;
    if (set.mock.calls.length === 1) {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    } else if (set.mock.calls.length === 2) {
      await nextTick();
      icon.value = previous;
      throw new Error("save failed");
    }
  });
  const stop = followDockAppearance(
    () => true,
    read,
    () => icon.value,
    set,
    async () => vi.fn(),
  );
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(icon.value).toBe("black");
    icon.value = "default";
    expect(read).toHaveBeenCalledOnce();
    finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenCalledTimes(2);
    expect(icon.value).toBe("default");
    expect(log).toHaveBeenCalledOnce();
  } finally {
    stop();
    log.mockRestore();
  }
});

it.each([true, false])("ignores stale native reads after a newer notification or teardown (stop %s)", async (teardown) => {
  vi.useFakeTimers();
  const set = vi.fn(async () => {});
  let notify!: () => void;
  let finish!: (dark: boolean) => void;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(false);
  const stop = followDockAppearance(
    () => true,
    read,
    () => "default",
    set,
    async (refresh) => {
      notify = refresh;
      return vi.fn();
    },
  );
  await nextTick();
  if (teardown) stop();
  else {
    notify();
    notify();
  }
  finish(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(teardown ? 1 : 2);
  expect(set).not.toHaveBeenCalled();
  stop();
});

it("retries a failed subscription without polling after it succeeds", async () => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const remove = vi.fn();
  const listen = vi.fn().mockRejectedValueOnce(new Error("startup")).mockResolvedValue(remove);
  const read = vi.fn().mockResolvedValue(false);
  const stop = followDockAppearance(
    () => true,
    read,
    () => "default",
    vi.fn(),
    listen,
  );
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listen).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    log.mockRestore();
  }
  expect(remove).toHaveBeenCalledOnce();
});

it("does not overwrite desktop preferences with defaults when their first load fails", async () => {
  setActivePinia(createPinia());
  const store = useSettingsStore();
  const load = vi
    .spyOn(api, "loadDesktopSettings")
    .mockRejectedValueOnce(new Error("startup"))
    .mockResolvedValue({ ...DEFAULT_DESKTOP_SETTINGS, show_tray_icon: false });
  const save = vi.spyOn(api, "saveDesktopSettings").mockResolvedValue(undefined);
  vi.useFakeTimers();
  const stop = followDockAppearance(
    () => store.isDesktopSettingsLoaded,
    async () => true,
    () => store.desktopSettings.icon_theme,
    (icon_theme) => store.updateDesktopSettings({ icon_theme }),
    async () => vi.fn(),
  );
  try {
    await store.initDesktopSettings();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).not.toHaveBeenCalled();
    await store.initDesktopSettings();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ icon_theme: "black", show_tray_icon: false }));
  } finally {
    stop();
    load.mockRestore();
    save.mockRestore();
  }
});
