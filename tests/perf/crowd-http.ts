/**
 * 50 persons at once over HTTP, each with a key of his own, against the
 * production build of this Lab on 127.0.0.1:7490 (contract 22.3). It starts the
 * build and stops it again. The platform is a small server on 127.0.0.1:7491
 * that answers after PLATFORM_MS.
 *
 *   npm run build
 *   DATABASE_URL=... npx tsx --tsconfig scripts/tsconfig.json tests/perf/crowd-http.ts
 *
 * The database is the one `tests/perf/run.ts` has filled.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

import { createApiKeySecret } from "@/lib/api-keys";

import { SEED_PEOPLE, SEED_TEAM } from "../access-kit/seed";
import { PLATFORM_MS, assertPerfDatabase, database, summary } from "./bench";
import { PERF_ORG, seedTeam } from "./people";

const LAB = { host: "127.0.0.1", port: 7490 };
const PLATFORM = { host: "127.0.0.1", port: 7491 };
const PERSONS = 50;
const ROUNDS = 10;
const BUDGET = 500;

interface Person {
  userId: string;
  teams: string[];
  key: string;
}

/** The mix of the in-process run: every fifth sees almost all, sees 20, is in the team of 500; the rest carry 30 principals. */
function people(): Person[] {
  const usual = Array.from({ length: 28 }, (_, n) => seedTeam(n + 2));
  return Array.from({ length: PERSONS }, (_, n) => {
    const kind = n % 5;
    return {
      userId:
        n === 0 ? SEED_PEOPLE.many : n === 1 ? SEED_PEOPLE.few : randomUUID(),
      teams: kind === 2 ? [SEED_TEAM] : kind > 2 ? usual : [],
      key: "",
    };
  });
}

/** What the Lab asks the platform on the way in: the release and who the person is. */
function platform(crowd: readonly Person[]) {
  return createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://platform.test");
    const person = /^\/api\/access\/orgs\/[^/]+\/users\/([^/]+)\/context/.exec(
      url.pathname,
    )?.[1];
    const found = crowd.find(({ userId }) => userId === person);
    let data: unknown = null;
    if (url.pathname.startsWith("/api/registry/released")) {
      data = {
        organisationId: PERF_ORG,
        product: "examplelab",
        kind: "lab",
        organisationStatus: "active",
        released: true,
      };
    } else if (found) {
      data = {
        userId: found.userId,
        organisationId: PERF_ORG,
        email: "",
        orgRole: "member",
        revokedAt: null,
        memberActive: true,
        collections: found.teams.map((id) => ({
          id,
          name: id,
          slug: id,
          role: "member",
        })),
        settings: {
          membersMayShareOrg: true,
          membersMayCreateCollections: true,
        },
        product: {
          key: "examplelab",
          productRole: "user",
          mayPublish: false,
          releaseStep: null,
          accessMode: "assigned",
          personalAllowed: true,
          governed: true,
        },
        grantedObjects: {},
        grantedLevels: {},
      };
    }
    setTimeout(() => {
      response.writeHead(data === null ? 404 : 200, {
        "content-type": "application/json",
      });
      response.end(
        JSON.stringify(
          data === null
            ? {
                success: false,
                error: { code: "NOT_FOUND", message: "nothing" },
              }
            : { success: true, data },
        ),
      );
    }, PLATFORM_MS);
  });
}

async function main(): Promise<number> {
  const server = path.join(process.cwd(), ".next", "standalone", "server.js");
  if (!existsSync(server)) throw new Error("Run `npm run build` first.");
  const pool = database();
  const crowd = people();
  const played = platform(crowd);
  let lab: ReturnType<typeof spawn> | undefined;
  try {
    await assertPerfDatabase(pool);
    for (const person of crowd) {
      const { plaintext, hash } = createApiKeySecret();
      person.key = plaintext;
      await pool.query(
        `INSERT INTO api_keys (id, name, "keyHash", "organisationId", "createdByUserId") VALUES ($1, 'crowd', $2, $3, $4)`,
        [randomUUID(), hash, PERF_ORG, person.userId],
      );
    }
    await new Promise<void>((resolve) =>
      played.listen(PLATFORM.port, PLATFORM.host, resolve),
    );
    // Only what it needs: nothing of the shell that starts this reaches the Lab.
    lab = spawn(process.execPath, [server], {
      stdio: "ignore",
      env: {
        NODE_ENV: "production",
        PORT: String(LAB.port),
        HOSTNAME: LAB.host,
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        DATABASE_URL: process.env.DATABASE_URL,
        PLATFORM_API_URL: `http://${PLATFORM.host}:${PLATFORM.port}`,
        PLATFORM_API_KEY: "perf",
        NEXT_PUBLIC_APP_URL: `http://${LAB.host}:${LAB.port}`,
        NEXT_PUBLIC_PLATFORM_URL: `http://${PLATFORM.host}:${PLATFORM.port}`,
      } as NodeJS.ProcessEnv,
    });
    const address = `http://${LAB.host}:${LAB.port}`;
    for (let turn = 0; ; turn += 1) {
      if (
        await fetch(`${address}/api/health`).then(
          () => true,
          () => false,
        )
      )
        break;
      if (turn > 60) throw new Error("The Lab did not start.");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    const took: number[] = [];
    const wrong: Record<string, number> = {};
    let things = 0;
    for (let round = 0; round <= ROUNDS; round += 1) {
      await Promise.all(
        crowd.map(async ({ key }) => {
          const start = performance.now();
          const response = await fetch(`${address}/api/v1/notes?limit=50`, {
            headers: { "x-api-key": key },
          });
          const body = (await response.json()) as { data?: unknown[] };
          if (response.status !== 200)
            wrong[response.status] = (wrong[response.status] ?? 0) + 1;
          things += body.data?.length ?? 0;
          // The first round opens the connections and asks who everybody is.
          if (round > 0) took.push(performance.now() - start);
        }),
      );
    }
    const { mean, p95 } = summary(took);
    const errors = Object.values(wrong).reduce((sum, n) => sum + n, 0);
    console.log(
      `${took.length} lists over HTTP, ${PERSONS} persons at once: mean ${mean.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, budget ${BUDGET} ms, ${errors} errors ${JSON.stringify(wrong)}, ${things} notes`,
    );
    return errors === 0 && things > 0 && p95 <= BUDGET ? 0 : 1;
  } finally {
    lab?.kill();
    played.close();
    await pool
      .query(`DELETE FROM api_keys WHERE "organisationId" = $1`, [PERF_ORG])
      .catch(() => undefined);
    await pool.end();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(
      `crowd: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    process.exitCode = 1;
  },
);
