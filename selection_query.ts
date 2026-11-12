import { kernelDatabaseBackend } from "@the8020/kernel";
import {
  type SelectQueryBuilder,
  sql,
  type StringReference,
} from "./kysely.ts";
import { fieldMetadata, fieldSchemas, type z } from "./fields.ts";
import {
  type Selection,
  selectionPattern,
  selectionSchema,
} from "./selection.ts";
import { decimalToScaled } from "./src/values.ts";

/** Author-selected column; never take this reference from an untrusted request. */
export function whereSelection<DB, TB extends keyof DB, Row>(
  query: SelectQueryBuilder<DB, TB, Row>,
  column: StringReference<DB, TB> & `${string}.${string}`,
  schema: z.ZodType,
  input: unknown,
): SelectQueryBuilder<DB, TB, Row> {
  if (
    !/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(column) ||
    column.startsWith("selection_values.")
  ) {
    throw new TypeError("Invalid selection column reference");
  }
  const criteria = selectionSchema(schema).parse(input);
  if (!criteria.length) return query;
  const postgres = kernelDatabaseBackend() === "postgresql";
  const storage = fieldMetadata(schema)?.storage;
  const kind = storage?.type ?? fieldSchemas(schema).at(-1)!.type;
  const numeric = ["number", "integer", "float", "decimal"].includes(kind);
  const encode = (value: unknown): unknown => {
    if (value == null) return null;
    if (storage?.type === "decimal") {
      return String(
        decimalToScaled(value as string, storage.precision, storage.scale),
      );
    }
    return value instanceof Date ? value.toISOString() : value;
  };
  const cast = (expression: ReturnType<typeof sql>) => {
    if (kind === "boolean") {
      return postgres
        ? sql`cast(${expression} as boolean)`
        : sql`cast(${expression} as integer)`;
    }
    if (numeric) {
      return postgres
        ? sql`cast(${expression} as numeric)`
        : kind === "decimal" || kind === "integer"
        ? sql`cast(${expression} as integer)`
        : sql`cast(${expression} as real)`;
    }
    if (kind === "date" || kind === "datetime") {
      return postgres ? sql`cast(${expression} as timestamptz)` : expression;
    }
    return expression;
  };
  const ref = sql.ref(column);
  const matches = (entries: Selection[]) => {
    const terms: ReturnType<typeof sql<boolean>>[] = [];
    const equal = entries.filter((item) => item.option === "EQ");
    if (equal.length) {
      const values = JSON.stringify(
        equal.map((item) => encode(item.low)).filter((item) => item !== null),
      );
      const source = postgres
        ? sql`json_array_elements_text(${values}::json) as selection_values(value)`
        : sql`json_each(${values}) as selection_values`;
      terms.push(
        sql<boolean>`coalesce(${ref} in (select ${
          cast(sql`selection_values.value`)
        } from ${source}), false)`,
      );
      if (equal.some((item) => item.low === null)) {
        terms.push(sql<boolean>`${ref} is null`);
      }
    }
    const other = entries.filter((item) => item.option !== "EQ");
    if (other.length) {
      const values = JSON.stringify(
        other.map((item) => ({
          ...item,
          low: item.option === "CP"
            ? selectionPattern(item.low)
            : encode(item.low),
          high: encode(item.high),
        })),
      );
      const source = postgres
        ? sql`json_array_elements(${values}::json) as selection_values(value)`
        : sql`json_each(${values}) as selection_values`;
      const get = (key: string) =>
        postgres
          ? sql`selection_values.value ->> ${key}`
          : sql`json_extract(selection_values.value, ${`$.${key}`})`;
      const low = cast(get("low"));
      const high = cast(get("high"));
      const option = get("option");
      terms.push(sql<boolean>`exists (select 1 from ${source} where
        (${option} = 'NE' and ${ref} is distinct from ${low}) or
        (${option} = 'GT' and ${ref} > ${low}) or
        (${option} = 'GE' and ${ref} >= ${low}) or
        (${option} = 'LT' and ${ref} < ${low}) or
        (${option} = 'LE' and ${ref} <= ${low}) or
        (${option} = 'BT' and ${ref} between ${low} and ${high}) or
        (${option} = 'CP' and lower(cast(${ref} as text)) like lower(${
        get("low")
      }) escape '\\'))`);
    }
    return sql<boolean>`(${sql.join(terms, sql` or `)})`;
  };
  const include = criteria.filter((item) => item.sign === "I");
  const exclude = criteria.filter((item) => item.sign === "E");
  if (include.length) query = query.where(matches(include));
  if (exclude.length) {
    query = query.where(sql<boolean>`not (${matches(exclude)})`);
  }
  return query;
}
