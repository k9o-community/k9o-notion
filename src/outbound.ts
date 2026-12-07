/**
 * k9o-notion: what each outbound request may carry, and what each answer may say.
 *
 * Every Notion body is built here, field by field, from the fields a route lists. A value that is not in the accepted set
 * is refused (400), never forwarded. Caps marked "ours" are this extension's own limits; caps marked "Notion's, not
 * verified" are Notion's limits as this code understands them and have not been checked against Notion's documentation
 * from this repository.
 *
 * Property values accepted (create, update and the query answer): title, rich_text (plain text only), number, select,
 * multi_select, date, checkbox, url, status. People, files, relation, formula, rollup and the rest are refused on the way in
 * and left out of the answer.
 */
import { isObj } from "./vendor.ts";

/** A Notion id, with or without dashes. Lower-case hex only. A dot, two dots and a leading dot cannot match. (ours; the id format is not verified) */
export const ID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/;
/** A Notion query cursor. (ours; the cursor format is not verified) */
const CURSOR_RE = /^[A-Za-z0-9_-]{1,200}$/;
/** A date or date-time as Notion's ISO 8601 text. (ours) */
const DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?)?$/;
const TIME_ZONE_RE = /^[A-Za-z0-9_/+-]{1,64}$/;

export const CAPS = {
  /** Notion's, not verified: 2000 characters in one rich text item. */
  text: 2000,
  /** Notion's, not verified: 100 rich text items in one array. */
  richTextItems: 100,
  /** ours */
  properties: 50,
  propertyName: 100,
  /** Notion's, not verified: 100 characters in a select option name. */
  optionName: 100,
  /** Notion's, not verified: 100 options in a multi-select value. */
  multiSelect: 100,
  /** Notion's, not verified: 2000 characters in a url property. */
  url: 2000,
  /** ours: blocks in one request, children counted. Notion's own cap (100 per array) is not verified. */
  blocks: 100,
  /** ours: a top-level block and one level of children under it. */
  blockLevels: 2,
  /** ours */
  filterBytes: 8192,
  filterDepth: 4,
  sorts: 4,
  /** ours; the page size Notion accepts (100) is not verified. */
  pageSize: 100,
  defaultPageSize: 50,
  /** ours: properties kept per row in a query answer. */
  rowProperties: 100,
} as const;

export type Fail = { ok: false; code: string; message: string };
export type Parsed<T> = { ok: true; value: T } | Fail;
const bad = (message: string): Fail => ({ ok: false, code: "INVALID_REQUEST_BODY", message });
const good = <T>(value: T): Parsed<T> => ({ ok: true, value });

/** A path id: the whole string must match, so a dot segment, a slash, a query and an encoded form are all refused. */
export function notionId(raw: unknown, what: string): Parsed<string> {
  if (typeof raw !== "string" || !ID_RE.test(raw)) return bad(`${what} must be a Notion id (32 hexadecimal characters, dashes allowed)`);
  return good(raw);
}

const len = (s: string): number => [...s].length;

// ---- rich text (plain text only) ---------------------------------------------------------------------------------------------

/** `[{ "text": { "content": "..." } }]`: at most 100 items of at most 2000 characters. Links and annotations are dropped, never forwarded. */
function richText(raw: unknown, what: string, min = 0): Parsed<Array<Record<string, unknown>>> {
  if (!Array.isArray(raw) || raw.length < min || raw.length > CAPS.richTextItems) return bad(`${what} must be a list of at most ${CAPS.richTextItems} text items`);
  const out: Array<Record<string, unknown>> = [];
  for (const item of raw) {
    if (!isObj(item) || !isObj(item["text"]) || typeof item["text"]["content"] !== "string" || len(item["text"]["content"]) > CAPS.text) {
      return bad(`${what} items must be { "text": { "content": text of at most ${CAPS.text} characters } }`);
    }
    if (item["type"] !== undefined && item["type"] !== "text") return bad(`${what} items must be plain text`);
    if (item["text"]["link"] !== undefined && item["text"]["link"] !== null) return bad(`${what} items take no link`);
    out.push({ type: "text", text: { content: item["text"]["content"] } });
  }
  return good(out);
}

// ---- property values ---------------------------------------------------------------------------------------------------------

const nameOf = (v: unknown, what: string): Parsed<string> => {
  if (!isObj(v) || typeof v["name"] !== "string" || v["name"].trim() === "" || len(v["name"]) > CAPS.optionName || Object.keys(v).some((k) => k !== "name")) {
    return bad(`${what} must be { "name": text of 1 to ${CAPS.optionName} characters }`);
  }
  return good(v["name"]);
};

function dateText(v: unknown): string | undefined {
  return typeof v === "string" && v.length <= 40 && DATE_RE.test(v) ? v : undefined;
}

/** One property value, rebuilt from the accepted set. Exactly one key, and it names the type. */
export function propertyValue(name: string, raw: unknown): Parsed<Record<string, unknown>> {
  if (!isObj(raw)) return bad(`the value of property ${JSON.stringify(name.slice(0, 40))} must be an object`);
  const keys = Object.keys(raw);
  if (keys.length !== 1) return bad("a property value carries exactly one key, the property type");
  const type = keys[0]!;
  const v = raw[type];
  switch (type) {
    case "title":
    case "rich_text": {
      const t = richText(v, type);
      return t.ok ? good({ [type]: t.value }) : t;
    }
    case "number":
      if (v === null || (typeof v === "number" && Number.isFinite(v))) return good({ number: v });
      return bad("number must be a number or null");
    case "checkbox":
      if (typeof v === "boolean") return good({ checkbox: v });
      return bad("checkbox must be true or false");
    case "url": {
      if (v === null) return good({ url: null });
      if (typeof v === "string" && len(v) <= CAPS.url) {
        try {
          const u = new URL(v);
          if (u.protocol === "https:" || u.protocol === "http:") return good({ url: v });
        } catch {
          // fall through
        }
      }
      return bad(`url must be an http or https address of at most ${CAPS.url} characters, or null`);
    }
    case "select":
    case "status": {
      if (v === null && type === "select") return good({ select: null });
      const n = nameOf(v, type);
      return n.ok ? good({ [type]: { name: n.value } }) : n;
    }
    case "multi_select": {
      if (!Array.isArray(v) || v.length > CAPS.multiSelect) return bad(`multi_select must be a list of at most ${CAPS.multiSelect} options`);
      const out: Array<{ name: string }> = [];
      for (const o of v) {
        const n = nameOf(o, "a multi_select option");
        if (!n.ok) return n;
        out.push({ name: n.value });
      }
      return good({ multi_select: out });
    }
    case "date": {
      if (v === null) return good({ date: null });
      if (!isObj(v) || Object.keys(v).some((k) => k !== "start" && k !== "end" && k !== "time_zone")) return bad("date must be { start, end?, time_zone? } or null");
      const start = dateText(v["start"]);
      if (start === undefined) return bad("date.start must be an ISO 8601 date or date-time");
      const out: Record<string, unknown> = { start };
      if (v["end"] !== undefined && v["end"] !== null) {
        const end = dateText(v["end"]);
        if (end === undefined) return bad("date.end must be an ISO 8601 date or date-time");
        out["end"] = end;
      }
      if (v["time_zone"] !== undefined && v["time_zone"] !== null) {
        if (typeof v["time_zone"] !== "string" || !TIME_ZONE_RE.test(v["time_zone"])) return bad("date.time_zone must be a time zone name");
        out["time_zone"] = v["time_zone"];
      }
      return good({ date: out });
    }
    default:
      return bad("a property value must be one of title, rich_text, number, select, multi_select, date, checkbox, url or status");
  }
}

/** `properties`: 1 (or 0 when `min` is 0) to 50 entries, each name 1 to 100 characters. */
export function propertiesOf(raw: unknown, min: number): Parsed<Record<string, unknown>> {
  if (!isObj(raw)) return bad("properties must be an object");
  const names = Object.keys(raw);
  if (names.length < min || names.length > CAPS.properties) return bad(`properties holds ${min === 0 ? "at most" : `${min} to`} ${CAPS.properties} entries`);
  const entries: Array<[string, unknown]> = [];
  for (const n of names) {
    if (n === "__proto__" || n.trim() === "" || len(n) > CAPS.propertyName) return bad(`a property name must be 1 to ${CAPS.propertyName} characters`);
    const v = propertyValue(n, raw[n]);
    if (!v.ok) return v;
    entries.push([n, v.value]);
  }
  return good(Object.fromEntries(entries));
}

// ---- blocks ------------------------------------------------------------------------------------------------------------------

const BLOCK_TYPES = ["paragraph", "heading_1", "heading_2", "heading_3", "bulleted_list_item", "numbered_list_item", "to_do", "quote"] as const;

/** A list of blocks, rebuilt from the accepted types. `budget` is the count of blocks still allowed in the request, children included. */
function blockList(raw: unknown, level: number, budget: { left: number }, min: number): Parsed<Array<Record<string, unknown>>> {
  if (!Array.isArray(raw) || raw.length < min || raw.length > CAPS.blocks) return bad(`blocks must be a list of ${min} to ${CAPS.blocks} blocks`);
  const out: Array<Record<string, unknown>> = [];
  for (const b of raw) {
    budget.left -= 1;
    if (budget.left < 0) return bad(`a request holds at most ${CAPS.blocks} blocks, children included`);
    if (!isObj(b) || typeof b["type"] !== "string" || !(BLOCK_TYPES as readonly string[]).includes(b["type"])) return bad(`a block type must be one of ${BLOCK_TYPES.join(", ")}`);
    const type = b["type"];
    const inner = b[type];
    if (!isObj(inner)) return bad(`a ${type} block carries its content under "${type}"`);
    const rt = richText(inner["rich_text"], `${type}.rich_text`);
    if (!rt.ok) return rt;
    const content: Record<string, unknown> = { rich_text: rt.value };
    if (type === "to_do" && inner["checked"] !== undefined) {
      if (typeof inner["checked"] !== "boolean") return bad("to_do.checked must be true or false");
      content["checked"] = inner["checked"];
    }
    if (inner["children"] !== undefined) {
      if (level >= CAPS.blockLevels) return bad(`blocks nest at most ${CAPS.blockLevels} levels`);
      const kids = blockList(inner["children"], level + 1, budget, 1);
      if (!kids.ok) return kids;
      content["children"] = kids.value;
    }
    out.push({ object: "block", type, [type]: content });
  }
  return good(out);
}

export function blocksOf(raw: unknown, min: number): Parsed<Array<Record<string, unknown>>> {
  return blockList(raw, 1, { left: CAPS.blocks }, min);
}

// ---- query: filter and sorts -------------------------------------------------------------------------------------------------

/** Nesting depth of objects; an array adds no level. A filter `{ and: [ { or: [ { property, select: { equals } } ] } ] }` is 4. */
function depthOf(v: unknown): number {
  if (Array.isArray(v)) return v.reduce<number>((m, x) => Math.max(m, depthOf(x)), 0);
  if (isObj(v)) return 1 + Object.values(v).reduce<number>((m, x) => Math.max(m, depthOf(x)), 0);
  return 0;
}

/** A filter: an object, at most 8 KB serialised and 4 deep (ours). Notion's filter keys are not allowlisted: the query only reads. */
export function filterOf(raw: unknown): Parsed<Record<string, unknown> | undefined> {
  if (raw === undefined) return good(undefined);
  if (!isObj(raw)) return bad("filter must be an object");
  if (Buffer.byteLength(JSON.stringify(raw), "utf8") > CAPS.filterBytes) return bad(`filter must be at most ${CAPS.filterBytes} bytes`);
  if (depthOf(raw) > CAPS.filterDepth) return bad(`filter nests at most ${CAPS.filterDepth} levels`);
  return good(raw);
}

export function sortsOf(raw: unknown): Parsed<Array<Record<string, unknown>> | undefined> {
  if (raw === undefined) return good(undefined);
  if (!Array.isArray(raw) || raw.length > CAPS.sorts) return bad(`sorts must be a list of at most ${CAPS.sorts} sorts`);
  const out: Array<Record<string, unknown>> = [];
  for (const s of raw) {
    if (!isObj(s) || Object.keys(s).some((k) => k !== "property" && k !== "timestamp" && k !== "direction")) return bad("a sort is { property | timestamp, direction }");
    if (s["direction"] !== "ascending" && s["direction"] !== "descending") return bad("a sort direction is ascending or descending");
    const hasProp = s["property"] !== undefined;
    const hasTs = s["timestamp"] !== undefined;
    if (hasProp === hasTs) return bad("a sort names either property or timestamp");
    if (hasProp) {
      if (typeof s["property"] !== "string" || s["property"].trim() === "" || len(s["property"]) > CAPS.propertyName) return bad(`a sort property is 1 to ${CAPS.propertyName} characters`);
      out.push({ property: s["property"], direction: s["direction"] });
    } else {
      if (s["timestamp"] !== "created_time" && s["timestamp"] !== "last_edited_time") return bad("a sort timestamp is created_time or last_edited_time");
      out.push({ timestamp: s["timestamp"], direction: s["direction"] });
    }
  }
  return good(out);
}

export function pageSizeOf(raw: unknown): Parsed<number> {
  if (raw === undefined) return good(CAPS.defaultPageSize);
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > CAPS.pageSize) return bad(`page_size must be a whole number from 1 to ${CAPS.pageSize}`);
  return good(raw);
}

export function cursorOf(raw: unknown): Parsed<string | undefined> {
  if (raw === undefined) return good(undefined);
  if (typeof raw !== "string" || !CURSOR_RE.test(raw)) return bad("start_cursor must be a cursor from a previous answer");
  return good(raw);
}

// ---- the answers: what each route says back ----------------------------------------------------------------------------------

const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
const idOut = (v: unknown): string | null => (typeof v === "string" && ID_RE.test(v) ? v : null);
const time = (v: unknown): string | null => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T[0-9:.]{8,12}(Z|[+-]\d{2}:\d{2})$/.test(v) ? v : null);

/** A Notion page address: https on notion.so or one of its subdomains only. Anything else is left out. */
function pageUrl(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length > 500) return undefined;
  try {
    const u = new URL(v);
    if (u.protocol === "https:" && (u.hostname === "notion.so" || u.hostname.endsWith(".notion.so")) && u.username === "" && u.password === "") return u.toString();
  } catch {
    // fall through
  }
  return undefined;
}

const clip = (s: string): string => (len(s) > CAPS.text ? [...s].slice(0, CAPS.text).join("") : s);
const joinPlain = (v: unknown): string => (Array.isArray(v) ? clip(v.map((x) => (isObj(x) && typeof x["plain_text"] === "string" ? x["plain_text"] : "")).join("")) : "");
const optName = (v: unknown): string | null => (isObj(v) && typeof v["name"] === "string" ? [...v["name"]].slice(0, CAPS.optionName).join("") : null);

/** One property of a returned row, reduced to the accepted set. `undefined` leaves it out (people, files, relation, formula, rollup, created_by, last_edited_by and the rest). */
function reduceProperty(p: unknown): { type: string; value: unknown } | undefined {
  if (!isObj(p) || typeof p["type"] !== "string") return undefined;
  const type = p["type"];
  const v = p[type];
  switch (type) {
    case "title":
    case "rich_text":
      return { type, value: joinPlain(v) };
    case "number":
      return { type, value: typeof v === "number" && Number.isFinite(v) ? v : null };
    case "checkbox":
      return { type, value: bool(v) };
    case "url":
      return { type, value: typeof v === "string" ? v.slice(0, CAPS.url) : null };
    case "select":
    case "status":
      return { type, value: optName(v) };
    case "multi_select":
      return { type, value: Array.isArray(v) ? v.slice(0, CAPS.multiSelect).map(optName).filter((n): n is string => n !== null) : [] };
    case "date":
      if (!isObj(v)) return { type, value: null };
      return { type, value: { start: dateText(v["start"]) ?? null, end: dateText(v["end"]) ?? null, time_zone: typeof v["time_zone"] === "string" && TIME_ZONE_RE.test(v["time_zone"]) ? v["time_zone"] : null } };
    default:
      return undefined;
  }
}

export const answer = {
  created: (j: Record<string, unknown>) => {
    const url = pageUrl(j["url"]);
    return { id: idOut(j["id"]), ...(url !== undefined ? { url } : {}), created_time: time(j["created_time"]) };
  },
  updated: (j: Record<string, unknown>) => ({ id: idOut(j["id"]), last_edited_time: time(j["last_edited_time"]), archived: bool(j["archived"]) }),
  appended: (j: Record<string, unknown>) => {
    const ids = (Array.isArray(j["results"]) ? j["results"] : []).slice(0, CAPS.blocks).map((r) => (isObj(r) ? idOut(r["id"]) : null)).filter((x): x is string => x !== null);
    return { count: ids.length, ids };
  },
  /** ONE page of rows: the answer says whether there is a next page and the caller asks for it. */
  queried: (j: Record<string, unknown>, pageSize: number) => {
    const rows = (Array.isArray(j["results"]) ? j["results"] : []).filter(isObj).slice(0, pageSize).map((r) => {
      const url = pageUrl(r["url"]);
      const props: Array<[string, unknown]> = [];
      if (isObj(r["properties"])) {
        for (const [name, p] of Object.entries(r["properties"])) {
          if (props.length >= CAPS.rowProperties) break;
          if (len(name) > CAPS.propertyName) continue;
          const reduced = reduceProperty(p);
          if (reduced !== undefined) props.push([name, reduced]);
        }
      }
      return { id: idOut(r["id"]), ...(url !== undefined ? { url } : {}), created_time: time(r["created_time"]), last_edited_time: time(r["last_edited_time"]), archived: bool(r["archived"]), properties: Object.fromEntries(props) };
    });
    const next = typeof j["next_cursor"] === "string" && CURSOR_RE.test(j["next_cursor"]) ? j["next_cursor"] : null;
    return { rows, has_more: j["has_more"] === true && next !== null, next_cursor: next };
  },
};
