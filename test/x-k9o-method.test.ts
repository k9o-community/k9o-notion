/**
 * Every operation in openapi.yaml declares `x-k9o-method: "<group>.<verb>"`, the name of its method on the
 * extension handle. The names are valid, none is forbidden and no two operations share one.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const FORM = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;
const FORBIDDEN = ["then", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "__proto__", "toJSON"];
const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

interface Operation {
  readonly where: string;
  readonly operationId: string | null;
  readonly method: string | null;
}

function operations(): Operation[] {
  const lines = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8").split("\n");
  const out: Operation[] = [];
  let inPaths = false;
  let path = "";
  let current: { where: string; operationId: string | null; method: string | null } | null = null;
  const flush = (): void => {
    if (current !== null) out.push(current);
    current = null;
  };
  for (const line of lines) {
    if (/^\S/.test(line)) {
      flush();
      inPaths = /^paths:\s*$/.test(line);
      continue;
    }
    if (!inPaths) continue;
    const p = /^ {2}(\/\S*):\s*$/.exec(line);
    if (p !== null) {
      flush();
      path = p[1] as string;
      continue;
    }
    const m = /^ {4}([a-z]+):\s*$/.exec(line);
    if (m !== null && HTTP_METHODS.includes(m[1] as string)) {
      flush();
      current = { where: `${(m[1] as string).toUpperCase()} ${path}`, operationId: null, method: null };
      continue;
    }
    if (current === null) continue;
    const id = /^ {6}operationId:\s*(\S+)\s*$/.exec(line);
    if (id !== null) current = { ...current, operationId: id[1] as string };
    const x = /^ {6}x-k9o-method:\s*"?([^"\s]*)"?\s*$/.exec(line);
    if (x !== null) current = { ...current, method: x[1] as string };
  }
  flush();
  return out;
}

describe("x-k9o-method", () => {
  const ops = operations();

  test("the reader finds the operations of the spec", () => {
    expect(ops.length).toBe(5);
  });

  test("every operation declares one", () => {
    expect(ops.filter((o) => o.method === null).map((o) => o.where)).toEqual([]);
  });

  test("each name is <group>.<verb> and neither part is forbidden", () => {
    for (const o of ops) {
      const name = o.method ?? "";
      expect([o.where, FORM.test(name)]).toEqual([o.where, true]);
      const [group, verb] = name.split(".") as [string, string];
      expect([o.where, FORBIDDEN.includes(group) || FORBIDDEN.includes(verb)]).toEqual([o.where, false]);
    }
  });

  test("no two operations share a name", () => {
    const names = ops.map((o) => o.method);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });
});
