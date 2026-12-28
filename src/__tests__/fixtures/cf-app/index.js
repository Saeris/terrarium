/* oxlint-disable eslint/no-undef, import/no-default-export, import/no-anonymous-default-export -- a Worker's globals (fetch, URL, Response, WebAssembly), which this linter's environment doesn't declare, and its handlers, which are its module's default export */
// Reads an account the way any ATProto app does: its DID at plc.directory, then the PDS that names.
// Its other modules are kinds `cf build` writes beside the bundle rather than into it, and lists in its manifest: `answer.wasm` is `(module (func (export "answer") (result i32) i32.const 42))`, compiled.
import { DurableObject } from "cloudflare:workers";
import answer from "./answer.wasm";
import bytes from "./bytes.bin";
import greeting from "./greeting.txt";

export class Counter extends DurableObject {
  async increment() {
    const count = ((await this.ctx.storage.get("count")) ?? 0) + 1;

    await this.ctx.storage.put("count", count);

    return count;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/env") {
      return Response.json({
        greeting: env.GREETING,
        secret: env.SECRET,
        origin: env.ORIGIN,
        // Declared nowhere: a variable an operator sets.
        operator: env.OPERATOR,
        // Written into the bundle as it's built, as libraries that check it have it.
        builtFor: process.env.NODE_ENV
      });
    }

    if (url.pathname === "/modules") {
      const { exports } = await WebAssembly.instantiate(answer);

      return Response.json({
        wasm: exports.answer(),
        text: greeting,
        data: [...new Uint8Array(bytes)]
      });
    }

    if (url.pathname === "/count") {
      return Response.json({
        count: await env.COUNTER.getByName("visits").increment()
      });
    }

    const did = url.searchParams.get("did");
    const document = await (await fetch(`https://plc.directory/${did}`)).json();

    return Response.json({ pds: document.service[0].serviceEndpoint });
  }
};
