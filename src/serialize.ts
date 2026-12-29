/**
 * Lossless structured JSON codec for cross-isolate and R2 data caching.
 *
 * Preserves `undefined`, `NaN`, infinities, `-0`, `bigint`, `Date`, `Map`, `Set`,
 * objects containing our marker key, and shared (non-cyclic) DAG values (each
 * occurrence is serialized independently; cycles are rejected).
 */

const TYPE_MARKER = "__cf_remix_cache_t";

type EncodedSpecial =
  | { [TYPE_MARKER]: "undefined" }
  | { [TYPE_MARKER]: "number"; value: "NaN" | "Infinity" | "-Infinity" | "-0" }
  | { [TYPE_MARKER]: "bigint"; value: string }
  | { [TYPE_MARKER]: "Date"; ms: number | null }
  | { [TYPE_MARKER]: "Map"; entries: [unknown, unknown][] }
  | { [TYPE_MARKER]: "Set"; values: unknown[] }
  | { [TYPE_MARKER]: "Object"; entries: [string, unknown][] };

function setOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return;
  }
  target[key] = value;
}

function encodeValue(value: unknown, ancestors: WeakSet<object>): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (value === undefined) {
    return { [TYPE_MARKER]: "undefined" } satisfies EncodedSpecial;
  }
  if (typeof value === "bigint") {
    return {
      [TYPE_MARKER]: "bigint",
      value: String(value),
    } satisfies EncodedSpecial;
  }
  if (typeof value === "number") {
    if (Object.is(value, -0)) return { [TYPE_MARKER]: "number", value: "-0" };
    if (Number.isFinite(value)) return value;
    const special = Number.isNaN(value)
      ? "NaN"
      : value > 0
        ? "Infinity"
        : "-Infinity";
    return { [TYPE_MARKER]: "number", value: special } satisfies EncodedSpecial;
  }
  if (typeof value !== "object") {
    throw new TypeError(`Cannot serialize ${typeof value} in data cache`);
  }
  if (ancestors.has(value)) {
    throw new TypeError("Cannot serialize circular reference in data cache");
  }

  ancestors.add(value);
  try {
    if (value instanceof Date) {
      const ms = value.getTime();
      return {
        [TYPE_MARKER]: "Date",
        ms: Number.isFinite(ms) ? ms : null,
      } satisfies EncodedSpecial;
    }
    if (value instanceof Map) {
      const entriesList: [unknown, unknown][] = [];
      for (const [k, v] of value.entries()) {
        entriesList.push([
          encodeValue(k, ancestors),
          encodeValue(v, ancestors),
        ]);
      }
      return {
        [TYPE_MARKER]: "Map",
        entries: entriesList,
      } satisfies EncodedSpecial;
    }
    if (value instanceof Set) {
      const valuesList: unknown[] = [];
      for (const item of value.values()) {
        valuesList.push(encodeValue(item, ancestors));
      }
      return {
        [TYPE_MARKER]: "Set",
        values: valuesList,
      } satisfies EncodedSpecial;
    }
    if (Array.isArray(value)) {
      // JSON.stringify turns holes into null, making distinct loader inputs alias.
      const array = [];
      for (let i = 0; i < value.length; i++) {
        if (!Object.hasOwn(value, i))
          throw new TypeError("Cannot serialize sparse arrays");
        array.push(encodeValue(value[i], ancestors));
      }
      return array;
    }

    const proto = Object.getPrototypeOf(value) as object | null;
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError("Cannot serialize class instance in data cache");
    }

    const record = value as Record<string, unknown>;
    if (Object.getOwnPropertySymbols(record).length) {
      throw new TypeError("Cannot serialize symbol properties in data cache");
    }
    if (Object.hasOwn(record, TYPE_MARKER)) {
      return {
        [TYPE_MARKER]: "Object",
        entries: Object.entries(record).map(([k, v]) => [
          k,
          encodeValue(v, ancestors),
        ]),
      } satisfies EncodedSpecial;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      setOwnProperty(out, k, encodeValue(v, ancestors));
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function decodeValue(value: unknown): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(decodeValue);
  }
  if (typeof value !== "object") return value;

  const record = value as Record<string, unknown>;
  const marker = record[TYPE_MARKER];
  if (typeof marker === "string") {
    switch (marker) {
      case "undefined":
        return undefined;
      case "number":
        if (record.value === "-0") return -0;
        if (record.value === "NaN") return Number.NaN;
        if (record.value === "Infinity") return Number.POSITIVE_INFINITY;
        if (record.value === "-Infinity") return Number.NEGATIVE_INFINITY;
        throw new TypeError("Invalid special number marker in data cache");
      case "bigint":
        if (typeof record.value !== "string")
          throw new TypeError("Invalid bigint marker");
        return BigInt(record.value);
      case "Date":
        return new Date(typeof record.ms === "number" ? record.ms : Number.NaN);
      case "Map": {
        if (!Array.isArray(record.entries)) {
          throw new TypeError("Invalid Map marker in data cache");
        }
        const map = new Map<unknown, unknown>();
        for (const pair of record.entries) {
          if (!Array.isArray(pair) || pair.length !== 2) {
            throw new TypeError("Invalid Map entry in data cache");
          }
          map.set(decodeValue(pair[0]), decodeValue(pair[1]));
        }
        return map;
      }
      case "Set": {
        if (!Array.isArray(record.values)) {
          throw new TypeError("Invalid Set marker in data cache");
        }
        const set = new Set<unknown>();
        for (const item of record.values) {
          set.add(decodeValue(item));
        }
        return set;
      }
      case "Object": {
        if (!Array.isArray(record.entries)) {
          throw new TypeError("Invalid Object marker in data cache");
        }
        const obj: Record<string, unknown> = {};
        for (const pair of record.entries) {
          if (
            !Array.isArray(pair) ||
            pair.length !== 2 ||
            typeof pair[0] !== "string"
          ) {
            throw new TypeError("Invalid Object entry in data cache");
          }
          setOwnProperty(obj, pair[0], decodeValue(pair[1]));
        }
        return obj;
      }
      default:
        throw new TypeError(`Unknown cache type marker: ${marker}`);
    }
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    setOwnProperty(out, k, decodeValue(v));
  }
  return out;
}

export type SerializedDataEnvelope = {
  at: number;
  tags?: string[];
  value: unknown;
};

export function serializeDataEnvelope(
  envelope: SerializedDataEnvelope
): string {
  return encodeDataEnvelope(envelope).body;
}

/** One traversal for the Cache API body, R2 body and stable hash input. */
export function encodeDataEnvelope(envelope: SerializedDataEnvelope) {
  const payload = JSON.stringify({
    ...(envelope.tags && envelope.tags.length > 0
      ? { tags: envelope.tags }
      : {}),
    value: encodeValue(envelope.value, new WeakSet()),
  }).slice(1);
  return {
    body: `{"at":${JSON.stringify(envelope.at)},${payload}`,
    stable: `{"at":0,${payload}`,
  };
}

export function deserializeDataEnvelope<T>(
  raw: string
): { at: number; tags: string[]; value: T } | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SerializedDataEnvelope> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.at !== "number" || !Number.isFinite(parsed.at)) {
      return null;
    }
    if (!Object.hasOwn(parsed, "value")) return null;
    const tags = Array.isArray(parsed.tags)
      ? parsed.tags.filter((t): t is string => typeof t === "string")
      : [];
    return {
      at: parsed.at,
      tags,
      value: decodeValue(parsed.value) as T,
    };
  } catch {
    return null;
  }
}
