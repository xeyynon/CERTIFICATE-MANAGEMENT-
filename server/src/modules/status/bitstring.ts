// Bitstring Status List v1.0 encoding (https://www.w3.org/TR/vc-bitstring-status-list/ §2.2, §3.3-3.4, §7.1).
import { gunzipSync, gzipSync } from 'node:zlib';

/** The spec's minimum list length (131,072 entries = 16 KB); also the size every list is created with. */
export const LIST_SIZE = 131072;

/** encodedList = multibase base64url (prefix "u", no padding) of the GZIP-compressed bitstring. */
export function encodeList(bits: Buffer): string {
  return `u${gzipSync(bits).toString('base64url')}`;
}

/** Inverse of encodeList. Caps the output so a hostile list can't expand without bound. */
export function decodeList(encoded: string): Buffer {
  if (!encoded.startsWith('u') || !/^u[A-Za-z0-9_-]+$/.test(encoded)) throw new Error('encodedList must be multibase base64url ("u" prefix)');
  return gunzipSync(Buffer.from(encoded.slice(1), 'base64url'), { maxOutputLength: 16 * 1024 * 1024 });
}

/** Index 0 is the left-most bit: the most significant bit of the first byte (spec §7.1). */
export function isSet(bits: Buffer, index: number): boolean {
  if (!Number.isInteger(index) || index < 0 || index >= bits.length * 8) throw new RangeError('status index out of range');
  return (bits[index >> 3]! & (0x80 >> (index & 7))) !== 0;
}
