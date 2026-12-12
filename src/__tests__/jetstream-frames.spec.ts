import * as CBOR from "@atcute/cbor";
import { writeCarStream } from "@atcute/car";
import * as CID from "@atcute/cid";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vite-plus/test";
import { createJetstream, type Jetstream } from "../jetstream";
import { accept } from "../jetstream-socket";

/**
 * What a client is sent is the contract: a client written against Bluesky's Jetstream parses these bytes, and a fault in them is a fault in every app tested against the sandbox. Jetstream serialises an event once for all its subscribers on a protocol, keeps its replay window by trimming in batches, and leaves what it holds back while paused out of a replay without searching for it; none of that may change a byte a client is sent, or which events a client is sent.
 */

const NOTE = "dev.terrarium.test.note";
const V1 = "/subscribe";
const V2 = "/xrpc/network.bsky.jetstream.subscribeEvents";

const frame = (type: string, body: unknown): Uint8Array =>
  new Uint8Array([...CBOR.encode({ op: 1, t: type }), ...CBOR.encode(body)]);

/** A host's firehose frames: a commit creating a record and one deleting it, an identity with a handle and one without, an account with a status and one without. */
const firehose = async (): Promise<Uint8Array[]> => {
  const record = {
    $type: NOTE,
    text: "hello",
    createdAt: "2026-12-06T00:00:00.000Z",
    tags: ["a", "b"]
  };
  const block = CBOR.encode(record);
  const cid = await CID.create(CID.CODEC_DCBOR, block);
  const blocks = CBOR.toBytes(
    new Uint8Array(
      Buffer.concat(
        await Array.fromAsync(
          writeCarStream(
            [CID.toCidLink(cid)],
            [{ cid: cid.bytes, data: block }]
          )
        )
      )
    )
  );
  const time = "2026-12-06T00:00:00.000Z";

  return [
    frame("#commit", {
      repo: "did:plc:alice",
      rev: "3k1",
      seq: 1,
      time: "",
      blocks,
      ops: [{ action: "create", path: `${NOTE}/3k1`, cid: CID.toCidLink(cid) }]
    }),
    frame("#commit", {
      repo: "did:plc:alice",
      rev: "3k2",
      seq: 2,
      time: "",
      blocks,
      ops: [{ action: "delete", path: `${NOTE}/3k1`, cid: null }]
    }),
    frame("#identity", {
      did: "did:plc:alice",
      handle: "alice.test",
      seq: 3,
      time
    }),
    frame("#identity", { did: "did:plc:bob", seq: 4, time }),
    frame("#account", {
      did: "did:plc:alice",
      active: false,
      status: "deactivated",
      seq: 5,
      time
    }),
    frame("#account", { did: "did:plc:bob", active: true, seq: 6, time })
  ];
};

/** The frames each protocol sent for `firehose()` at 2026-12-06T00:00:00Z before Jetstream serialised once per event: these exact bytes. */
const SENT = {
  [V1]: [
    '{"did":"did:plc:alice","time_us":1796515200000000,"kind":"commit","commit":{"rev":"3k1","operation":"create","collection":"dev.terrarium.test.note","rkey":"3k1","record":{"tags":["a","b"],"text":"hello","$type":"dev.terrarium.test.note","createdAt":"2026-12-06T00:00:00.000Z"},"cid":"bafyreigen3l6qk4pfszrohbov3pqwrahpnt2kbrdxlv2y6xhi6rf6mkpve"}}',
    '{"did":"did:plc:alice","time_us":1796515200000001,"kind":"commit","commit":{"rev":"3k2","operation":"delete","collection":"dev.terrarium.test.note","rkey":"3k1"}}',
    '{"did":"did:plc:alice","time_us":1796515200000002,"kind":"identity","identity":{"did":"did:plc:alice","handle":"alice.test","seq":3,"time":"2026-12-06T00:00:00.000Z"}}',
    '{"did":"did:plc:bob","time_us":1796515200000003,"kind":"identity","identity":{"did":"did:plc:bob","seq":4,"time":"2026-12-06T00:00:00.000Z"}}',
    '{"did":"did:plc:alice","time_us":1796515200000004,"kind":"account","account":{"did":"did:plc:alice","active":false,"status":"deactivated","seq":5,"time":"2026-12-06T00:00:00.000Z"}}',
    '{"did":"did:plc:bob","time_us":1796515200000005,"kind":"account","account":{"did":"did:plc:bob","active":true,"seq":6,"time":"2026-12-06T00:00:00.000Z"}}'
  ],
  [V2]: [
    '{"$type":"message","payload":{"$type":"network.bsky.jetstream.subscribeEvents#commit","seq":1,"did":"did:plc:alice","time":"2026-12-06T00:00:00.000000Z","witnessedAt":"2026-12-06T00:00:00.000000Z","rev":"3k1","operation":"create","collection":"dev.terrarium.test.note","rkey":"3k1","record":{"tags":["a","b"],"text":"hello","$type":"dev.terrarium.test.note","createdAt":"2026-12-06T00:00:00.000Z"},"cid":"bafyreigen3l6qk4pfszrohbov3pqwrahpnt2kbrdxlv2y6xhi6rf6mkpve"}}',
    '{"$type":"message","payload":{"$type":"network.bsky.jetstream.subscribeEvents#commit","seq":2,"did":"did:plc:alice","time":"2026-12-06T00:00:00.000001Z","witnessedAt":"2026-12-06T00:00:00.000001Z","rev":"3k2","operation":"delete","collection":"dev.terrarium.test.note","rkey":"3k1"}}',
    '{"$type":"message","payload":{"$type":"network.bsky.jetstream.subscribeEvents#identity","seq":3,"did":"did:plc:alice","time":"2026-12-06T00:00:00.000002Z","witnessedAt":"2026-12-06T00:00:00.000002Z","identity":{"did":"did:plc:alice","handle":"alice.test","seq":3,"time":"2026-12-06T00:00:00.000Z"}}}',
    '{"$type":"message","payload":{"$type":"network.bsky.jetstream.subscribeEvents#identity","seq":4,"did":"did:plc:bob","time":"2026-12-06T00:00:00.000003Z","witnessedAt":"2026-12-06T00:00:00.000003Z","identity":{"did":"did:plc:bob","seq":4,"time":"2026-12-06T00:00:00.000Z"}}}',
    '{"$type":"message","payload":{"$type":"network.bsky.jetstream.subscribeEvents#account","seq":5,"did":"did:plc:alice","time":"2026-12-06T00:00:00.000004Z","witnessedAt":"2026-12-06T00:00:00.000004Z","account":{"did":"did:plc:alice","active":false,"status":"deactivated","seq":5,"time":"2026-12-06T00:00:00.000Z"}}}',
    '{"$type":"message","payload":{"$type":"network.bsky.jetstream.subscribeEvents#account","seq":6,"did":"did:plc:bob","time":"2026-12-06T00:00:00.000005Z","witnessedAt":"2026-12-06T00:00:00.000005Z","account":{"did":"did:plc:bob","active":true,"seq":6,"time":"2026-12-06T00:00:00.000Z"}}}'
  ]
};

/** A client on `path`, and every frame it's sent. */
const client = (jetstream: Jetstream, path: string): string[] => {
  const sent: string[] = [];

  accept(jetstream, new URL(`wss://jetstream2.us-east.bsky.network${path}`), {
    send(text) {
      sent.push(text);
    },
    close() {
      // Never closed here.
    }
  });

  return sent;
};

/** An identity frame for `did:plc:alice`, numbered. */
const identity = (seq: number): Uint8Array =>
  frame("#identity", { did: "did:plc:alice", seq, time: "" });

/** The seq of each v2 frame a client was sent. */
const seqs = (sent: readonly string[]): unknown[] =>
  sent.map((text) => JSON.parse(text).payload.seq);

describe("what Jetstream sends a client", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("is the same bytes on each protocol, to every subscriber, live and replayed", async () => {
    const jetstream = createJetstream();
    const v1 = [client(jetstream, V1), client(jetstream, V1)];
    const notes = client(jetstream, `${V1}?wantedCollections=${NOTE}`);
    const v2 = [client(jetstream, V2), client(jetstream, V2)];
    const identities = client(jetstream, `${V2}?kinds=identity`);

    for (const each of await firehose()) {
      jetstream.ingest(each);
    }

    expect(v1).toEqual([SENT[V1], SENT[V1]]);
    // Identity and account events pass every collection filter.
    expect(notes).toEqual(SENT[V1]);
    expect(v2).toEqual([SENT[V2], SENT[V2]]);
    expect(identities).toEqual(SENT[V2].slice(2, 4));
    expect(client(jetstream, `${V1}?cursor=0`)).toEqual(SENT[V1]);
    expect(client(jetstream, `${V2}?cursor=1`)).toEqual(SENT[V2]);
  });

  it("replays only what it has delivered while it's paused, then sends what it held on resuming, each once and in order", () => {
    const jetstream = createJetstream();

    jetstream.ingest(identity(1));
    jetstream.ingest(identity(2));
    jetstream.pause();
    jetstream.ingest(identity(3));
    jetstream.ingest(identity(4));

    const resumed = client(jetstream, `${V2}?cursor=1`);

    expect(seqs(resumed)).toEqual([1, 2]);
    jetstream.resume();
    expect(seqs(resumed)).toEqual([1, 2, 3, 4]);
  });

  // Kept in batches, it holds more than 10,000 for a while: a client mustn't be able to tell.
  it("replays exactly the last 10,000 events, however many it has heard", () => {
    const jetstream = createJetstream();

    for (let seq = 1; seq <= 10_250; seq += 1) {
      jetstream.ingest(identity(seq));
    }

    const replayed = client(jetstream, `${V1}?cursor=0`);

    expect(jetstream.history).toMatchObject({ floor: 251, next: 10_251 });
    expect(jetstream.seqAt(0)).toBe(251);
    expect(replayed).toHaveLength(10_000);
    expect(JSON.parse(replayed[0] ?? "")).toMatchObject({
      identity: { seq: 251 }
    });
    expect(client(jetstream, `${V2}?cursor=250`)).toEqual([]);
  });
});
