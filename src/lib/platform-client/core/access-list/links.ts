/**
 * How somebody without access proves the way he came (SPEC-access-core 13.5): the proof in a
 * copied link (`?al=`) and the thing that led here (`?via=`). Neither gives access. They only
 * turn "not found" into "you need access, ask Anna".
 *
 * Synchronous, because a notification builds its link in the middle of a text. The hash comes
 * from the product (`node:crypto`): this folder imports no module of a platform.
 */
import { isProductKey } from "./principals";
import type { Ref, ThingRef } from "./types";

/** `(secret, message) => createHmac("sha256", secret).update(message, "utf8").digest()` */
export type HmacSha256 = (secret: string, message: string) => Uint8Array;

export interface AccessLinks {
  /** 22 characters, or `null` without a usable secret. */
  proof(ref: ThingRef): string | null;
  /** Compares without telling by its time how much was right. */
  proves(ref: ThingRef, value: string | null | undefined): boolean;
  /** The address with `al=`. Without a secret the address as it was: such a link gives a 404. */
  address(url: string, ref: ThingRef): string;
}

const PROOF_LENGTH = 22;
/** Below this it is no secret but a word somebody put into a settings file. */
const SECRET_MIN = 32;
const TYPE = /^[a-z_]{2,40}$/;
/** What the id of a thing may hold here. Never the `|` of the signed text. */
const ID = /^[^|/\s\u0000-\u001f]{1,128}$/;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 3) {
    const word = ((bytes[at] as number) << 16) | ((bytes[at + 1] ?? 0) << 8) | (bytes[at + 2] ?? 0);
    for (const shift of [18, 12, 6, 0]) text += ALPHABET[(word >> shift) & 63];
  }
  return text;
}

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let at = 0; at < a.length; at += 1) difference |= a.charCodeAt(at) ^ b.charCodeAt(at);
  return difference === 0;
}

export function accessLinks(options: { secret: string; hmac: HmacSha256 }): AccessLinks {
  const usable = options.secret.trim().length >= SECRET_MIN;
  const proof = ({ organisationId, type, id }: ThingRef): string | null => {
    if (!usable || !TYPE.test(type) || !ID.test(id)) return null;
    const signed = options.hmac(options.secret, `access-link|${organisationId}|${type}|${id}`);
    return base64url(signed).slice(0, PROOF_LENGTH);
  };
  return {
    proof,
    proves: (ref, value) => {
      const right = proof(ref);
      return right !== null && typeof value === "string" && same(right, value);
    },
    address: (url, ref) => {
      const right = proof(ref);
      if (right === null) return url;
      const [front = "", ...rest] = url.split("#");
      const hash = rest.length === 0 ? "" : `#${rest.join("#")}`;
      return `${front}${front.includes("?") ? "&" : "?"}al=${right}${hash}`;
    },
  };
}

/** `<type>/<id>[@<product>]`. `null` = it names nothing. */
export function parseVia(value: string | null, ownProduct: string): Ref | null {
  const found = value === null ? null : /^([^/@]+)\/([^/@]+)(?:@([^/@]+))?$/.exec(value);
  if (found === null) return null;
  const [, type = "", id = "", product = ownProduct] = found;
  return TYPE.test(type) && ID.test(id) && isProductKey(product) ? { product, type, id } : null;
}
