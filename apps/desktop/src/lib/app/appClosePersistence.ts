interface FinishAppCloseWithRequiredPersistOptions {
  persist: () => Promise<void>;
  beforeClose?: () => Promise<void | boolean>;
  close: () => Promise<void>;
  onPersistError: (error: unknown) => void;
}

export async function finishAppCloseWithRequiredPersist(options: FinishAppCloseWithRequiredPersistOptions): Promise<boolean> {
  try {
    await options.persist();
  } catch (error) {
    options.onPersistError(error);
    return false;
  }

  if ((await options.beforeClose?.()) === false) return false;
  await options.close();
  return true;
}
