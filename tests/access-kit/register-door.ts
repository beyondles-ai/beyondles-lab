/**
 * Who stands behind `consents/register` (SPEC-access-core 8.2, 13.7, 24z.22 m).
 *
 * It is the one door where a product takes another product's word for a click, and the host itself
 * builds the caller (`personToken`). A classic token of Beyondles HorAIzon has to lose the admin roles
 * of its person first: a chat of an administrator would otherwise agree in the name of a whole place.
 * `callerFromClaims` does that. This check calls the real door and looks into the tables afterwards.
 */
import { AGENT_ID, CALLING_PRODUCT, CAPABILITIES, ORG1, PEOPLE, leakActors, leakCast, type Actor } from "./actors";
import type { TestRunner } from "./leak-suite";
import {
  assertTestDatabase,
  typeOf,
  type AccessRegistry,
  type AccessRule,
  type RegisteredType,
  type SqlExecutor,
  type StoredLevel,
  type ThingRef,
  type TokenClaims,
} from "./rule";
import { storeState, type LeakWorld, type ThingState } from "./world";

export interface RegisterDoorOptions {
  /** `import * as rule from "<the product's copy of platform-client>/core/access-list"`. */
  rule: AccessRule & { allowedLevel(registry: AccessRegistry, type: string, kind: "cap"): StoredLevel | null };
  registry: AccessRegistry;
  /** A type of the registry with a list of its own: in no container that it needs, and made from nothing. */
  type: string;
  /** The world of the leak suite fits. `prepare` runs once, before the first case. */
  world: Pick<LeakWorld, "database" | "prepare" | "create">;
  /**
   * `POST /api/platform/access/consents/register` through the real route, with a token that carries
   * exactly these claims and is verified as if the platform had signed it. The body parsed.
   */
  register(claims: TokenClaims, body: unknown): Promise<{ status: number; body: unknown }>;
  /** Another product whose tokens this one takes. Default `suite`, for the Beyondles Suite itself `leadlab`. */
  callingProduct?: string;
  /** `describe` and `it` of the test runner. Default: the global ones. */
  runner?: TestRunner;
}

export interface RegisterDoorFault {
  /** The case. */
  name: string;
  /** One readable sentence for each thing that is wrong. Never an id and never the content of a thing. */
  message: string;
}

const HORAIZON = "horaizon";
const PERSON = `user:${PEOPLE.olga}`;
/** The answers of a door that takes no word for a click. */
const NO_CLICK = [401, 403];

type Expected = "asked" | "given" | "refused";
interface Case {
  name: string;
  claims: Pick<TokenClaims, "typ" | "cp"> & Partial<TokenClaims>;
  /** `role`: the organisation admins manage it, and the person may only change it by name. */
  held: "role" | "name";
  usedBy: string;
  slot: string;
  requestedLevel?: StoredLevel;
  expected: Expected;
}

function casesOf({ rule, registry, type, callingProduct }: RegisterDoorOptions): Case[] {
  const declared = typeOf(registry, type) as RegisteredType & { listChangedBy?: string };
  if (declared.parent?.required === true || declared.sources !== undefined) {
    throw new Error(`access-kit: ${type} is no type with a list of its own. Name another one.`);
  }
  const other = callingProduct ?? (registry.productKey === CALLING_PRODUCT ? "leadlab" : CALLING_PRODUCT);
  if (other === HORAIZON || other === registry.productKey) {
    throw new Error("access-kit: callingProduct has to be another product, and not Beyondles HorAIzon.");
  }
  const classic = "beyondles-obo+jwt";
  const chat = { claims: { typ: classic, cp: HORAIZON }, usedBy: `thing:${HORAIZON}/agent/${AGENT_ID}`, slot: "register-door" };
  return [
    {
      ...chat,
      name: "a chat of Beyondles HorAIzon asks for a thing only the role of its person manages",
      held: "role",
      expected: "asked",
    },
    // An entry gives more than a slot. Where no capability may stand on the list there is none to ask for.
    ...(rule.allowedLevel(registry, type, "cap") === null
      ? []
      : [
          {
            ...chat,
            name: "a capability of Beyondles HorAIzon asks for an entry on such a thing",
            held: "role" as const,
            usedBy: `cap:${CAPABILITIES.c1.id}`,
            slot: "entry",
            requestedLevel: "see" as const,
            expected: declared.listChangedBy === "owner" ? ("refused" as const) : ("asked" as const),
          },
        ]),
    { ...chat, name: "a chat of Beyondles HorAIzon gives a thing its person owns by name", held: "name", expected: "given" },
    {
      ...chat,
      name: "another product gives a thing the role of its person manages",
      claims: { typ: classic, cp: other },
      held: "role",
      usedBy: `thing:${other}/register_door/check`,
      expected: "given",
    },
    // The person owns the thing by name, so only the kind of the token can stop these two.
    {
      ...chat,
      name: "a token of a chat (via) is no click",
      claims: { typ: "beyondles-obo-via+jwt", cp: HORAIZON, via: { kind: "agent", id: AGENT_ID }, scp: [] },
      held: "name",
      expected: "refused",
    },
    {
      ...chat,
      name: "a token of an agent of the old kind is no click",
      claims: { typ: classic, cp: HORAIZON, agt: { id: AGENT_ID, level: "private", owner: PEOPLE.olga } },
      held: "name",
      expected: "refused",
    },
  ];
}

function stateOf(held: Case["held"]): ThingState {
  const byRole = held === "role";
  return {
    organisationId: ORG1,
    ownerUserId: byRole ? null : PEOPLE.olga,
    managedBy: byRole ? `group:org-admins:${ORG1}` : null,
    createdBy: PEOPLE.olga,
    inherits: false,
    parent: null,
    entries: byRole ? [{ principal: PERSON, level: "change" }] : [],
    consents: [],
    blocked: [],
    deletedBy: null,
    deleted: false,
    locked: false,
  };
}

const at = ({ organisationId, type, id }: ThingRef) => [organisationId, type, id];

async function listOf(tx: SqlExecutor, ref: ThingRef): Promise<string> {
  const rows = await tx.query<{ principal: string; level: string }>(
    `SELECT principal, level FROM access_entries
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 ORDER BY principal, level`,
    at(ref),
  );
  return rows.map(({ principal, level }) => `${principal}=${level}`).join("\n");
}

async function consentsOf(tx: SqlExecutor, ref: ThingRef): Promise<{ given: number; open: number }> {
  const rows = await tx.query<{ given: boolean }>(
    `SELECT given_at IS NOT NULL AS given FROM access_consents
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND ended_at IS NULL`,
    at(ref),
  );
  const given = rows.filter((row) => row.given).length;
  return { given, open: rows.length - given };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The word of the one item, or the code of a refusal. Anything else is not repeated. */
function wordOf(body: unknown): string {
  const { data, error } = isRecord(body) ? body : {};
  const items = isRecord(data) && Array.isArray(data.items) ? (data.items as unknown[]) : [];
  const [first] = items;
  const word = items.length === 1 && isRecord(first) ? first.result : isRecord(error) ? error.code : undefined;
  return typeof word === "string" && /^[A-Za-z_]{1,60}$/.test(word) ? word : "no word";
}

function actorOf({ registry, type }: RegisterDoorOptions): Actor {
  const actors = leakActors({ productKey: registry.productKey, allScopes: [], readScopes: [], thingType: type });
  return actors.find((one) => one.signIn.kind === "session" && one.userId === PEOPLE.olga) as Actor;
}

async function prepare({ world }: RegisterDoorOptions): Promise<void> {
  await world.database(ORG1)(assertTestDatabase);
  await world.prepare(leakCast({ allScopes: [], readScopes: [] }));
}

/** What is wrong in this case, or `null`. */
async function faultOf(options: RegisterDoorOptions, one: Case): Promise<RegisterDoorFault | null> {
  const { rule, registry, type, world } = options;
  const inside = world.database(ORG1);
  const state = stateOf(one.held);
  const { id } = await world.create(type, actorOf(options), state);
  const ref: ThingRef = { type, id, organisationId: ORG1 };
  await inside((tx) => storeState(tx, rule, registry, ref, state));
  const before = await inside((tx) => listOf(tx, ref));

  const answer = await options.register(
    { org: ORG1, sub: PEOPLE.olga, iat: Math.floor(Date.now() / 1000), ...one.claims },
    {
      usedBy: one.usedBy,
      // Ben has nothing on the thing, so somebody has to agree for him.
      circle: [PERSON, `user:${PEOPLE.ben}`],
      items: [{ type, id, slot: one.slot, ...(one.requestedLevel === undefined ? {} : { requestedLevel: one.requestedLevel }) }],
    },
  );
  const word = wordOf(answer.body);
  const right = one.expected === "refused" ? NO_CLICK.includes(answer.status) : answer.status === 200 && word === one.expected;

  const consents = await inside((tx) => consentsOf(tx, ref));
  const wrong = right ? [] : [`expected ${JSON.stringify(one.expected)}, got ${answer.status} ${JSON.stringify(word)}`];
  if (one.expected !== "given" && consents.given > 0) wrong.push("a consent was given");
  if (one.expected === "given" && consents.given !== 1) wrong.push("no consent was stored");
  if (one.expected === "asked" && consents.given === 0 && consents.open !== 1) wrong.push("no question was stored");
  if (one.expected === "refused" && consents.open > 0) wrong.push("a question was stored");
  if ((await inside((tx) => listOf(tx, ref))) !== before) wrong.push("the list of the thing changed");
  return wrong.length === 0 ? null : { name: one.name, message: `${one.name}: ${wrong.join("; ")}.` };
}

/** Everything that is wrong. An empty list is a right door. */
export async function runRegisterDoorCheck(options: RegisterDoorOptions): Promise<RegisterDoorFault[]> {
  const cases = casesOf(options);
  await prepare(options);
  const faults: RegisterDoorFault[] = [];
  for (const one of cases) {
    const fault = await faultOf(options, one);
    if (fault !== null) faults.push(fault);
  }
  return faults;
}

/** The same as tests, one for each case. Every product with the route `consents/register` runs it, like the leak suite. */
export function defineRegisterDoorCheck(options: RegisterDoorOptions): void {
  const runner = options.runner ?? (globalThis as unknown as TestRunner);
  if (typeof runner.describe !== "function" || typeof runner.it !== "function") {
    throw new Error("access-kit: no describe and it. Hand them over as `runner`.");
  }
  const cases = casesOf(options);
  let prepared: Promise<void> | null = null;
  runner.describe("who stands behind consents/register", () => {
    for (const one of cases) {
      runner.it(
        one.name,
        async () => {
          await (prepared ??= prepare(options));
          const fault = await faultOf(options, one);
          if (fault !== null) throw new Error(`${fault.message} Build the caller of personToken with callerFromClaims.`);
        },
        60_000,
      );
    }
  });
}
