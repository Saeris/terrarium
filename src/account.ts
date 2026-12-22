import type { Reach } from "./oauth";
import type { Account, InProcessAccount } from "./terrarium";

/** An account as whoever holds its sandbox sees it, in this process or another: its data, and `handler`, which isn't enumerable, so the account is still equal to its data, and copied and serialised as that alone. */
export const accountIn = (sandbox: Reach, data: Account): InProcessAccount => {
  const view: InProcessAccount = {
    ...data,
    async handler(options) {
      const { oauthSession, passwordSession } = await import("./atcute");

      return options === undefined
        ? passwordSession(sandbox, data)
        : oauthSession(sandbox, data, options);
    }
  };

  Object.defineProperty(view, "handler", { enumerable: false });

  return view;
};
