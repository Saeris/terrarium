/**
 * Wait for every one of these, then fail with the first that failed, in the order they were given, or give what each gave. Unlike `Promise.all`, nothing is still under way when it fails: whatever started beside the failure has finished starting, so whoever stops the rest stops all of it, and which failure is reported doesn't depend on which happened first.
 */
export const together = async <T>(
  tasks: ReadonlyArray<Promise<T>>
): Promise<T[]> => {
  const settled = await Promise.allSettled(tasks);
  const failed = settled.find((result) => result.status === "rejected");

  if (failed) {
    throw failed.reason;
  }

  return settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : []
  );
};
