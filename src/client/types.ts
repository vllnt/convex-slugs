/** Public TypeScript surface for the slugs client. */

import type { SlugReason } from "../shared.js";

/** Result of a slug write that may be rejected. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
export interface SlugWriteResult {
  ok: boolean;
  /**
   * Stable code-tag when `ok` is false:
   * `SLUG_TAKEN` | `SLUG_NOT_FOUND` | `SLUG_INVALID` | `SLUG_RESERVED`.
   */
  reason?: SlugReason;
}

/** Construction options for the {@link Slugs} client. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
export interface SlugsOptions {
  /** Namespace applied when a call omits `scope`. Default `"global"`. */
  defaultScope?: string;
  /** Lowercase slugs before store/lookup (case-insensitive handles). Default `true`. */
  foldCase?: boolean;
  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, whose text this change keeps as is
  /**
   * Maximum slug length after normalization, in UTF-16 code units. Default
   * `256`. A value over 1024 is accepted, but the component still returns
   * `SLUG_INVALID` for a slug over 1024 code units.
   */
  maxLength?: number;
  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, whose text this change keeps as is
  /** Minimum slug length after normalization. Default `1`. */
  minLength?: number;
  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, whose text this change keeps as is
  /** Allowed charset; a slug failing it is rejected `SLUG_INVALID`. Default: none. */
  pattern?: RegExp;
  /** Slugs rejected with `SLUG_RESERVED` (matched on the normalized form). Default `[]`. */
  reservedWords?: string[];
}
