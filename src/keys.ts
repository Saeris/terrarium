import {
  P256PrivateKeyExportable,
  Secp256k1PrivateKeyExportable
} from "@atcute/crypto";

/**
 * Keys as Terrarium stores them: secp256k1, hex-encoded, which is what Cirrus takes as its signing key. Kept in the sandbox's state so an account keeps its identity across restarts.
 */

/** A new secp256k1 private key, hex-encoded. */
export const newKey = async (): Promise<string> =>
  (await Secp256k1PrivateKeyExportable.createKeypair()).exportPrivateKey(
    "rawHex"
  );

/** A stored key, ready to sign with or to name as a `did:key`. */
export const keyFrom = async (
  hex: string
): Promise<Secp256k1PrivateKeyExportable> =>
  Secp256k1PrivateKeyExportable.importRaw(Buffer.from(hex, "hex"));

/** A new P-256 private key, hex-encoded: an account's `#atproto_kem` key, which its PDS derives the MACs on space data from. Cirrus's `pds spaces kem` makes the same kind. */
export const newKemKey = async (): Promise<string> =>
  (await P256PrivateKeyExportable.createKeypair()).exportPrivateKey("rawHex");

/** A stored `#atproto_kem` key, ready to name as a `did:key`. */
export const kemKeyFrom = async (
  hex: string
): Promise<P256PrivateKeyExportable> =>
  P256PrivateKeyExportable.importRaw(Buffer.from(hex, "hex"));
