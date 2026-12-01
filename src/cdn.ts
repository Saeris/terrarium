/**
 * Bluesky's image CDN, `cdn.bsky.app`, where apps show avatars, banners and pictures from: `/img/<preset>/plain/<did>/<cid>@<format>`, such as `/img/avatar/plain/did:plc:…/bafkrei…@jpeg`. Answered with the blob from the account's own PDS (a group's host, for a group), as it was uploaded: not resized or converted, so a picture comes in the format it was uploaded in whatever the address asks for, which a browser shows all the same. Anything else, and any blob the sandbox doesn't have, is a 404.
 */

const IMAGE =
  /^\/img\/[^/]+\/plain\/(?<did>did(?::|%3A)[^/]+)\/(?<cid>[^/@]+)(?:@\w+)?$/u;

export const cdn =
  (
    /** The blob, from the PDS of the account with that DID, if the sandbox has one. */
    blob: (did: string, cid: string) => Promise<Response | undefined>
  ) =>
  async (request: Request): Promise<Response> => {
    const { did, cid } =
      IMAGE.exec(new URL(request.url).pathname)?.groups ?? {};
    const found =
      did === undefined || cid === undefined
        ? undefined
        : await blob(decodeURIComponent(did), cid);

    if (!found?.ok) {
      return new Response("Not found", { status: 404 });
    }

    return new Response(found.body, {
      headers: {
        "content-type":
          found.headers.get("content-type") ?? "application/octet-stream"
      }
    });
  };
