import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as CBOR from "@atcute/cbor";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createJetstream, type JetstreamEvent } from "../jetstream";
import { createTerrarium } from "../terrarium";

/**
 * Jetstream's file is how a client's cursor still means something after a restart, and it's written for every event. Trimmed only as it was opened, one runaway test could fill the disk of a machine that's used again. So it has to stay bounded as the sandbox runs, and what trimming it keeps has to be what a client could have replayed.
 */

/** How many events Jetstream keeps, and the most lines its file may have: twice that, and the line it starts with. */
const RETAIN = 10_000;
const MOST = RETAIN * 2 + 1;

const DID = "did:plc:ewvi7nxzyoun6zhxrhs64oiz";
const TIME = "2026-12-22T00:00:00.000Z";

/** An `#account` frame, as a host's firehose sends one. */
const frame = (seq: number): Uint8Array => {
  const parts = [
    CBOR.encode({ op: 1, t: "#account" }),
    CBOR.encode({
      seq,
      did: DID,
      time: TIME,
      active: true
    })
  ];

  return Buffer.concat(parts);
};

describe("jetstream's file", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "terrarium-jetstream-file-"));
    file = join(dir, "jetstream.jsonl");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("stays bounded as events are published, and a restart replays the last 10,000 with the cursors they had", async () => {
    // As full as a restart leaves it, since each event is a write of its own and a run that fills it from nothing is minutes of them on a busy machine.
    const start = Date.now() * 1000 - RETAIN;
    const seen = Array.from(
      { length: RETAIN },
      (_, at): { seq: number; event: JetstreamEvent } => ({
        seq: at + 1,
        event: {
          did: DID,
          time_us: start + at,
          kind: "account",
          account: { did: DID, active: true, seq: at, time: TIME }
        }
      })
    );

    await writeFile(
      file,
      [{ since: start }, ...seen]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join("")
    );

    const keep = (event: JetstreamEvent, seq: number): void => {
      seen.push({ seq, event });
    };
    let history: unknown;

    {
      using jetstream = createJetstream(file);

      jetstream.subscribe({ wantedDids: [], wantedCollections: [] }, keep);

      for (let at = 1; at <= RETAIN + 500; at++) {
        jetstream.ingest(frame(at));
      }

      history = jetstream.history;
    }

    const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);

    // Cut back to what's kept once it was twice that, then added to again.
    expect(lines.length).toBeLessThanOrEqual(MOST);
    expect(lines.length).toBeGreaterThan(RETAIN);

    using again = createJetstream(file);
    const replayed: typeof seen = [];

    // Nothing before the oldest it kept is vouched for, before the restart and after.
    expect(again.history).toEqual(history);
    again.subscribe(
      { wantedDids: [], wantedCollections: [], cursor: 0 },
      (event, seq) => {
        replayed.push({ seq, event });
      }
    );
    expect(replayed).toHaveLength(RETAIN);
    expect(replayed).toEqual(seen.slice(-RETAIN));
  }, 60_000);

  // A host that wouldn't stop goes on sending, and by then the directory may have been removed, or be another sandbox's.
  it("is written as the sandbox stops, and never once it's disposed", async () => {
    const terrarium = await createTerrarium({ dir });
    const { jetstream } = terrarium;

    // What a host sent as it was stopped was still in its history before.
    jetstream.close();
    jetstream.ingest(frame(1));
    await terrarium.dispose();

    const kept = await readFile(file, "utf8");

    expect(kept.split("\n").filter(Boolean)).toHaveLength(2);
    jetstream.ingest(frame(2));
    await expect(readFile(file, "utf8")).resolves.toBe(kept);
    await rm(dir, { recursive: true, maxRetries: 5 });
    expect(() => {
      jetstream.ingest(frame(3));
    }).not.toThrow();
    expect(jetstream.history.next).toBe(4);
  });
});
