// Reason codes shown to the owner as "❌ <code>: <message>". Messages are short fixed strings:
// never URLs, tokens, credentials or server response bodies.
export type ReasonCode =
  | "BK_BADURL" | "BK_ALBUM"
  | "BK_PARSE" | "BK_SIGN" | "BK_HTTP" | "BK_TYPE" | "BK_TOOBIG" | "BK_DISK" | "BK_TIMEOUT"
  | "BK_UPLOAD" | "BK_NCAUTH" | "BK_NCQUOTA"
  | "BK_INTERNAL";

export const REASON_CODES: readonly ReasonCode[] = [
  "BK_BADURL", "BK_ALBUM", "BK_PARSE", "BK_SIGN", "BK_HTTP", "BK_TYPE", "BK_TOOBIG", "BK_DISK", "BK_TIMEOUT",
  "BK_UPLOAD", "BK_NCAUTH", "BK_NCQUOTA", "BK_INTERNAL",
];

/** A failure with a reason code. `final` = retrying will not help (don't spend more attempts). */
export class BunkrError extends Error {
  constructor(
    public readonly code: ReasonCode,
    message: string,
    public readonly opts: { final?: boolean } = {},
  ) {
    super(message);
    this.name = "BunkrError";
  }
  get final(): boolean {
    return this.opts.final === true;
  }
}
