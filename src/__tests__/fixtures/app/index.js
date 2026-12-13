/* oxlint-disable eslint/no-undef -- a Worker's globals (fetch, URL, Response, WebAssembly), which this linter's environment doesn't declare */
// Reads an account the way any ATProto app does: its DID at plc.directory, then the PDS that names.
// Its other modules are kinds Wrangler writes beside the bundle rather than into it, under its default module rules: `answer.wasm` is `(module (func (export "answer") (result i32) i32.const 42))`, compiled.
import answer from "./answer.wasm";
import bytes from "./bytes.bin";
import greeting from "./greeting.txt";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/env") {
      return Response.json({
        greeting: env.GREETING,
        secret: env.SECRET,
        origin: env.ORIGIN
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

    const did = url.searchParams.get("did");
    const document = await (await fetch(`https://plc.directory/${did}`)).json();

    return Response.json({ pds: document.service[0].serviceEndpoint });
  }
};
