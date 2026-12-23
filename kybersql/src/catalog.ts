// The functions of one schema as KyberAPI (serve.ts) exposes them: each one's arguments by name and
// type, what its result is, and whether it only reads, which is whether it can be called live, read
// from the catalog. And their TypeScript declarations, which the browser client (browser.ts) takes as
// its type parameter, from Reylo's analysis of the statement each call runs: which columns can be
// null, how many rows come back and the shape of the JSON a function builds, a SQL function's body
// read as the query it is.
import { analyze, type TypeDefs } from "reylo";
import type { Sql } from "./compat.ts";

export interface Column {
  name: string;
  type: number;
}

export interface PgType {
  oid: number;
  /** As `format_type` prints it, schema-qualified where the search path would not find it. */
  name: string;
  typtype: string;
  /** An array's element type; 0 for any other type. */
  elem: number;
  /** What an array's text puts between two elements. */
  delim: string;
  /** A domain's base type. */
  base: number;
  /** An enum's labels, in order. */
  labels: string[] | null;
  /** A composite type's columns. */
  columns: Column[] | null;
}

export interface Arg {
  name: string;
  type: number;
  /** It has a default, so a call may leave it out. */
  optional: boolean;
}

/**
 * `rows`: a set of rows (`RETURNS TABLE`, `SETOF` a table or composite), a JSON array of objects.
 * `values`: a set of one value each (`SETOF integer`), a JSON array of values. `row`: one row (a
 * composite, or OUT parameters), an object. `value`: one value.
 */
export type ResultKind = "rows" | "values" | "row" | "value";

/** What Reylo found of a call's statement: a parameter for each argument, in order, and its result. */
export interface Described {
  params: TypeDefs.Param[];
  result: TypeDefs.TableType;
  /** The named types the `ref`s of `params` and `result` point to. */
  types: Record<string, TypeDefs.Type>;
}

export interface Fn {
  name: string;
  args: Arg[];
  kind: ResultKind;
  /** The columns its statement answers, in order: a set of values and a value are one, `v`. */
  columns: Column[];
  /** STABLE or IMMUTABLE, so a live call can rerun it as often as commits ask. */
  live: boolean;
  comment: string | null;
  described: Described;
}

export interface Catalog {
  schema: string;
  functions: Map<string, Fn>;
  types: Map<number, PgType>;
  /** The functions the server cannot expose, each with why. */
  refused: string[];
}

const RECORD = 2249;

/** The functions of `schema`, read over `sql` and each call's statement analyzed by Reylo at `url`, the same database. */
export async function readCatalog(sql: Sql, url: string, schema: string): Promise<Catalog> {
  const rows = await sql.unsafe<
    { name: string; set: boolean; volatility: string; result: number; argnames: string[]; argmodes: string[]; argtypes: number[]; ndefaults: number; comment: string | null }[]
  >(
    `select p.proname as name, p.proretset as set, p.provolatile::text as volatility, p.prorettype as result,
       coalesce(p.proargnames, '{}') as argnames, coalesce(p.proargmodes::text[], '{}') as argmodes,
       coalesce(p.proallargtypes, p.proargtypes::oid[]) as argtypes, p.pronargdefaults as ndefaults,
       obj_description(p.oid, 'pg_proc') as comment
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = $1 and p.prokind = 'f'
     order by p.proname, p.oid`,
    [schema],
  );
  const refused: string[] = [];
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.name, (counts.get(r.name) ?? 0) + 1);
  const found: { r: (typeof rows)[number]; inputs: Arg[]; outputs: Column[] }[] = [];
  for (const r of rows) {
    if (counts.get(r.name)! > 1) {
      if (!refused.some((x) => x.startsWith(`${r.name}:`))) refused.push(`${r.name}: overloaded, and a call names its arguments, not their types`);
      continue;
    }
    const inputs: Arg[] = [];
    const outputs: Column[] = [];
    let why: string | null = null;
    r.argtypes.forEach((type, i) => {
      const mode = r.argmodes[i] ?? "i";
      const name = r.argnames[i] ?? "";
      if (mode === "v") why = "VARIADIC";
      if (mode === "i" || mode === "b" || mode === "v") {
        if (!name) why = "an argument with no name";
        inputs.push({ name, type, optional: false });
      }
      if (mode === "o" || mode === "b" || mode === "t") outputs.push({ name, type });
    });
    if (why) {
      refused.push(`${r.name}: ${why}, and a call names its arguments`);
      continue;
    }
    inputs.forEach((a, i) => (a.optional = i >= inputs.length - r.ndefaults));
    found.push({ r, inputs, outputs });
  }
  const types = await readTypes(sql, [...new Set(found.flatMap(({ r, inputs, outputs }) => [r.result, ...[...inputs, ...outputs].map((a) => a.type)]))]);
  const functions = new Map<string, Fn>();
  for (const { r, inputs, outputs } of found) {
    // Two OUT columns or more make the result a record of them; one makes it that column's type.
    const columns = r.result === RECORD && outputs.length > 1 ? outputs : baseOf(types, r.result)?.columns;
    if (r.result === RECORD && !columns) {
      refused.push(`${r.name}: returns a record with no column list`);
      continue;
    }
    const kind: ResultKind = columns ? (r.set ? "rows" : "row") : r.set ? "values" : "value";
    const fn = { name: r.name, args: inputs, kind, columns: columns ?? [{ name: "v", type: r.result }], live: r.volatility !== "v", comment: r.comment };
    // Every argument, each a parameter Reylo names by its place, cast to its type as a call casts it.
    const d = await analyze({ sql: callText(schema, fn, inputs, (a, i) => `:a${i}::${types.get(a.type)!.name}`), url });
    if (d.diagnostics.length > 0) {
      refused.push(`${r.name}: ${d.diagnostics.map((x) => x.message).join("; ")}`);
      continue;
    }
    const params = inputs.map((_, i) => d.params.find((p) => p.name === `a${i}`)!);
    functions.set(r.name, { ...fn, described: { params, result: d.result, types: d.types ?? {} } });
  }
  return { schema, functions, types, refused };
}

/**
 * The statement a call runs: the function's arguments by name, each as `value` writes it, so the
 * statement names the function as written and Postgres can inline a SQL function's body into it.
 * A set of rows and a row are read as their columns, a value as `v`.
 */
export function callText(schema: string, fn: Pick<Fn, "name" | "kind">, args: Arg[], value: (a: Arg, i: number) => string): string {
  const call = `${ident(schema)}.${ident(fn.name)}(${args.map((a, i) => `${ident(a.name)} => ${value(a, i)}`).join(", ")})`;
  return { rows: `select * from ${call}`, row: `select * from ${call}`, values: `select v from ${call} as f(v)`, value: `select ${call} as v` }[fn.kind];
}

function ident(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** The type `oid` is, or the one under it where it is a domain. */
export function baseOf(types: Map<number, PgType>, oid: number): PgType | undefined {
  let t = types.get(oid);
  while (t?.typtype === "d") t = types.get(t.base);
  return t;
}

/** The types named, and every type they name in turn: elements, bases, columns. */
async function readTypes(sql: Sql, oids: number[]): Promise<Map<number, PgType>> {
  const types = new Map<number, PgType>();
  let next = oids;
  while (next.length > 0) {
    const rows = await sql.unsafe<PgType[]>(
      `select t.oid, format_type(t.oid, null) as name, t.typtype::text as typtype, t.typbasetype as base, t.typdelim::text as delim,
         case when exists (select from pg_type e where e.typarray = t.oid) then t.typelem else 0 end as elem,
         case when t.typtype = 'e' then array(select e.enumlabel::text from pg_enum e where e.enumtypid = t.oid order by e.enumsortorder) end as labels,
         case when t.typrelid <> 0 then (
           select coalesce(json_agg(json_build_object('name', a.attname, 'type', a.atttypid::int8) order by a.attnum), '[]')
           from pg_attribute a where a.attrelid = t.typrelid and a.attnum > 0 and not a.attisdropped) end as columns
       from pg_type t where t.oid = any($1::oid[])`,
      [next],
    );
    for (const t of rows) types.set(t.oid, t);
    next = [...new Set(rows.flatMap((t) => [t.elem, t.base, ...(t.columns ?? []).map((c) => c.type)]))].filter((o) => o !== 0 && !types.has(o));
  }
  return types;
}

// ---------------------------------------------------------------------------------------------

/** The TypeScript for a catalog's functions: `Api`, which `connect<Api>()` takes. */
export function declarations(c: Catalog): string {
  const out = [
    `// The functions of the ${c.schema} schema, as KyberAPI reads them. Generated: do not edit.`,
    "export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };",
    "",
    "export interface Api {",
  ];
  for (const fn of c.functions.values()) {
    if (fn.comment) out.push(`  /** ${fn.comment.replace(/\*\//g, "*\\/").split("\n").join("\n   * ")} */`);
    const ts = new Wire(c.types, fn.described.types);
    const args = fn.args.map((a, i) => `${key(a.name)}${a.optional ? "?" : ""}: ${ts.slot(fn.described.params[i]!, a.type)}`).join("; ");
    out.push(`  ${key(fn.name)}: { args: { ${args}${args ? " " : ""}}; result: ${resultType(ts, fn)}; live: ${fn.live} };`);
  }
  out.push("}", "");
  return out.join("\n");
}

/** What a call answers, as `shape` (serve.ts) makes it of the statement's rows. */
function resultType(ts: Wire, fn: Fn): string {
  const { cardinality, columns } = fn.described.result;
  const slot = (i: number) => ts.slot(columns[i]!, fn.columns[i]!.type);
  const row = () => `{ ${columns.map((c, i) => `${key(c.name)}: ${slot(i)}`).join("; ")} }`;
  switch (fn.kind) {
    case "rows":
      return `${row()}[]`;
    case "row":
      return cardinality === "one" ? row() : union([row(), "null"]);
    case "values":
      return array(slot(0));
    case "value":
      return cardinality === "one" ? slot(0) : union([slot(0), "null"]);
  }
}

/**
 * Reylo's types as TypeScript for the JSON KyberAPI writes, and reads as arguments: an array type is
 * an array and a composite an object of its fields, as `readersOf` and `encode` (serve.ts) have them
 * by the same catalog types. An int8, a numeric and a bytea are their text, and so is any type
 * postgres.js leaves as text, such as a point, which Reylo holds as its parts. A float is a number, or
 * the text of one JSON has no number for.
 */
class Wire {
  private readonly types: Map<number, PgType>;
  private readonly named: Record<string, TypeDefs.Type>;
  private readonly open = new Set<string>();
  constructor(types: Map<number, PgType>, named: Record<string, TypeDefs.Type>) {
    this.types = types;
    this.named = named;
  }

  /** A slot whose values are of the Postgres type `oid`. */
  slot(s: TypeDefs.Slot, oid: number): string {
    const t = this.type(s.type, oid);
    return s.nullable && t !== "unknown" ? union([t, "null"]) : t;
  }

  private type(t: TypeDefs.Type, oid: number): string {
    switch (t.kind) {
      case "boolean":
        return "boolean";
      case "integer":
        return (t.bits ?? 64) <= 32 ? "number" : "string";
      case "float":
        return union(["number", ...(t.nan ? ['"NaN"'] : []), ...(t.infinity ? ['"Infinity"', '"-Infinity"'] : [])]);
      case "enum":
        return union(t.values.map((v) => this.literal(t.type, v.value, oid)));
      case "literal":
        return this.literal(t.type, t.value, oid);
      case "array": {
        const elem = baseOf(this.types, oid)?.elem;
        return elem ? array(this.slot(t.element, elem)) : "string";
      }
      case "struct": {
        const columns = baseOf(this.types, oid)?.columns;
        if (!columns) return "string";
        return `{ ${t.fields.flatMap((f) => ("name" in f ? [`${key(f.name)}${f.optional ? "?" : ""}: ${this.slot(f, columns.find((c) => c.name === f.name)?.type ?? 0)}`] : [])).join("; ")} }`;
      }
      case "json":
        return t.schema ? fromSchema(t.schema) : "Json";
      case "union":
        return union(t.members.map((m) => this.type(m, oid)));
      case "intersection":
        return t.members.map((m) => paren(this.type(m, oid))).join(" & ");
      case "ref": {
        const name = t.ref.slice("#/types/".length);
        const to = this.named[name];
        if (!to || this.open.has(name)) return "unknown";
        this.open.add(name);
        try {
          return this.type(to, oid);
        } finally {
          this.open.delete(name);
        }
      }
      case "opaque":
        // A function that returns void answers null.
        return t.label === "void" ? "null" : "string";
      case "null":
        return "null";
      case "never":
        return "never";
      case "unknown":
        return "unknown";
      default:
        return "string";
    }
  }

  /** One value of `type`, which a string, a boolean or a number JSON writes as it is can be in full; any other is its type. */
  private literal(type: TypeDefs.Type, value: string, oid: number): string {
    const base = this.type(type, oid);
    if (type.kind === "string") return JSON.stringify(value);
    if (base === "boolean" && (value === "true" || value === "false")) return value;
    if (base === "number" && type.kind === "integer") return value;
    return base;
  }
}

/** A JSON Schema, of JSON a function built, as TypeScript: what Reylo states of a `json` or `jsonb` it returns. */
function fromSchema(schema: unknown): string {
  if (schema === false) return "never";
  if (typeof schema !== "object" || schema === null) return "Json";
  const s = schema as Record<string, unknown>;
  if ("const" in s) return JSON.stringify(s.const);
  if (Array.isArray(s.enum)) return union(s.enum.map((v) => JSON.stringify(v)));
  if (Array.isArray(s.anyOf)) return union(s.anyOf.map(fromSchema));
  if (Array.isArray(s.oneOf)) return union(s.oneOf.map(fromSchema));
  if (Array.isArray(s.allOf)) return s.allOf.map((x) => paren(fromSchema(x))).join(" & ");
  if (s.type === undefined) return "Json";
  return union((Array.isArray(s.type) ? s.type : [s.type]).map((type) => {
    switch (type) {
      case "null":
        return "null";
      case "boolean":
        return "boolean";
      case "integer":
      case "number":
        return "number";
      case "string":
        return "string";
      case "array":
        return arraySchema(s);
      case "object":
        return objectSchema(s);
      default:
        return "Json";
    }
  }));
}

function arraySchema(s: Record<string, unknown>): string {
  const prefix = Array.isArray(s.prefixItems) ? s.prefixItems : [];
  if (prefix.length === 0) return s.items === false ? "[]" : array(s.items === undefined ? "Json" : fromSchema(s.items));
  const min = typeof s.minItems === "number" ? s.minItems : 0;
  const elements = prefix.map((x, i) => `${fromSchema(x)}${i >= min ? "?" : ""}`);
  if (s.items !== false) elements.push(`...${array(s.items === undefined ? "Json" : fromSchema(s.items))}`);
  return `[${elements.join(", ")}]`;
}

function objectSchema(s: Record<string, unknown>): string {
  const properties = (typeof s.properties === "object" && s.properties) || {};
  const required = new Set(Array.isArray(s.required) ? (s.required as string[]) : []);
  const fields = Object.entries(properties).map(([k, v]) => `${key(k)}${required.has(k) ? "" : "?"}: ${fromSchema(v)}`);
  const extra = [...Object.values((typeof s.patternProperties === "object" && s.patternProperties) || {}), ...(s.additionalProperties === false ? [] : [s.additionalProperties ?? true])];
  const object = `{ ${fields.join("; ")}${fields.length ? " " : ""}}`;
  if (extra.length === 0) return object;
  const rest = `{ [key: string]: ${union(extra.map((x) => (x === true ? "Json" : fromSchema(x))))} }`;
  // An intersection, since an index signature in the same object would have to hold each field's type, `undefined` of an optional one too.
  return fields.length > 0 ? `${object} & ${rest}` : rest;
}

/** The members of a union, each once, a union among them taken apart; any JSON at all where one is. */
function union(members: string[]): string {
  const unique = [...new Set(members.flatMap((m) => split(m, "|")))];
  return unique.length === 0 ? "never" : unique.includes("Json") ? "Json" : unique.join(" | ");
}

function array(element: string): string {
  return `${paren(element)}[]`;
}

/** `t`, in parentheses where an operator outside any brackets would bind wrongly beside `[]` or `&`. */
function paren(t: string): string {
  return split(t, "|").length > 1 || split(t, "&").length > 1 ? `(${t})` : t;
}

/** `t` cut at each ` op ` outside brackets and strings. */
function split(t: string, op: "|" | "&"): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if ("{[(".includes(c)) depth++;
    else if ("}])".includes(c)) depth--;
    else if (depth === 0 && c === op && t[i - 1] === " " && t[i + 1] === " ") {
      parts.push(t.slice(start, i - 1));
      start = i + 2;
    }
  }
  parts.push(t.slice(start));
  return parts;
}

function key(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);
}
