import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as v from "valibot";

/** The mode of a file only this user may read, as one that holds keys, passwords or what was signed in with has to be. Windows has no such modes, and takes this for an ordinary file: who may read it there is its directory's access list's to say. */
export const PRIVATE_FILE = 0o600;

/** What Terrarium itself keeps at the top of a state directory. */
const STATE_FILES = [
  "terrarium.json",
  "plc.json",
  "proxy.json",
  "apps.json",
  "events.jsonl",
  "jetstream.jsonl"
];

/** Make a file or directory that may be there this user's alone. One that's another user's, as in a volume mounted into a container, can't be, and is used all the same, once that's been said. */
export const makePrivate = async (
  path: string,
  mode = PRIVATE_FILE
): Promise<void> => {
  try {
    await chmod(path, mode);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }

    console.error(
      `Terrarium couldn't keep ${path} from this machine's other users, who may be able to read the sandbox's keys and passwords: ${String(error)}`
    );
  }
};

/** Make a sandbox's state directory, or open one there already, readable by this user alone. That covers everything in it, what the engines write included: nobody else can reach a file inside, whatever its own mode. Terrarium's own files are private themselves too, for when they're copied out, those an older version left readable among them. */
export const openStateDirectory = async (dir: string): Promise<void> => {
  await mkdir(dir, { recursive: true });
  await makePrivate(dir, 0o700);
  await Promise.all(
    STATE_FILES.flatMap((name) => [name, `${name}.tmp`]).map(async (name) =>
      makePrivate(join(dir, name))
    )
  );
};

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
export const HELD = new Set(["EPERM", "EACCES", "EBUSY"]);

/** What went wrong, as the system names it: `ENOENT`. */
export const codeOf = (error: unknown): unknown =>
  error instanceof Error && "code" in error ? error.code : undefined;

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
      if (
        process.platform !== "win32" ||
        !HELD.has(String(codeOf(error))) ||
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
    await writeFile(`${file}.tmp`, turn.contents(), { mode: PRIVATE_FILE });
    await renameOver(`${file}.tmp`, file);
  } finally {
    // A save asked for since waits for this one, so with none waiting this was the last.
    if (!waiting.has(file)) {
      latest.delete(file);
    }
  }
};

/**
 * Replace a file with what `contents` gives, readable by this user alone, written whole beside it and renamed into place, so the file is always a whole state. Saves of one file take turns: a save asked for while another is under way waits for it, and every save asked for meanwhile shares that one write, which calls `contents` once its turn comes, so the file ends with every change, and a burst of changes costs at most two writes rather than one each. Each caller hears whether the write carrying its change failed.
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

/**
 * The JSON a state file holds, or nothing when there's no such file, which is the only thing that means there's no state. One that's there and can't be read, held by a virus scanner or written by another user, or that isn't JSON, is an error naming it: taken for none, the sandbox would start empty, and its next save would write over whatever is there.
 */
export const readJson = async (file: string): Promise<unknown> => {
  let text: string;

  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (codeOf(error) === "ENOENT") {
      return undefined;
    }

    throw new Error(
      `Terrarium can't read ${file}, which has what it kept: ${String(error)}. It won't start without it, since it would write over it.`,
      { cause: error }
    );
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${file} isn't whole, so Terrarium can't read what it kept there: ${String(error)}. Put back a good copy, or delete its directory to start again.`,
      { cause: error }
    );
  }
};

/** What `readJson` read from `file`, as `schema` has it, or an error naming the file and what's wrong in it. */
export const checked = <T>(
  file: string,
  schema: v.GenericSchema<unknown, T>,
  json: unknown
): T => {
  const parsed = v.safeParse(schema, json);

  if (!parsed.success) {
    throw new Error(
      `${file} isn't as Terrarium writes it. Put back a good copy, or delete its directory to start again:\n${v.summarize(parsed.issues)}`
    );
  }

  return parsed.output;
};
