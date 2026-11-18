import { assert, assertEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  kernelDatabaseBackendSymbol,
  kernelInvokeSymbol,
} from "@the8020/kernel";
import { decimal, field, z } from "./fields.ts";
import {
  type Selection,
  selectionElement,
  selectionPattern,
  selectionSchema,
} from "./selection.ts";
import { whereSelection } from "./selection_query.ts";
const bootstrapGlobals = globalThis as unknown as Record<symbol, unknown>;
bootstrapGlobals[kernelDatabaseBackendSymbol] = "sqlite";
const { createDatabase } = await import("./src/runtime.ts");

const criterion = (
  option: Selection["option"],
  low: unknown,
  high?: unknown,
  sign: Selection["sign"] = "I",
): Selection => ({
  sign,
  option,
  low,
  ...(high === undefined ? {} : { high }),
});

Deno.test("selection schema validates typed endpoints, operators, nulls, patterns and serialization", () => {
  const number = selectionSchema(z.number().nullable());
  assertEquals(number.parse([criterion("BT", 1, 2), criterion("EQ", null)]), [
    criterion("BT", 1, 2),
    criterion("EQ", null),
  ]);
  for (
    const input of [
      criterion("BT", 2, 1),
      criterion("BT", 1),
      criterion("EQ", "1"),
      criterion("GT", null),
      criterion("EQ", 1, 2),
      { sign: "I", option: "SQL", low: 1 },
      { sign: "X", option: "EQ", low: 1 },
      { sign: "I", option: "EQ" },
      { ...criterion("EQ", 1), sql: "bad" },
    ]
  ) {
    assertThrows(() => number.parse([input]));
  }
  assertThrows(() =>
    selectionSchema(z.boolean()).parse([criterion("GT", true)])
  );
  assertThrows(() => selectionSchema(z.number()).parse([criterion("CP", "*")]));
  assertThrows(() =>
    selectionSchema(z.enum(["a", "b"])).parse([criterion("EQ", "c")])
  );
  assertThrows(() =>
    selectionSchema(z.string()).parse([criterion("EQ", null)])
  );
  assertThrows(() =>
    selectionSchema(z.string()).parse([criterion("CP", "bad\\")])
  );
  assertThrows(() => selectionSchema(z.object({})));
  assertThrows(() =>
    selectionSchema(decimal(18, 2)).parse([
      criterion("BT", "90071992547409.93", "90071992547409.92"),
    ])
  );
  const source = field(z.string(), { label: "Name" });
  assertEquals(selectionElement(selectionSchema(source).optional()), source);
  const date = selectionSchema(z.date());
  const original = [
    criterion("BT", new Date("2026-01-01Z"), new Date("2026-12-01Z")),
  ];
  assertEquals(date.parse(JSON.parse(JSON.stringify(original))), original);
  assertEquals(selectionPattern("a*?%_\\*\\?\\\\"), "a%_\\%\\_*?\\\\");
});

Deno.test("parameterized selections execute empty, mixed, exclusion, null and escaped pattern semantics", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    "create table items(id integer, name text, enabled integer, amount integer); insert into items values (null,null,null,null),(1,'Alpha',1,125),(2,'beta',0,250),(3,'100%_match',1,375),(4,'literal*x',0,500),(5,'slash\\x',1,625);",
  );
  const globals = globalThis as unknown as Record<symbol, unknown>;
  const previous = globals[kernelInvokeSymbol];
  const previousBackend = globals[kernelDatabaseBackendSymbol];
  globals[kernelDatabaseBackendSymbol] = "sqlite";
  const database = createDatabase<
    {
      items: {
        id: number | null;
        name: string | null;
        enabled: boolean | null;
        amount: string | null;
      };
    }
  >("sqlite");
  const statements: { statement: string; parameters: unknown[] }[] = [];
  globals[kernelInvokeSymbol] = (
    operation: string,
    input: { statement: string; parameters: (string | number)[] },
  ) => {
    assertEquals(operation, "database.execute");
    statements.push(input);
    const rows = sqlite.prepare(input.statement).all(...input.parameters);
    const columns = Object.keys(rows[0] ?? {});
    return Promise.resolve({
      columns,
      rows: rows.map((row) => columns.map((column) => row[column])),
    });
  };
  const read = async (
    criteria: Selection[],
    column: "id" | "name" | "enabled" | "amount" = "id",
    schema: z.ZodType = z.number().nullable(),
  ) =>
    (await whereSelection(
      database.selectFrom("items").select("id").orderBy("id"),
      `items.${column}`,
      schema,
      criteria,
    ).execute()).map((row) => row.id);
  try {
    assertEquals(await read([]), [null, 1, 2, 3, 4, 5]);
    assertEquals(await read([criterion("EQ", 2, undefined, "E")]), [
      null,
      1,
      3,
      4,
      5,
    ]);
    assertEquals(
      await read([criterion("BT", 1, 3), criterion("EQ", 2, undefined, "E")]),
      [1, 3],
    );
    assertEquals(await read([criterion("GT", 2), criterion("LE", 1)]), [
      1,
      3,
      4,
      5,
    ]);
    assertEquals(
      await read([criterion("GE", 2), criterion("LT", 5, undefined, "E")]),
      [5],
    );
    assertEquals(await read([criterion("NE", 2)]), [null, 1, 3, 4, 5]);
    assertEquals(await read([criterion("EQ", null)]), [null]);
    assertEquals(await read([criterion("NE", null)]), [1, 2, 3, 4, 5]);
    assertEquals(await read([criterion("BT", 2, 2)]), [2]);
    const text = z.string().nullable();
    assertEquals(await read([criterion("CP", "a*")], "name", text), [1]);
    assertEquals(await read([criterion("CP", "100%_*")], "name", text), [3]);
    assertEquals(await read([criterion("CP", "literal\\*?")], "name", text), [
      4,
    ]);
    assertEquals(await read([criterion("CP", "slash\\\\?")], "name", text), [
      5,
    ]);
    assertEquals(
      await read(
        [criterion("CP", "*"), criterion("CP", "*match", undefined, "E")],
        "name",
        text,
      ),
      [1, 2, 4, 5],
    );
    assertEquals(
      await read([criterion("EQ", "'); DROP TABLE items;--")], "name", text),
      [],
    );
    assertEquals(await read([criterion("EQ", false)], "enabled", z.boolean()), [
      2,
      4,
    ]);
    assertEquals(
      await read([criterion("BT", "2.50", "5.00")], "amount", decimal(18, 2)),
      [2, 3, 4],
    );
    const many = Array.from(
      { length: 6000 },
      (_, index) => criterion("EQ", index + 1),
    );
    assertEquals(await read(many), [1, 2, 3, 4, 5]);
    assert(statements.at(-1)!.parameters.length < 10);
    assert(
      !statements.some(({ statement }) => statement.includes("DROP TABLE")),
    );
    assertThrows(() =>
      whereSelection(
        database.selectFrom("items").selectAll(),
        "id;delete" as "items.id",
        z.number(),
        [],
      )
    );
  } finally {
    globals[kernelInvokeSymbol] = previous;
    globals[kernelDatabaseBackendSymbol] = previousBackend;
    await database.destroy();
    sqlite.close();
  }
});

Deno.test("PostgreSQL selections compile with bound JSON and typed extraction", async () => {
  const globals = globalThis as unknown as Record<symbol, unknown>;
  const previous = globals[kernelDatabaseBackendSymbol];
  globals[kernelDatabaseBackendSymbol] = "postgresql";
  const database = createDatabase<{ items: { id: number } }>("postgresql");
  try {
    const compiled = whereSelection(
      database.selectFrom("items").selectAll(),
      "items.id",
      z.number(),
      [criterion("EQ", 12), criterion("BT", 2, 4)],
    ).compile();
    assert(compiled.sql.includes("json_array_elements_text($1::json)"));
    assert(compiled.sql.includes("as numeric"));
    assertEquals(compiled.parameters[0], "[12]");
  } finally {
    globals[kernelDatabaseBackendSymbol] = previous;
    await database.destroy();
  }
});

Deno.test("selection endpoints preserve authored errors and use the outer error map for defaults", () => {
  const parse = (scalar: z.ZodType) =>
    selectionSchema(scalar).safeParse([
      criterion("EQ", "a"),
    ], { error: () => "Localized validation" });
  for (
    const scalar of [
      z.string().min(2, "Authored minimum"),
      z.string().refine(() => false, "Authored refinement"),
    ]
  ) {
    const result = parse(scalar);
    assert(!result.success);
    assert(result.error.issues[0]!.message.startsWith("Authored"));
  }
  const result = parse(z.string().min(2));
  assert(!result.success);
  assertEquals(result.error.issues[0]!.message, "Localized validation");
});
