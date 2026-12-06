import { createSocket, type RemoteInfo } from "node:dgram";
import * as v from "valibot";
import { observe } from "./events";
import type { Terrarium } from "./terrarium";

/**
 * The sandbox's DNS server, over UDP, for a server that asks DNS itself rather than over HTTPS: the reference group host looks up a lexicon's `_lexicon` TXT record at the servers its `DNS_SERVERS` names. It answers what the sandbox answers over DNS-over-HTTPS, a handle's `_atproto` and a domain's `_lexicon` TXT records, from the same records, by asking the sandbox that very lookup, and refuses everything else, as the group host's proxy refuses a DNS-over-HTTPS lookup the sandbox doesn't own: nothing it's asked reaches the real DNS.
 */

export interface DnsServerOptions {
  /** The address to listen on: this machine's loopback, or Windows' address on the WSL network for a server in WSL. */
  readonly host: string;
  /** The port to listen on, or 0 for any free one. */
  readonly port: number;
  /** What the sandbox's event log calls whoever asks it. */
  readonly from: string;
}

export interface DnsServer {
  /** Where it listens, as `DNS_SERVERS` takes it: `127.0.0.1:5353`. */
  readonly address: string;
  close(): Promise<void>;
}

/** The DNS-over-HTTPS service the sandbox is asked each lookup as. */
const DOH = "https://cloudflare-dns.com/dns-query";

const TXT = 16;
const IN = 1;

/** Response codes (RFC 1035 4.1.1): the name doesn't exist, the server failed, or it won't answer this. */
const RCODE = {
  noError: 0,
  formErr: 1,
  servFail: 2,
  nxDomain: 3,
  notImp: 4,
  refused: 5
};

const answerSchema = v.object({
  Status: v.number(),
  Answer: v.optional(
    v.array(v.object({ TTL: v.optional(v.number()), data: v.string() }))
  )
});

/** The question a query asks, and where it ends: its name, as dotted labels, and its type and class. Undefined for a query this server can't read, which names no single question, or uses a name compression no query needs. */
const questionOf = (
  query: Buffer
): { name: string; type: number; klass: number; end: number } | undefined => {
  if (query.length < 12 || query.readUInt16BE(4) !== 1) {
    return undefined;
  }

  const labels: string[] = [];
  let at = 12;

  for (let length = query[at]; length !== 0; length = query[at]) {
    if (length === undefined || length > 63 || at + 1 + length > query.length) {
      return undefined;
    }

    labels.push(query.toString("latin1", at + 1, at + 1 + length));
    at += 1 + length;
  }

  // The root label's zero, then the type and class.
  const end = at + 5;

  if (end > query.length) {
    return undefined;
  }

  return {
    name: labels.join("."),
    type: query.readUInt16BE(at + 1),
    klass: query.readUInt16BE(at + 3),
    end
  };
};

/** A TXT record's data, as the character-strings of at most 255 bytes each it's sent as. */
const characterStrings = (text: string): Buffer => {
  const bytes = Buffer.from(text, "utf8");
  const parts: Buffer[] = [];

  for (let at = 0; at < bytes.length || parts.length === 0; at += 255) {
    const part = bytes.subarray(at, at + 255);

    parts.push(Buffer.from([part.length]), part);
  }

  return Buffer.concat(parts);
};

/** The answer to `query`: its ID, its question as it was asked, and `records`, the TXT records' texts, under `rcode`. As a recursive resolver answers, as Cloudflare's does: recursion available, and not authoritative. */
const reply = (
  query: Buffer,
  questionEnd: number,
  rcode: number,
  records: ReadonlyArray<{ readonly text: string; readonly ttl: number }> = []
): Buffer => {
  const header = Buffer.alloc(12);
  // RD as asked, and opcode as asked, which a query this server answers has as 0.
  const asked = query.readUInt16BE(2);

  query.copy(header, 0, 0, 2);
  header.writeUInt16BE(0x80_00 | (asked & 0x79_00) | 0x00_80 | rcode, 2);
  header.writeUInt16BE(questionEnd > 12 ? 1 : 0, 4);
  header.writeUInt16BE(records.length, 6);

  const answers = records.map(({ text, ttl }) => {
    const data = characterStrings(text);
    const record = Buffer.alloc(12);

    // The question's name, by a pointer to it.
    record.writeUInt16BE(0xc0_0c, 0);
    record.writeUInt16BE(TXT, 2);
    record.writeUInt16BE(IN, 4);
    record.writeUInt32BE(ttl, 6);
    record.writeUInt16BE(data.length, 10);

    return Buffer.concat([record, data]);
  });

  return Buffer.concat([header, query.subarray(12, questionEnd), ...answers]);
};

export const startDnsServer = async (
  terrarium: Terrarium,
  { host, port, from }: DnsServerOptions
): Promise<DnsServer> => {
  const socket = createSocket(host.includes(":") ? "udp6" : "udp4");

  /** What `query` is answered: what the sandbox answers its lookup over DNS-over-HTTPS, if it owns that lookup. */
  const answer = async (query: Buffer): Promise<Buffer | undefined> => {
    // A response, or no header: nothing to answer.
    if (query.length < 12 || (query[2] ?? 0) & 0x80) {
      return undefined;
    }

    const question = questionOf(query);

    if (question === undefined) {
      return reply(query, 12, RCODE.formErr);
    }

    // A standard query alone.
    if ((query.readUInt16BE(2) & 0x78_00) !== 0) {
      return reply(query, question.end, RCODE.notImp);
    }

    const url = new URL(DOH);

    url.searchParams.set("name", question.name);
    url.searchParams.set(
      "type",
      question.type === TXT ? "TXT" : String(question.type)
    );

    const request = new Request(url, {
      headers: { accept: "application/dns-json" }
    });

    if (question.klass !== IN || !terrarium.owns(url)) {
      await observe(terrarium.events, request, from, async (trace) => {
        trace.to = "refused";

        return Promise.resolve(
          new Response(
            `Terrarium refused a DNS lookup of ${question.name}, which it doesn't own.`,
            { status: 502 }
          )
        );
      });

      return reply(query, question.end, RCODE.refused);
    }

    const answered = await terrarium.fetch(request, { from });
    const parsed = v.safeParse(
      answerSchema,
      answered.ok ? await answered.json() : undefined
    );

    if (!parsed.success) {
      return reply(query, question.end, RCODE.servFail);
    }

    const { Status, Answer = [] } = parsed.output;

    return reply(
      query,
      question.end,
      Status,
      Status === RCODE.noError
        ? Answer.map(({ TTL = 300, data }) => ({
            // Quoted, as DNS-over-HTTPS JSON gives a TXT record's text.
            text: v.parse(v.string(), JSON.parse(data)),
            ttl: TTL
          }))
        : []
    );
  };

  /** Answer `query` to whoever asked it, or say the server failed. */
  const respond = async (query: Buffer, peer: RemoteInfo): Promise<void> => {
    let said: Buffer | undefined;

    try {
      said = await answer(query);
    } catch {
      said = reply(query, questionOf(query)?.end ?? 12, RCODE.servFail);
    }

    if (said !== undefined) {
      // A client gone before its answer has nothing to be told.
      socket.send(said, peer.port, peer.address, () => undefined);
    }
  };

  socket.on("message", (query: Buffer, peer: RemoteInfo) => {
    void respond(query, peer);
  });

  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(port, host, () => {
      socket.off("error", reject);
      resolve();
    });
  });

  const bound = socket.address();

  return {
    address: `${bound.family === "IPv6" ? `[${bound.address}]` : bound.address}:${String(bound.port)}`,
    async close() {
      await new Promise<void>((resolve) => {
        socket.close(() => {
          resolve();
        });
      });
    }
  };
};
