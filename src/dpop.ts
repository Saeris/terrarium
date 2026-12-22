import {
  createHash,
  createPublicKey,
  randomBytes,
  sign,
  type KeyObject
} from "node:crypto";

/** Proving possession of an OAuth session's key (DPoP, RFC 9449), for what Terrarium asks a PDS or a group host itself, with nothing of an OAuth client's to install. */

export const b64 = (bytes: Buffer | string): string =>
  Buffer.from(bytes).toString("base64url");

/** Signs a proof for a request: its method, its URL as the server names it, the nonce the server asked for, and the token sent with it. */
export type Prover = (
  htm: string,
  htu: string,
  nonce?: string,
  token?: string
) => string;

/** The proofs a P-256 private key signs, `ES256`. */
export const prover = (key: KeyObject): Prover => {
  // The public key alone: a private key's other members would give it away, or have a server refuse to verify with it.
  const jwk = createPublicKey(key).export({ format: "jwk" });

  return (htm, htu, nonce, token) => {
    const header = { typ: "dpop+jwt", alg: "ES256", jwk };
    const claims = {
      jti: b64(randomBytes(12)),
      htm,
      htu,
      iat: Math.floor(Date.now() / 1000),
      ...(nonce !== undefined && { nonce }),
      ...(token !== undefined && {
        ath: b64(createHash("sha256").update(token).digest())
      })
    };
    const body = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(claims))}`;
    const signature = sign("sha256", Buffer.from(body), {
      key,
      dsaEncoding: "ieee-p1363"
    });

    return `${body}.${b64(signature)}`;
  };
};

/** Whether a server refused a request only for want of a nonce, which its answer gives: a resource server, as RFC 9449 has it ask. */
export const wantsNonce = (response: Response): boolean =>
  (response.headers.get("www-authenticate") ?? "").includes("use_dpop_nonce");
