/**
 * Calls `onSettled` with whether `value` rejected, and settles as it does. A thenable is adopted, so its `then` is
 * called once. `onSettled` must not throw: its error would replace the outcome.
 */
export function whenSettled<T>(value: PromiseLike<T>, onSettled: (isError: boolean) => void): Promise<T> {
  return Promise.resolve(value).then(
    (result) => {
      onSettled(false);
      return result;
    },
    (error: unknown) => {
      onSettled(true);
      throw error;
    }
  );
}
