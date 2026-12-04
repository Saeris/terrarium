import { rename, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

/** A save waiting for the one before it to finish: every save of the file asked for meanwhile joins it, and it writes what the last of them asks for. */
interface Waiting {
  contents: () => string;
  saved: Promise<void>;
}

/** Each file's save waiting its turn, if there is one. */
const waiting = new Map<string, Waiting>();
/** Each file's last save asked for, under way or waiting. */
const latest = new Map<string, Promise<void>>();

/** What Windows says of a rename while another process has one of its files open, as a virus scanner or the search indexer does for a moment after a file is written. */
const HELD = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Rename a file over another, trying again for a little over a second while Windows says one of them is held. Saves of one file never overlap, so nothing in Terrarium holds them: this is for whatever outside it opens a file just written, which `graceful-fs` retries Windows renames for too. It's not a way to let saves overlap; anything else, or a hold that lasts, still fails.
 */
const renameOver = async (from: string, to: string): Promise<void> => {
  for (let wait = 10; ; wait *= 2) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each attempt waits for the one before it to have failed.
      await rename(from, to);

      return;
    } catch (error) {
      const code =
        error instanceof Error && "code" in error ? error.code : undefined;

      if (
        process.platform !== "win32" ||
        !HELD.has(String(code)) ||
        wait > 640
      ) {
        throw error;
      }
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- see above.
    await sleep(wait);
  }
};

/** A save's write, once the save before it has finished. */
const write = async (
  file: string,
  before: Promise<void> | undefined,
  turn: Waiting
): Promise<void> => {
  try {
    await before;
  } catch {
    // A save that failed was for its own callers to hear: this one writes regardless.
  }

  waiting.delete(file);

  try {
    await writeFile(`${file}.tmp`, turn.contents());
    await renameOver(`${file}.tmp`, file);
  } finally {
    // A save asked for since waits for this one, so with none waiting this was the last.
    if (!waiting.has(file)) {
      latest.delete(file);
    }
  }
};

/**
 * Replace a file with what `contents` gives, written whole beside it and renamed into place, so the file is always a whole state. Saves of one file take turns: a save asked for while another is under way waits for it, and every save asked for meanwhile shares that one write, which calls `contents` once its turn comes, so the file ends with every change, and a burst of changes costs at most two writes rather than one each. Each caller hears whether the write carrying its change failed.
 */
export const replaceFile = async (
  file: string,
  contents: () => string
): Promise<void> => {
  const joined = waiting.get(file);

  if (joined) {
    joined.contents = contents;

    return joined.saved;
  }

  const turn: Waiting = { contents, saved: Promise.resolve() };

  turn.saved = write(file, latest.get(file), turn);
  waiting.set(file, turn);
  latest.set(file, turn.saved);

  return turn.saved;
};
