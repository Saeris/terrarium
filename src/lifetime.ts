/**
 * What Terrarium starts is let go once, by whichever of `close()`, `dispose()`, `using` or `await using` reaches it first.
 */

/** Work done once: every call gets the first call's promise, so closing twice, or `close()` and then the end of an `await using` scope, waits on one close. */
export const once = <T>(work: () => Promise<T>): (() => Promise<T>) => {
  let done: Promise<T> | undefined;

  // oxlint-disable-next-line typescript/promise-function-async -- the same promise each time, not one made for each call by an `async` function: a caller can tell it's the one close.
  return () => {
    done ??= work();

    return done;
  };
};

/** A function that undoes something, which the end of a `using` scope calls too. */
export const undoing = (undo: () => void): (() => void) & Disposable =>
  Object.assign(undo, { [Symbol.dispose]: undo });
