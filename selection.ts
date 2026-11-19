import { msg } from "./i18n/messages.ts";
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

export const selectionTexts = [
  msg("selection.enter_a_value"),
  msg("selection.only_a_range_accepts_an_upper_endpoint"),
  msg("selection.patterns_require_a_text_field"),
  msg("selection.this_operator_requires_an_ordered_non_null_value"),
  msg("selection.the_upper_endpoint_must_be_at_or_after_the_lower_endpoint"),
  msg("selection.enter_a_text_pattern"),
  msg("selection.a_pattern_cannot_end_with_an_escape"),
];

class SelectionError extends TypeError {
  readonly text;
  constructor(key: string) {
    const text = msg(key);
    super(text.fallback);
    this.text = text;
  }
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
      // Let the outer parse localize defaults while preserving authored errors.
      { error: () => "" },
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
        throw new SelectionError("selection.enter_a_value");
      }
      if (item.option !== "BT" && item.high !== undefined) {
        throw new SelectionError(
          "selection.only_a_range_accepts_an_upper_endpoint",
        );
      }
      if (item.option === "CP") {
        if (
          inner.type !== "string" || storage?.type === "decimal" ||
          storage?.type === "datetime"
        ) {
          throw new SelectionError("selection.patterns_require_a_text_field");
        }
        selectionPattern(item.low);
        return item as Selection<z.output<T>>;
      }
      const low = value(item.low);
      if (low === undefined) {
        throw new SelectionError("selection.enter_a_value");
      }
      if (
        !["EQ", "NE"].includes(item.option) &&
        (low === null || inner.type === "boolean")
      ) {
        throw new SelectionError(
          "selection.this_operator_requires_an_ordered_non_null_value",
        );
      }
      if (item.option === "BT") {
        const high = value(item.high);
        if (high == null || compare(low) > compare(high)) {
          throw new SelectionError(
            "selection.the_upper_endpoint_must_be_at_or_after_the_lower_endpoint",
          );
        }
        return { ...item, low, high } as Selection<z.output<T>>;
      }
      return { sign: item.sign, option: item.option, low } as Selection<
        z.output<T>
      >;
    } catch (error) {
      if (error instanceof z.ZodError) {
        for (const issue of error.issues) {
          context.addIssue({ ...issue, message: issue.message || undefined });
        }
      } else {
        context.addIssue({
          code: "custom",
          ...(error instanceof SelectionError
            ? { params: { text: error.text } }
            : { message: error instanceof Error ? error.message : undefined }),
        });
      }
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
  if (typeof input !== "string") {
    throw new SelectionError("selection.enter_a_text_pattern");
  }
  let result = "";
  for (let index = 0; index < input.length; index++) {
    let char = input[index]!;
    if (char === "\\") {
      char = input[++index]!;
      if (char === undefined) {
        throw new SelectionError(
          "selection.a_pattern_cannot_end_with_an_escape",
        );
      }
    } else if (char === "*" || char === "?") {
      result += char === "*" ? "%" : "_";
      continue;
    }
    result += /[\\%_]/.test(char) ? `\\${char}` : char;
  }
  return result;
}
