import ts from "typescript";

import {
  ACCESS_REASON_MIN_LENGTH,
  ACCESS_SHARED_DIRS,
  accessEffectProblems,
  isWritingFunction,
  readAccessRoutes,
  type AccessFunctions,
  type ReasonList,
} from "@/lib/doors/access-checks";
import { basenameOf, type SourceFiles } from "@/lib/doors/readers/source-files";

/**
 * Does every door that writes ask whether the writes are open (Dev #453,
 * contract 24x.4)? A frame file: the same in every Lab, read by
 * `tests/unit/pause-doors.test.ts`. The Lab's lists stand in
 * `src/server/pause-open-doors.ts`.
 *
 * It finds the server actions and routes by itself, so a new one cannot be
 * forgotten, and follows the names a door uses to `writesClosed` or
 * `assertWritesOpen` (src/lib/access/maintenance.ts), also through `pausedCode`,
 * `jobMayRun` and helpers of the Lab.
 *
 * WHAT IT CANNOT SEE: it reads text. ONE question anywhere on the way is enough
 * for it, also one that comes after the write, stands in a branch that does not
 * run, or is not obeyed. So a function that lost its question before the write
 * and still asks later stays green here. The order is not judged on purpose: the
 * write often lies in a helper, in a callback or in the shared package, and the
 * question in a door or a helper, so the order of the lines is not the order of
 * the run. A check that only looked right would be trusted.
 *
 * The proof is a run on real rows: `tests/db/pause.db.test.ts` calls every
 * writing function of the manifest with closed writes, wants `maintenance`, and
 * compares every row. A mail or a call that went out is no row. That, writes that
 * close during a long run, and routes outside of the manifest need tests of their
 * own (docs/ACCESS-LISTS.md, step 2).
 */
export interface PauseCheckInput {
  files: SourceFiles;
  /** `FUNCTIONS` of the manifest. */
  functions: AccessFunctions;
  /** `SCREEN_HELPERS` of the manifest: actions that change no data. */
  screenHelpers?: ReasonList;
  /** `PAUSE_OPEN_DOORS`. */
  open: Readonly<
    Record<string, { why: string; reason: string; replay: string }>
  >;
  /** `PAUSE_SAVES_NOTHING`. */
  savesNothing?: ReasonList;
  /** `PAUSE_NO_OWN_GUARD`. */
  noOwnGuard?: ReasonList;
}

/** Contract 24x.4 knows these two. They stand here, so that no Lab adds a third. */
const WHY: readonly string[] = ["outsider-says-no", "cannot-be-repeated"];

const SERVICES = "src/server/services";
const GUARD = {
  name: "the guard",
  effect: "outward" as const,
  modules: ["src/lib/access/maintenance"],
  harmless: [
    "closeWrites",
    "openWrites",
    "forgetMaintenance",
    // The list of the two writes that do not ask: naming it is no question.
    "PAUSE_EXCEPTIONS",
  ],
};

/**
 * Not followed on the way to the guard. The registry holds the hooks of every
 * type, and after the commit they start the runner for The Brain, which asks for
 * its own requests. By then the row is saved, so that question guards no write.
 * Followed, it would make every function that names the registry look guarded.
 * The runner itself (`brain-follow.ts`) is followed: a door that only starts it
 * needs no other guard.
 */
const ASKS_TOO_LATE: readonly string[] = [
  "src/lib/access/registry.ts",
  "src/lib/access/brain-marks.ts",
];

const has = (record: object | undefined, key: string): boolean =>
  record !== undefined && Object.hasOwn(record, key);
const isReason = (text: unknown): boolean =>
  typeof text === "string" && text.trim().length >= ACCESS_REASON_MIN_LENGTH;

type Entry = AccessFunctions[string];
const restOf = (entry: Entry): { method: string; path: string } | null =>
  entry.rest && "path" in entry.rest
    ? { method: entry.rest.method.toUpperCase(), path: entry.rest.path }
    : null;
const actionOf = (entry: Entry): string | null =>
  entry.screen && "action" in entry.screen ? entry.screen.action : null;
const levelOf = (entry: Entry): string | null =>
  entry.access && "level" in entry.access ? entry.access.level : null;

/** Why this function cannot be one that saves nothing. `null` = it can. */
function savesSomething(entry: Entry): string | null {
  const level = levelOf(entry);
  if (level === "change" || level === "own") return "it changes the thing";
  if (entry.access?.kind === "create") return "it creates a thing";
  if (entry.humanOnly === true) return "only a person may do it";
  if (entry.effects?.includes("outward")) return "it acts outside";
  const method = restOf(entry)?.method ?? "POST";
  return method === "POST" || method === "GET" ? null : `it is a ${method}`;
}

/* ------------------------------------------------------------- reading the code */

const parse = (file: string, text: string): ts.SourceFile =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);

const startsAsAction = (statements: readonly ts.Statement[]): boolean => {
  for (const statement of statements) {
    if (
      !ts.isExpressionStatement(statement) ||
      !ts.isStringLiteral(statement.expression)
    )
      return false;
    if (statement.expression.text === "use server") return true;
  }
  return false;
};

/** An action written inside a page or a component. */
function holdsAction(node: ts.Node): boolean {
  if (ts.isBlock(node) && startsAsAction(node.statements)) return true;
  return ts.forEachChild(node, holdsAction) ?? false;
}

/** Every value a file exports by name. */
function exportsOf(source: ts.SourceFile): string[] {
  return source.statements.flatMap((statement) => {
    if (ts.isExportAssignment(statement)) return ["default"];
    if (ts.isExportDeclaration(statement)) {
      const { exportClause } = statement;
      if (statement.isTypeOnly) return [];
      return exportClause && ts.isNamedExports(exportClause)
        ? exportClause.elements
            .filter((one) => !one.isTypeOnly)
            .map((one) => one.name.text)
        : ["*"];
    }
    const words = ts.canHaveModifiers(statement)
      ? (ts.getModifiers(statement) ?? []).map((one) => one.kind)
      : [];
    if (!words.includes(ts.SyntaxKind.ExportKeyword)) return [];
    if (ts.isFunctionDeclaration(statement))
      return words.includes(ts.SyntaxKind.DefaultKeyword)
        ? ["default"]
        : [statement.name?.text ?? "default"];
    if (!ts.isVariableStatement(statement)) return [];
    return statement.declarationList.declarations.flatMap(({ name }) =>
      ts.isIdentifier(name)
        ? [name.text]
        : name.elements.flatMap((one) =>
            ts.isBindingElement(one) && ts.isIdentifier(one.name)
              ? [one.name.text]
              : [],
          ),
    );
  });
}

/** `export const { GET, POST } = x;` as `export const GET = x; export const POST = x;`: the shared reader follows only that. */
function unpacked(file: string, text: string): string {
  if (!/\bexport\s+const\s*\{/.test(text)) return text;
  const source = parse(file, text);
  let out = text;
  for (const statement of [...source.statements].reverse()) {
    if (!ts.isVariableStatement(statement)) continue;
    const [declared] = statement.declarationList.declarations;
    if (
      declared?.initializer === undefined ||
      !ts.isObjectBindingPattern(declared.name)
    )
      continue;
    const from = declared.initializer.getText(source);
    const single = declared.name.elements
      .map((one) => `export const ${one.name.getText(source)} = ${from};`)
      .join("\n");
    out =
      out.slice(0, statement.getStart(source)) +
      single +
      out.slice(statement.getEnd());
  }
  return out;
}

const DOORS = "__pause__";

/**
 * Which of these exports reach the guard? Asked from the shared reader of
 * `doors`, which follows a function to a door that acts outside: here the guard
 * is that door, and one file beside the source names every export to follow.
 */
function guardedAmong(
  files: SourceFiles,
  places: readonly { file: string; name: string }[],
): boolean[] {
  const id = (index: number) => `door${index}`;
  const text = places
    .map(
      ({ file, name }, index) =>
        `export { ${name} as ${id(index)} } from "@/${file.replace(/^src\//, "").replace(/\.[cm]?[jt]sx?$/, "")}";`,
    )
    .join("\n");
  const problems = accessEffectProblems(
    Object.fromEntries(
      places.map((_, index) => [
        id(index),
        { service: "doors", scopes: [] } as unknown as Entry,
      ]),
    ),
    {
      files: {
        list: (dir) => (dir === DOORS ? ["doors.ts"] : files.list(dir)),
        read: (file) => {
          if (file === `${DOORS}/doors.ts`) return text;
          return ASKS_TOO_LATE.includes(file)
            ? ""
            : unpacked(file, files.read(file));
        },
      },
      dirs: ["src", DOORS],
      servicesDir: DOORS,
      doors: [GUARD],
    },
  );
  const reached = new Set(
    problems.flatMap(
      (one) => /\b(door\d+) calls the guard\b/.exec(one)?.[1] ?? [],
    ),
  );
  return places.map((_, index) => reached.has(id(index)));
}

/* ----------------------------------------------------------- the access routes */

const ROUTE_GUARD = "src/server/access/maintenance";
/**
 * What the shared handlers are given, and the wrapper that asks: a proof about the
 * organisation it names, the transactions and the platform right before a write.
 * `onChanged` starts the deliverer, which has to ask for itself.
 */
const WRAPPED: Readonly<Record<string, string>> = {
  onChanged: "outsideRequest",
  caller: "callerMayWrite",
  emergency: "callerMayWrite",
  service: "serviceMayWrite",
  transaction: "routeTransaction",
  platform: "platformMayWrite",
};

/** The names a file imports from the guard of the access routes. */
function fromRouteGuard(file: string, source: ts.SourceFile): Set<string> {
  const here = file.split("/").slice(0, -1).join("/");
  const names = new Set<string>();
  for (const one of source.statements) {
    if (
      !ts.isImportDeclaration(one) ||
      !ts.isStringLiteral(one.moduleSpecifier)
    )
      continue;
    const from = one.moduleSpecifier.text;
    if (
      from !== `@/${ROUTE_GUARD.replace(/^src\//, "")}` &&
      !(from === "./maintenance" && `${here}/maintenance` === ROUTE_GUARD)
    )
      continue;
    const bindings = one.importClause?.namedBindings;
    if (bindings !== undefined && ts.isNamedImports(bindings))
      for (const { name, propertyName } of bindings.elements)
        // Only under its own name: a renamed one would hide which wrapper it is.
        if (propertyName === undefined) names.add(name.text);
  }
  return names;
}

/**
 * The shared handlers of the access routes write, and know nothing of the pause.
 * Each set they come in has to pass `guarded`, and what they are given its
 * wrapper (`WRAPPED`), or lists change while the organisation moves. The reader
 * above cannot see it: the three sets lie in one object, and one that asks makes
 * the whole file look good.
 */
function accessRouteGuardProblems(
  file: string,
  source: ts.SourceFile,
): string[] {
  const problems: string[] = [];
  const trusted = fromRouteGuard(file, source);
  const wrappedBy = (node: ts.Node | undefined, name: string): boolean =>
    node !== undefined &&
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === name &&
    trusted.has(name);
  const made = new Set<string>();
  const uses: ts.Identifier[] = [];

  const walk = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "createAccessRoutes"
    ) {
      const { parent } = node;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
        made.add(parent.name.text);
      else
        problems.push(
          `${file} hands the shared access routes on where this check cannot follow them; keep them in one constant and wrap each set in guarded`,
        );
      const [config] = node.arguments;
      const given =
        config !== undefined && ts.isObjectLiteralExpression(config)
          ? config.properties
          : [];
      for (const [name, wrapper] of Object.entries(WRAPPED)) {
        const member = given.find((one) => one.name?.getText(source) === name);
        const value =
          member !== undefined && ts.isPropertyAssignment(member)
            ? member.initializer
            : undefined;
        if (!wrappedBy(value, wrapper))
          problems.push(
            `${file}: "${name}" of the access routes does not pass ${wrapper} of ${ROUTE_GUARD}.ts`,
          );
      }
    }
    if (ts.isIdentifier(node)) uses.push(node);
    ts.forEachChild(node, walk);
  };
  walk(source);

  for (const use of uses) {
    const { parent } = use;
    if (
      !made.has(use.text) ||
      (ts.isVariableDeclaration(parent) && parent.name === use)
    )
      continue;
    // `x.routes` and `{ routes: … }` are names of something else.
    if (ts.isPropertyAccessExpression(parent) && parent.name === use) continue;
    if (ts.isPropertyAssignment(parent) && parent.name === use) continue;
    const set =
      ts.isPropertyAccessExpression(parent) && parent.expression === use
        ? parent
        : use;
    if (
      wrappedBy(set.parent, "guarded") &&
      (set.parent as ts.CallExpression).arguments[0] === set
    )
      continue;
    problems.push(
      `${file}: ${set.getText(source)} of the access routes does not pass guarded of ${ROUTE_GUARD}.ts`,
    );
  }
  return problems;
}

/* ------------------------------------------------------------------- the check */

interface Door {
  key: string;
  file: string;
  name: string;
  /** A handler that reads by its method. */
  reads: boolean;
  /** The functions of the manifest this door belongs to. */
  of: string[];
}

export function pauseProblems(input: PauseCheckInput): string[] {
  const { files, functions, open, savesNothing, noOwnGuard } = input;
  const problems: string[] = [];
  const say = (text: string) => void problems.push(`(pause) ${text}`);
  const named = Object.entries(functions);

  const sources = files
    .list("src")
    .map((name) => `src/${name.replaceAll("\\", "/")}`)
    .filter((name) => /\.[cm]?[jt]sx?$/.test(name) && !/\.d\.ts$/.test(name));

  const doors: Door[] = [];
  for (const file of sources) {
    if (ACCESS_SHARED_DIRS.some((dir) => file.startsWith(`${dir}/`))) continue;
    const text = files.read(file);
    if (text.includes("createAccessRoutes"))
      accessRouteGuardProblems(file, parse(file, text)).forEach(say);
    if (!text.includes("use server")) continue;
    const source = parse(file, text);
    if (!startsAsAction(source.statements)) {
      if (holdsAction(source))
        say(
          `${file} holds an action inside another function, where this check cannot follow it; move it into a file that begins with "use server"`,
        );
      continue;
    }
    for (const name of exportsOf(source))
      doors.push({
        key: `${file}#${name}`,
        file,
        name,
        reads: false,
        of: named.filter(([, one]) => actionOf(one) === name).map(([id]) => id),
      });
  }
  for (const { method, path, file = "" } of readAccessRoutes({ files })) {
    if (method === null) {
      say(
        `${path} (${file}) has no handler this check can read; export it by name`,
      );
      continue;
    }
    doors.push({
      key: `${method} ${path}`,
      file,
      name: method,
      reads: method === "GET" || method === "HEAD",
      of: named
        .filter(([, one]) => {
          const rest = restOf(one);
          return rest !== null && rest.path === path && rest.method === method;
        })
        .map(([id]) => id),
    });
  }
  for (const dir of ["src/pages/api", "pages/api"])
    if (files.list(dir).length > 0)
      say(
        `${dir} holds routes of the old router, which this check cannot read`,
      );

  const services = named.map(([id, entry]) => ({
    file:
      sources.find(
        (file) =>
          file.startsWith(`${SERVICES}/`) &&
          basenameOf(file).replace(/\.[cm]?[jt]sx?$/, "") === entry.service,
      ) ?? `${SERVICES}/${entry.service}.ts`,
    name: id,
  }));
  const reached = guardedAmong(files, [...services, ...doors]);
  const serviceAsks = new Set(
    named.filter((_, index) => reached[index]).map(([id]) => id),
  );
  const doorAsks = new Set(
    doors.filter((_, index) => reached[services.length + index]),
  );

  /** Guarded by all of its doors instead of the service: only when nothing else can call the service. */
  const everyDoorAsks = (id: string, entry: Entry): boolean => {
    const mine = doors.filter((door) => door.of.includes(id));
    const rest = restOf(entry);
    const covered =
      (actionOf(entry) === null || mine.some((one) => one.key.includes("#"))) &&
      (rest === null ||
        mine.some((one) => one.key === `${rest.method} ${rest.path}`));
    const byPage = entry.screen !== undefined && "page" in entry.screen;
    const toolAlone =
      entry.mcp !== undefined && "tool" in entry.mcp && rest === null;
    return (
      mine.length > 0 &&
      covered &&
      !byPage &&
      !toolAlone &&
      mine.every((door) => doorAsks.has(door))
    );
  };

  /** Functions whose doors must ask, because the function does not stay open. */
  const asks = new Set<string>();
  const usedNothing = new Set<string>();
  for (const [id, entry] of named) {
    if (!isWritingFunction(id, entry) || has(open, id)) continue;
    if (serviceAsks.has(id) || everyDoorAsks(id, entry)) {
      asks.add(id);
      continue;
    }
    if (has(savesNothing, id)) {
      usedNothing.add(id);
      const why = savesSomething(entry);
      if (why !== null) say(`${id} cannot save nothing: ${why}`);
      continue;
    }
    say(
      `${id} writes, but neither its service nor every one of its doors asks whether the writes are open (assertWritesOpen, pausedCode)`,
    );
  }

  const usedGuard = new Set<string>();
  for (const door of doors) {
    if (door.reads || doorAsks.has(door) || has(open, door.key)) continue;
    if (door.of.length > 0) {
      // The function was judged above. Left is a door that goes past the service that asks.
      if (door.of.some((id) => asks.has(id)))
        say(
          `${door.key} belongs to ${door.of.join(", ")} and does not ask whether the writes are open`,
        );
      continue;
    }
    if (door.key.includes("#")) {
      if (!has(input.screenHelpers, door.name))
        say(`the action ${door.key} does not ask whether the writes are open`);
      continue;
    }
    const line = [door.key, door.key.replace(/^\w+ /, "")].find((key) =>
      has(noOwnGuard, key),
    );
    if (line === undefined)
      say(`the route ${door.key} does not ask whether the writes are open`);
    else usedGuard.add(line);
  }

  for (const [key, { why, reason, replay }] of Object.entries(open)) {
    const entry = has(functions, key) ? functions[key] : undefined;
    const door = doors.find((one) => one.key === key);
    if (!WHY.includes(why))
      say(
        `open door ${key} has the reason ${JSON.stringify(why)}; there are only ${WHY.join(" and ")}`,
      );
    for (const [field, text] of Object.entries({ reason, replay }))
      if (!isReason(text))
        say(
          `open door ${key}: "${field}" needs at least ${ACCESS_REASON_MIN_LENGTH} characters`,
        );
    if (entry === undefined && door === undefined) {
      say(`open door ${key} names no door`);
    } else if (entry !== undefined) {
      if (levelOf(entry) === "own" || entry.humanOnly === true)
        say(
          `open door ${key} can never be one: only the owner or a person at the screen does it`,
        );
      if (serviceAsks.has(key)) say(`open door ${key} has a guard; remove one`);
    } else if (door !== undefined) {
      if (door.of.length > 0)
        say(
          `open door ${key} belongs to the function ${door.of.join(", ")}; name that one`,
        );
      if (doorAsks.has(door)) say(`open door ${key} has a guard; remove one`);
    }
  }

  const list = (name: string, lines: ReasonList = {}, used: Set<string>) => {
    for (const [key, reason] of Object.entries(lines)) {
      if (!isReason(reason))
        say(
          `${name} "${key}": the reason needs at least ${ACCESS_REASON_MIN_LENGTH} characters`,
        );
      else if (!used.has(key))
        say(`${name} "${key}" is not needed (any more); remove it`);
    }
  };
  list("the line for what saves nothing", savesNothing, usedNothing);
  list("the line for what needs no guard", noOwnGuard, usedGuard);
  return problems;
}
