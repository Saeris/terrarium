---
"@saeris/terrarium": minor
---

The sandbox on a LAN, for a room full of laptops developing against one sandbox.

- `terrarium start` also runs a proxy for browsers (six above the control API's port: 2586). It answers the sandbox's hosts with certificates from an authority Terrarium makes once and keeps, and tunnels everything else untouched.
- `terrarium browser [page] --url http://<host>:2580` starts Chrome (or Edge, Brave, Chromium) on that proxy, trusting those certificates, in a profile of its own: PDS sign-in pages and `.internal` apps load in a real browser, on any machine, with nothing installed. The authority's certificate is at the proxy's `/ca.pem` for anyone who'd rather install it.
- `terrarium apps add myapp.internal http://<laptop>:5173` puts an app running on someone's laptop inside the sandbox, where every PDS reaches it (OAuth client metadata, managing apps, syncer webhooks) and so does every browser on the proxy. Apps are kept with the sandbox's state.
- A process preloaded with `@saeris/terrarium/register` (or run with `terrarium run`) can use a sandbox on another machine: Jetstream is reached at the sandbox's own address, and `TERRARIUM_UNOWNED=refuse` no longer refuses the sandbox itself. When the sandbox can't be reached for a request, the process gets a 502 XRPC error (`UpstreamFailure`) naming the sandbox, the request and the socket's error, where it used to get a bare "fetch failed".
- A sandbox started on `0.0.0.0` gives its local addresses (an account's `local`, and the PLC directory and Jetstream in `/health`) at the address the caller reached the control API by, which a laptop can use, instead of `0.0.0.0`.
