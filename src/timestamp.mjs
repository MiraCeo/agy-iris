// A four-digit local year can become an expanded UTC year after the offset.
const MIN_UTC_MS = Date.parse("0000-01-01T00:00:00.000Z");
const MAX_UTC_MS = Date.parse("9999-12-31T23:59:59.999Z");

// Interpret both stored times and query boundaries independently of the host
// zone. Check the civil date before applying any offset: V8 rolls Feb 30 over.
export function timestamp(value) {
  if (typeof value !== "string") return null;
  const parts = /^(\d{4}-\d\d-\d\d)(?:T((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/i.exec(value);
  if (parts) {
    const [, date, time = "00:00", zone = "Z"] = parts;
    const midnight = Date.parse(date + "T00:00Z");
    const ms = Date.parse(date + "T" + time + zone);
    if (Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(date) &&
        ms >= MIN_UTC_MS && ms <= MAX_UTC_MS) return ms;
  }
  return null;
}
