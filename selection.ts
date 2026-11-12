import { fieldMetadata, fieldSchemas, z } from "./fields.ts";
import { decimalToScaled } from "./src/values.ts";

export const selectionOptions = [
  "EQ",
  "NE",
  "GT",
  "GE",
  "LT",
  "LE",
  "BT",
  "CP",
] as const;
export type SelectionOption = typeof selectionOptions[number];
export interface Selection<Value = unknown> {
  sign: "I" | "E";
  option: SelectionOption;
  low: Value;
  high?: Value;
}

const elementSymbol = Symbol.for("the8020.db.selection-element");

/** The original semantic field, retained through ordinary Zod clones/wrappers. */
export function selectionElement(schema: z.ZodType): z.ZodType | undefined {
  for (const current of fieldSchemas(schema)) {
    const element =
      (current.def as { [elementSymbol]?: z.ZodType })[elementSymbol];
    if (element) return element;
  }
}

/** SAP-style criteria; validation is shared by screen binding and SQL callers. */
export function selectionSchema<T extends z.ZodType>(
  schema: T,
): z.ZodType<Selection<z.output<T>>[]> {
  const inner = fieldSchemas(schema).at(-1)!;
  if (!["string", "number", "boolean", "enum", "date"].includes(inner.type)) {
    throw new TypeError("Selections require a scalar field");
  }
  const storage = fieldMetadata(schema)?.storage;
  const value = (input: unknown) =>
    schema.parse(
      inner.type === "date" && typeof input === "string"
        ? new Date(input)
        : input,
    );
  const compare = (input: unknown): string | number | bigint => {
    if (storage?.type === "decimal") {
      return decimalToScaled(input as string, storage.precision, storage.scale);
    }
    return input instanceof Date ? input.getTime() : input as string | number;
  };
  const entry = z.strictObject({
    sign: z.enum(["I", "E"]),
    option: z.enum(selectionOptions),
    low: z.unknown(),
    high: z.unknown().optional(),
  }).transform((item, context): Selection<z.output<T>> => {
    try {
      if (!Object.hasOwn(item, "low") || item.low === undefined) {
        throw new TypeError("Enter a value.");
      }
      if (item.option !== "BT" && item.high !== undefined) {
        throw new TypeError("Only a range accepts an upper endpoint.");
      }
      if (item.option === "CP") {
        if (
          inner.type !== "string" || storage?.type === "decimal" ||
          storage?.type === "datetime"
        ) {
          throw new TypeError("Patterns require a text field.");
        }
        selectionPattern(item.low);
        return item as Selection<z.output<T>>;
      }
      const low = value(item.low);
      if (low === undefined) throw new TypeError("Enter a value.");
      if (
        !["EQ", "NE"].includes(item.option) &&
        (low === null || inner.type === "boolean")
      ) {
        throw new TypeError(
          "This operator requires an ordered, non-null value.",
        );
      }
      if (item.option === "BT") {
        const high = value(item.high);
        if (high == null || compare(low) > compare(high)) {
          throw new TypeError(
            "The upper endpoint must be at or after the lower endpoint.",
          );
        }
        return { ...item, low, high } as Selection<z.output<T>>;
      }
      return { sign: item.sign, option: item.option, low } as Selection<
        z.output<T>
      >;
    } catch (error) {
      context.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "Invalid selection",
      });
      return z.NEVER;
    }
  });
  const result = entry.array();
  return result.clone(
    { ...result.def, [elementSymbol]: schema } as typeof result.def,
  );
}

/** * and ? are wildcards; backslash quotes the next character. SQL %/_ are literal. */
export function selectionPattern(input: unknown): string {
  if (typeof input !== "string") throw new TypeError("Enter a text pattern.");
  let result = "";
  for (let index = 0; index < input.length; index++) {
    let char = input[index]!;
    if (char === "\\") {
      char = input[++index]!;
      if (char === undefined) {
        throw new TypeError("A pattern cannot end with an escape.");
      }
    } else if (char === "*" || char === "?") {
      result += char === "*" ? "%" : "_";
      continue;
    }
    result += /[\\%_]/.test(char) ? `\\${char}` : char;
  }
  return result;
}
