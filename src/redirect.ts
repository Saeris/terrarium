/**
 * What following a redirect by hand has to do as `fetch` does it, for the interceptors that follow one themselves: `route` in `./playwright` and `enter` in `./worker`. Loads nothing of Node, so a Worker can too.
 */

/** Headers that are for the origin they were sent to and no other. `Authorization` is what the Fetch standard deletes when a redirect changes origin (https://fetch.spec.whatwg.org/#http-redirect-fetch); the other two it never carries over, since a browser adds them to each request itself, but here they're in the request's own headers, where undici's `fetch` deletes them too. */
const CREDENTIALS = ["authorization", "cookie", "proxy-authorization"];

/** The headers a request to `from` goes on with when it's redirected to `to`: all of them on the same origin, and on another, one of the sandbox's own hosts included, all but its credentials. */
export const redirectedHeaders = (
  headers: Headers,
  from: string,
  to: URL
): Headers => {
  const carried = new Headers(headers);

  if (new URL(from).origin !== to.origin) {
    for (const name of CREDENTIALS) {
      carried.delete(name);
    }
  }

  return carried;
};
