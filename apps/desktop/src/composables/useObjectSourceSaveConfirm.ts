import { onBeforeUnmount, shallowRef } from "vue";

interface SourcePreview {
  objectLabel: string;
  objectType: string;
  beforeText: string;
  afterText: string;
}

export function useObjectSourceSaveConfirm() {
  const preview = shallowRef<SourcePreview>();
  let pending: ((confirmed: boolean) => void) | undefined;

  function resolve(confirmed: boolean) {
    const finish = pending;
    pending = undefined;
    preview.value = undefined;
    finish?.(confirmed);
  }

  function request(input: SourcePreview) {
    resolve(false);
    preview.value = input;
    return new Promise<boolean>((finish) => {
      pending = finish;
    });
  }

  onBeforeUnmount(() => resolve(false));
  return { preview, request, resolve };
}
