/**
 * Strict RFC 3339 instant parsing for trust-path time checks (#2630).
 *
 * `Date.parse` accepts many non-RFC-3339 forms ("Jul 1 2026", "2026/07/01
 * 00:00") and reads a date-time without an offset ("2026-07-01T00:00:00") in
 * the HOST time zone. A key validity window or an approval expiry parsed that
 * way can give a different answer on a UTC host than on a KST host. Callers on
 * a trust path use this parser instead: it accepts only a full RFC 3339
 * `date-time` with an explicit offset (`Z` or `±hh:mm`) and computes the epoch
 * without consulting the host time zone.
 *
 * Accepted: `YYYY-MM-DDTHH:MM:SS[.fraction](Z|±hh:mm)`. `t`/`z` may be lower
 * case (RFC 3339 §5.6); `-00:00` is read as UTC (§4.3). Fraction digits past
 * milliseconds are truncated. Rejected: missing offset or seconds, out-of-range
 * fields (including February 29 in a non-leap year), leap second `:60` (a
 * JavaScript epoch cannot represent it), space separators, surrounding
 * whitespace, and expanded years.
 *
 * The broker-independent offline verifier keeps its own copy in
 * `scripts/lib/a2a-offline-verify.mjs`; both must pass
 * `fixtures/rfc3339-instant/vectors.json`.
 */

const RFC3339_INSTANT = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month, 0);
  return date.getUTCDate();
}

/** Epoch milliseconds for a strict RFC 3339 instant, or `undefined` when the value is not one. */
export function parseRfc3339Instant(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = RFC3339_INSTANT.exec(value);
  if (!match) return undefined;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fraction, utc, sign, offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  let offsetMinutes = 0;
  if (!utc) {
    const offsetHour = Number(offsetHourText);
    const offsetMinute = Number(offsetMinuteText);
    if (offsetHour > 23 || offsetMinute > 59) return undefined;
    offsetMinutes = (sign === "-" ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  }
  const milliseconds = fraction === undefined ? 0 : Number(fraction.slice(0, 3).padEnd(3, "0"));
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, milliseconds);
  return date.getTime() - offsetMinutes * 60_000;
}

/**
 * Key validity window at epoch-second granularity, as the A2A HTTP Signature
 * verifier applies it (#2630): a key is usable from floor(notBefore) up to,
 * but not including, floor(expiresAt). Returns why the key is unusable, or
 * `undefined` when it is usable. A bound that is not a strict RFC 3339 instant
 * fails closed instead of comparing against NaN.
 */
export function keyValidityWindowViolation(
  notBefore: string | undefined,
  expiresAt: string | undefined,
  nowEpochSeconds: number,
): "is not yet valid" | "has expired" | "validity window is not an RFC 3339 instant with offset" | undefined {
  const notBeforeMs = notBefore === undefined ? undefined : parseRfc3339Instant(notBefore);
  const expiresAtMs = expiresAt === undefined ? undefined : parseRfc3339Instant(expiresAt);
  if ((notBefore !== undefined && notBeforeMs === undefined) || (expiresAt !== undefined && expiresAtMs === undefined)) {
    return "validity window is not an RFC 3339 instant with offset";
  }
  if (notBeforeMs !== undefined && nowEpochSeconds < Math.floor(notBeforeMs / 1000)) return "is not yet valid";
  if (expiresAtMs !== undefined && nowEpochSeconds >= Math.floor(expiresAtMs / 1000)) return "has expired";
  return undefined;
}
