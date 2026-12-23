/**
 * Calls `onSettled` with whether `value` rejected, and settles as it does, even when `onSettled` throws. A thenable is
 * adopted, so its `then` is called once.
 */
export function whenSettled<T>(value: PromiseLike<T>, onSettled: (isError: boolean) => void): Promise<T> {
  const notify = (isError: boolean) => {
    try {
      onSettled(isError);
    } catch {
      // The outcome belongs to the code that awaits `value`.
    }
  };
  return Promise.resolve(value).then(
    (result) => {
      notify(false);
      return result;
    },
    (error: unknown) => {
      notify(true);
      throw error;
    }
  );
}
