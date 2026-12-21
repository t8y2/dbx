// Create one picker per import surface so an abandoned request cannot
// cancel a file dialog owned by another component.
export function createBrowserFilePicker() {
  // WebKitGTK can collect a detached file input while the native picker is
  // still open. Keep it mounted until change/cancel. Older WebKit versions
  // can omit cancel, so retire any abandoned picker on the next attempt.
  let cancelImportPicker: (() => void) | undefined;

  function pick(accept: string, multiple = false): Promise<File[]> {
    cancelImportPicker?.();
    return new Promise((resolve, reject) => {
      const input = document.createElement("input");
      input.type = "file";
      input.hidden = true;
      input.accept = accept;
      input.multiple = multiple;
      const cleanup = () => {
        input.remove();
        if (cancelImportPicker === cancel) cancelImportPicker = undefined;
      };
      const cancel = () => {
        cleanup();
        resolve([]);
      };
      input.addEventListener("cancel", cancel, { once: true });
      input.onchange = () => {
        const files = Array.from(input.files ?? []);
        cleanup();
        resolve(files);
      };
      cancelImportPicker = cancel;
      try {
        document.body.appendChild(input);
        // Stay in the original user gesture, before any asynchronous imports.
        input.click();
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  return { pick, cancel: () => cancelImportPicker?.() };
}
