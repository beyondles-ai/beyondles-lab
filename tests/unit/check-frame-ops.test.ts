import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { deployConfFindings } from "../../scripts/support/deploy-conf.mjs";
import {
  deployFindings,
  joinedLines,
  nonBlockingFlock,
} from "../../scripts/support/deploy-rules.mjs";
import {
  buildDownloadFindings,
  composeFindings,
  imagePinFindings,
  plainSegment,
  repoHygieneFindings,
  runtimePinFindings,
} from "../../scripts/support/hygiene.mjs";
import {
  baseMigrationFolders,
  migrationBaseBranch,
  migrationFindings,
} from "../../scripts/support/migrations.mjs";
import { cleanLabs, ctxOf, repoRoot, TEMPLATE_KEY } from "../fixtures/check-frame/lab";

/** Blocks 12, 19 to 24 of the frame check: build, image, server and database hygiene. */

afterEach(cleanLabs);

/**
 * This repo's own files. A Lab that keeps no copy of an example ops script
 * (it lives on the server, docs/FRAME.md 7b) simply has nothing to read; the
 * rules themselves are pinned by the fixtures below.
 */
const fromRepo = (...rels: string[]) =>
  Object.fromEntries(
    rels
      .filter((rel) => existsSync(path.join(repoRoot, ...rel.split("/"))))
      .map((rel) => [rel, readFileSync(path.join(repoRoot, ...rel.split("/")), "utf8")]),
  );

describe("block 19: runtime pins", () => {
  const ok = {
    "package.json": JSON.stringify({
      engines: { node: ">=22 <23", npm: ">=10 <11" },
    }),
    "docker/Dockerfile":
      "FROM node:22-alpine@sha256:abc AS deps\nFROM deps AS builder\n",
    ".github/workflows/ci.yml":
      "      - uses: actions/setup-node@v4\n        with: { node-version: 22, cache: npm }\n",
  };

  it("passes one Node major everywhere", () => {
    expect(runtimePinFindings(ctxOf(ok))).toEqual([]);
  });

  it("fails missing engines and another major in the Dockerfile", () => {
    expect(runtimePinFindings(ctxOf({ ...ok, "package.json": "{}" }))).toEqual([
      expect.stringContaining('no "engines.node"'),
      expect.stringContaining('no "engines.npm"'),
    ]);
    expect(
      runtimePinFindings(
        ctxOf({ ...ok, "docker/Dockerfile": "FROM node:20-alpine AS deps\n" }),
      ),
    ).toEqual([
      "docker/Dockerfile:1: FROM node:20-alpine is not Node 22 (package.json engines.node); use node:22-...",
    ]);
  });
});

describe("block 20: no build-time downloads", () => {
  it("passes local fonts", () => {
    expect(
      buildDownloadFindings(
        ctxOf({
          "src/app/layout.tsx": 'import localFont from "next/font/local";\n',
        }),
      ),
    ).toEqual([]);
  });

  it("fails next/font/google", () => {
    expect(
      buildDownloadFindings(
        ctxOf({
          "src/app/layout.tsx": 'import { Inter } from "next/font/google";\n',
        }),
      ),
    ).toEqual([
      expect.stringMatching(
        /^src\/app\/layout\.tsx:1: downloads fonts at build time/,
      ),
    ]);
  });
});

describe("block 21: repo hygiene", () => {
  const ok = {
    ".dockerignore":
      ".env\n.env.*\n!.env.example\n/*.dump\n**/*.dump.age\n*.sql.gz\nbackups/\nseed-backup*\n",
    ".gitattributes": "* text=auto eol=lf\n",
    "src/app/(app)/notes/[noteId]/page.tsx": "x",
    "src/app/[...slug]/page.tsx": "x",
    "src/app/@modal/(.)photo/page.tsx": "x",
    "public/.gitkeep": "",
  };

  it("passes the required ignores, LF and Next.js route forms", () => {
    expect(repoHygieneFindings(ctxOf(ok))).toEqual([]);
    expect(
      [
        "(app)",
        "[noteId]",
        "[[...slug]]",
        "(..)(..)photo",
        "openapi.json",
        "@slot",
      ].every(plainSegment),
    ).toBe(true);
  });

  it("fails a .dockerignore without dumps, CRLF, a shell-mishap name and an empty file", () => {
    const out = repoHygieneFindings(
      ctxOf({
        ...ok,
        ".dockerignore": ".env\n.env.*\n",
        ".gitattributes": "*.png binary\n",
        "0)": "x",
        "{,+": "x",
        "src/lib/auth.ts": "",
      }),
    );
    expect(out).toEqual([
      expect.stringMatching(
        /^\.dockerignore lacks \*\.dump, \*\.dump\.age, \*\.sql\.gz, backups, seed-backup\*/,
      ),
      expect.stringMatching(/^\.gitattributes has no/),
      expect.stringMatching(/^"0\)": the name "0\)" is not a plain file name/),
      expect.stringMatching(/^"\{,\+": the name/),
      expect.stringMatching(/^src\/lib\/auth\.ts is empty/),
    ]);
  });
});

describe("block 22: deploy and shell scripts", () => {
  it("passes the template's deploy scripts (two-line dump call included)", () => {
    expect(
      deployFindings(
        ctxOf(
          fromRepo(
            "ops/deploy/production-deploy.sh",
            "ops/deploy/staging-auto-deploy.sh",
            "docker/Dockerfile",
          ),
        ),
      ),
    ).toEqual([]);
  });

  it("joins continued lines and keeps the first line number", () => {
    expect(joinedLines("a \\\n  b\n# c\nd")).toEqual([
      { line: "a    b", n: 1 },
      { line: "d", n: 4 },
    ]);
    expect(nonBlockingFlock("flock -w 100 9 || exit 0")).toBe(false);
    expect(nonBlockingFlock("flock -xn 9 || exit 0")).toBe(true);
  });

  it("fails each rule once", () => {
    const out = deployFindings(
      ctxOf({
        "ops/deploy/staging-auto-deploy.sh": [
          "flock -n 9 || exit 0",
          "docker exec db pg_dump -U x > /tmp/x.sql",
          "npm run db:seed",
          '"${COMPOSE[@]}" restart app',
          "git clean -fdx",
        ].join("\n"),
        "ops/deploy/production-deploy.sh":
          "docker compose run --rm toolchain npx prisma migrate deploy\n",
      }),
    );
    expect(out.map((f: string) => f.split(";")[0])).toEqual([
      "ops/deploy/production-deploy.sh:1: migrate deploy without a pre-deploy dump before it",
      "ops/deploy/staging-auto-deploy.sh:1: flock without waiting skips silently",
      "ops/deploy/staging-auto-deploy.sh:2: a database dump outside pre-deploy-dump.sh",
      "ops/deploy/staging-auto-deploy.sh:3: seeds a database",
      "ops/deploy/staging-auto-deploy.sh:4: restarts a container",
      "ops/deploy/staging-auto-deploy.sh:5: git clean deletes the untracked .env of the server",
    ]);
  });
});

describe("block 22: ops/deploy/deploy.conf (extra services, mail declaration)", () => {
  const compose = [
    "services:",
    "  postgres:",
    "    image: postgres:16",
    "  app:",
    "    image: ${APP_IMAGE:-examplelab-app:latest}",
    "    build:",
    "      context: ..",
    "      dockerfile: docker/Dockerfile",
    "  worker:",
    "    image: ${APP_IMAGE:-examplelab-app:latest}",
    "    command: npm run worker",
    "  jobs:",
    "    build:",
    "      context: ..",
    "      dockerfile: docker/Dockerfile",
    "  toolchain:",
    "    build:",
    "      dockerfile: docker/Dockerfile",
    "    profiles:",
    "      - tools",
    "  redis:",
    "    image: redis:7",
    "  mailer:",
    "    build:",
    "      context: ..",
    "      dockerfile: docker/mailer.Dockerfile",
    "",
  ].join("\n");
  const base = { "ops/deploy/staging-auto-deploy.sh": "#!/bin/bash\n", "docker/docker-compose.yml": compose };

  it("passes the template's own files", () => {
    expect(
      deployConfFindings(
        ctxOf(
          fromRepo(
            "ops/deploy/production-deploy.sh",
            "ops/deploy/staging-auto-deploy.sh",
            "ops/deploy/deploy.conf",
            "docker/docker-compose.yml",
          ),
        ),
      ),
    ).toEqual([]);
  });

  it("passes a Lab with a worker and a jobs service when both are listed", () => {
    expect(deployConfFindings(ctxOf({ ...base, "ops/deploy/deploy.conf": "services=worker jobs mailer\nmail=yes\n" }))).toEqual([]);
  });

  it("fails a missing file, an unlisted service of the same image, an unknown name and a bad key", () => {
    expect(deployConfFindings(ctxOf(base))).toEqual([expect.stringContaining("ops/deploy/deploy.conf: missing")]);
    const out = deployConfFindings(
      ctxOf({ ...base, "ops/deploy/deploy.conf": "services=worker wroker app toolchain\nmail=maybe\nport=1\n" }),
    );
    expect(out.map((f: string) => f.split(";")[0])).toEqual([
      'ops/deploy/deploy.conf:3: unknown line "port=1"',
      'ops/deploy/deploy.conf:1: services names "wroker", which is no service of docker/docker-compose.yml',
      'ops/deploy/deploy.conf:1: services names "app"',
      'ops/deploy/deploy.conf:1: services names "toolchain", a one-shot service with profiles:',
      "ops/deploy/deploy.conf:1: docker/docker-compose.yml service \"jobs\" runs the Lab's image but is not in services=",
      "ops/deploy/deploy.conf:1: docker/docker-compose.yml service \"mailer\" runs the Lab's image but is not in services=",
      'ops/deploy/deploy.conf:2: mail= must be yes or no, not "maybe"',
    ]);
  });

  it("fails mail=no while the Lab's code sends mail, and passes it when nothing does", () => {
    const conf = { ...base, "ops/deploy/deploy.conf": "services=worker jobs mailer\nmail=no\n" };
    expect(
      deployConfFindings(ctxOf({ ...conf, "src/lib/platform/mail.ts": "export async function sendMail() {}\nsendMail();\n" })),
    ).toEqual([]);
    expect(
      deployConfFindings(
        ctxOf({ ...conf, "src/server/services/notice.ts": 'import { sendCustomerMail } from "x";\nawait sendCustomerMail({});\n' }),
      ),
    ).toEqual([
      expect.stringContaining("src/server/services/notice.ts:2: sends mail although ops/deploy/deploy.conf declares mail=no"),
    ]);
  });

  it("passes require= names the Lab's code or .env.example uses", () => {
    expect(
      deployConfFindings(
        ctxOf({
          ...base,
          "ops/deploy/deploy.conf": "services=worker jobs mailer\nmail=yes\nrequire=LAB_SIGNING_KEY, LAB_EXPORT_KEY_2\n",
          "src/lib/signing.ts": "export const key = process.env.LAB_SIGNING_KEY;\n",
          ".env.example": "# Lab settings\nLAB_EXPORT_KEY_2=\n",
        }),
      ),
    ).toEqual([]);
  });

  it("fails a require= name that is not a setting name, is used nowhere, or is listed twice", () => {
    const out = deployConfFindings(
      ctxOf({
        ...base,
        "ops/deploy/deploy.conf": "services=worker jobs mailer\nrequire=lab_key,LAB_UNUSED,LAB_USED,LAB_USED\n",
        "src/lib/used.ts": "// LAB_UNUSED only in a comment\nexport const v = process.env.LAB_USED;\n",
      }),
    );
    expect(out.map((f: string) => f.split(";")[0])).toEqual([
      'ops/deploy/deploy.conf:2: require names "lab_key", which is not a setting name (upper-case letters, digits, underscore)',
      'ops/deploy/deploy.conf:2: require names "LAB_UNUSED", which appears nowhere in the Lab\'s code or .env.example',
      "ops/deploy/deploy.conf:2: require names a setting twice",
    ]);
  });
});

describe("block 22: a Lab's daily full backup", () => {
  it("passes the one supported way: each part through the host's encrypted dump call", () => {
    const out = deployFindings(
      ctxOf({
        "ops/cron/daily-backup.sh": [
          'DAILY="$BACKUPS/daily"',
          '/opt/scripts/pre-deploy-dump.sh dump "$DAILY" -- \\',
          "  docker exec examplelab-production-postgres-1 pg_dump -U examplelab -d examplelab -Fc",
          '/opt/scripts/pre-deploy-dump.sh dump "$DAILY/files" -- tar -C /opt/examplelab -cf - storage .env',
          'PRE_DEPLOY_DUMP_KEEP=7 /opt/scripts/pre-deploy-dump.sh dump "$DAILY" -- bash -c "pg_dump -Fc x | cat"',
        ].join("\n"),
      }),
    );
    expect(out).toEqual([]);
  });

  it("still fails a dump or an archive of .env that only stands next to the call", () => {
    const out = deployFindings(
      ctxOf({
        "scripts/backup.sh": [
          "echo /opt/scripts/pre-deploy-dump.sh; pg_dump -Fc x > /tmp/x.dump",
          "pg_dump -Fc x > /tmp/x.dump # pre-deploy-dump.sh",
          "tar -czf /opt/examplelab/backups/full.tgz storage .env",
          'pre-deploy-dump.sh dump "$D" -- true && pg_dump x > y',
          "pre-deploy-dump.sh dump \"$D\" -- sh -c 'pg_dump x > /tmp/plain; cat /tmp/plain'",
          'pre-deploy-dump.sh dump "$D" -- pg_dump x | tee /tmp/plain',
        ].join("\n"),
      }),
    );
    expect(out.map((f: string) => f.split(" outside")[0])).toEqual([
      "scripts/backup.sh:1: a database dump",
      "scripts/backup.sh:2: a database dump",
      "scripts/backup.sh:3: an archive of .env or the storage",
      "scripts/backup.sh:4: a database dump",
      "scripts/backup.sh:5: a database dump",
      "scripts/backup.sh:6: a database dump",
    ]);
  });
});

describe("block 23: Compose services", () => {
  it("passes the template's stack with its staging override and the one-shot toolchain", () => {
    expect(
      composeFindings(
        ctxOf({
          ...fromRepo(
            "docker/docker-compose.yml",
            "docker/compose.staging.yml",
            "src/lib/lab.ts",
          ),
        }),
      ),
    ).toEqual([]);
  });

  it("fails a missing memory limit, an open port, the Docker socket and a host mount", () => {
    const compose = [
      "services:",
      "  app:",
      "    restart: unless-stopped",
      "    healthcheck:",
      "      test: x",
      '    ports: ["3000:3000"]',
      "    volumes:",
      "      - /var/run/docker.sock:/var/run/docker.sock",
      `      - /opt/${TEMPLATE_KEY}/uploads:/data`,
      "",
    ].join("\n");
    const out = composeFindings(
      ctxOf({
        "docker/docker-compose.yml": compose,
        "src/lib/lab.ts": `export const LAB_KEY = "${TEMPLATE_KEY}";\n`,
      }),
    );
    expect(out.map((f: string) => f.split(";")[0])).toEqual([
      "docker/docker-compose.yml:6: service app publishes 3000:3000 on every interface",
      "docker/docker-compose.yml:8: service app mounts the Docker socket",
      "docker/docker-compose.yml:8: service app mounts the host path /var/run/docker.sock",
      "docker/docker-compose.yml:2: service app has no memory limit (mem_limit: or deploy.resources.limits.memory)",
    ]);
  });
});

describe("block 24: migration folders", () => {
  it("passes numbered folders with unique numbers", () => {
    expect(
      migrationFindings(
        ctxOf({
          "prisma/migrations/0001_init/migration.sql": "x",
          "prisma/migrations/0002_x/migration.sql": "x",
          "prisma/migrations/migration_lock.toml": "x",
        }),
      ),
    ).toEqual([]);
  });

  it("fails two folders with one number and an odd name", () => {
    const out = migrationFindings(
      ctxOf({
        "prisma/migrations/20261007120000_a/migration.sql": "x",
        "prisma/migrations/20261007120000_b/migration.sql": "x",
        "prisma/migrations/Add-Thing/migration.sql": "x",
      }),
    );
    expect(out).toEqual([
      expect.stringMatching(
        /^prisma\/migrations\/Add-Thing: the folder name must be/,
      ),
      expect.stringMatching(
        /^prisma\/migrations: 20261007120000_a and 20261007120000_b share the number 20261007120000/,
      ),
    ]);
  });

  // Owner decision D3 (2026-12-01): already-applied duplicates stay through
  // one closed baseline file; a new duplicate still fails.
  describe("the closed baseline of applied duplicates", () => {
    const applied = {
      "prisma/migrations/20261007120000_add_reports/migration.sql": "x",
      "prisma/migrations/20261007120000_add_tags/migration.sql": "x",
      "prisma/migrations/20261029120000_add_comments/migration.sql": "x",
    };
    const baseline = (folders: unknown) => ({
      "prisma/migration-baseline.json": JSON.stringify({
        appliedDuplicates: folders,
      }),
    });

    it("passes applied duplicates when every folder of the number is listed", () => {
      expect(
        migrationFindings(
          ctxOf({
            ...applied,
            ...baseline([
              "20261007120000_add_reports",
              "20261007120000_add_tags",
            ]),
          }),
        ),
      ).toEqual([]);
    });

    it("fails a new folder with a listed number, and a new duplicate elsewhere", () => {
      const out = migrationFindings(
        ctxOf({
          ...applied,
          "prisma/migrations/20261007120000_new_reports/migration.sql": "x",
          "prisma/migrations/20261201090000_a/migration.sql": "x",
          "prisma/migrations/20261201090000_b/migration.sql": "x",
          ...baseline([
            "20261007120000_add_reports",
            "20261007120000_add_tags",
          ]),
        }),
      );
      expect(out).toEqual([
        expect.stringMatching(
          /^prisma\/migrations: 20261007120000_new_reports takes the number 20261007120000 of the applied duplicates in prisma\/migration-baseline\.json; a new migration takes the next free number/,
        ),
        expect.stringMatching(
          /^prisma\/migrations: 20261201090000_a and 20261201090000_b share the number 20261201090000; .*list their exact folder names in prisma\/migration-baseline\.json/,
        ),
      ]);
    });

    it("fails a listed folder that does not exist or is no duplicate (the list is closed)", () => {
      const out = migrationFindings(
        ctxOf({
          ...applied,
          ...baseline([
            "20261007120000_add_reports",
            "20261007120000_add_tags",
            "20261029120000_add_comments",
            "20260101000000_gone",
          ]),
        }),
      );
      expect(out).toEqual([
        "prisma/migration-baseline.json lists 20261029120000_add_comments, which shares its number with no other folder: the baseline holds only already-applied duplicates; remove the line",
        "prisma/migration-baseline.json lists 20260101000000_gone, which is not a folder in prisma/migrations: the baseline holds only applied folders that exist; remove the line",
      ]);
    });

    // The baseline is append-only against the base branch: only merged
    // migrations can have been applied.
    const withBase = (files: Record<string, string>, onBase: string[]) => {
      return Object.assign(ctxOf(files), {
        migrationBase: { ref: "origin/develop", folders: new Set(onBase) },
      });
    };
    const pairListed = {
      ...applied,
      "prisma/migrations/20261201090000_a/migration.sql": "x",
      "prisma/migrations/20261201090000_b/migration.sql": "x",
      ...baseline([
        "20261007120000_add_reports",
        "20261007120000_add_tags",
        "20261201090000_a",
        "20261201090000_b",
      ]),
    };
    const merged = [
      "20261007120000_add_reports",
      "20261007120000_add_tags",
      "20261029120000_add_comments",
    ];

    it("fails a new pair listed in the baseline when the base branch does not have it", () => {
      expect(migrationFindings(withBase(pairListed, merged))).toEqual([
        "prisma/migration-baseline.json lists 20261201090000_a, which is new in this change (not on origin/develop): the baseline lists only migrations already merged (applied); give the new one the next free number and remove the line",
        "prisma/migration-baseline.json lists 20261201090000_b, which is new in this change (not on origin/develop): the baseline lists only migrations already merged (applied); give the new one the next free number and remove the line",
      ]);
      // Both already merged: the baseline holds.
      expect(
        migrationFindings(
          withBase(pairListed, [
            ...merged,
            "20261201090000_a",
            "20261201090000_b",
          ]),
        ),
      ).toEqual([]);
    });

    // A release pull request (develop -> main) reads develop: a pair applied
    // on staging is on develop but not yet on main.
    it("checks a release pull request against develop, not main", () => {
      const env = (base: string, head: string) => ({
        GITHUB_BASE_REF: base,
        GITHUB_HEAD_REF: head,
      });
      expect(migrationBaseBranch({}, env("main", "develop"))).toBe("develop");
      expect(migrationBaseBranch({}, env("develop", "feat/x"))).toBe("develop");
      expect(migrationBaseBranch({}, env("main", "hotfix/x"))).toBe("main");
      expect(migrationBaseBranch({}, {})).toBeUndefined();
      expect(
        migrationBaseBranch({ root: "/lab" }, env("main", "develop")),
      ).toBeUndefined();
      expect(
        migrationBaseBranch({ base: "main" }, env("main", "develop")),
      ).toBe("main");
      const onDevelop = [...merged, "20261201090000_a", "20261201090000_b"];
      // The pair is on develop (not on main): the release passes.
      expect(migrationFindings(withBase(pairListed, onDevelop))).toEqual([]);
      // A listed folder missing from develop still fails.
      expect(
        migrationFindings(
          withBase(pairListed, [...merged, "20261201090000_a"]),
        ),
      ).toEqual([
        "prisma/migration-baseline.json lists 20261201090000_b, which is new in this change (not on origin/develop): the baseline lists only migrations already merged (applied); give the new one the next free number and remove the line",
      ]);
    });

    it("does not offer the baseline for an unlisted pair that is new in this change", () => {
      const out = migrationFindings(
        withBase(
          {
            ...applied,
            ...baseline([
              "20261007120000_add_reports",
              "20261007120000_add_tags",
            ]),
            "prisma/migrations/20261201090000_a/migration.sql": "x",
            "prisma/migrations/20261201090000_b/migration.sql": "x",
          },
          [...merged, "20261201090000_a"],
        ),
      );
      expect(out).toEqual([
        "prisma/migrations: 20261201090000_a and 20261201090000_b share the number 20261201090000; 20261201090000_b is new in this change (not on origin/develop), so not applied anywhere yet: rename the new folder to the next free number",
      ]);
    });

    it("fails when the base branch cannot be read, and reads it through git ls-tree", () => {
      const ctx = Object.assign(ctxOf(applied), {
        migrationBase: {
          ref: "origin/develop",
          error: "not a valid object",
        },
      });
      expect(migrationFindings(ctx)[0]).toMatch(
        /^block 24 cannot read the migrations of the base branch origin\/develop \(not a valid object\); fetch it first/,
      );
      const calls: string[][] = [];
      const run = (_cmd: string, args: string[]) => {
        calls.push(args);
        return args.includes("origin/develop")
          ? {
              status: 0,
              stdout:
                "prisma/migrations/0001_init/migration.sql\nprisma/migrations/migration_lock.toml\n",
              stderr: "",
            }
          : { status: 128, stdout: "", stderr: "fatal: bad ref" };
      };
      const found = baseMigrationFolders("/lab", "refs/heads/develop", run);
      expect(found).toEqual({
        ref: "origin/develop",
        folders: new Set(["0001_init"]),
      });
      expect(calls[0]).toEqual([
        "-C",
        "/lab",
        "ls-tree",
        "-r",
        "--name-only",
        "origin/develop",
        "--",
        "prisma/migrations",
      ]);
      expect(baseMigrationFolders("/lab", "main", run)).toEqual({
        ref: "origin/main",
        error: "fatal: bad ref",
      });
    });

    it("fails a baseline of another shape (no general waiver list)", () => {
      for (const text of [
        "not json",
        JSON.stringify({ appliedDuplicates: "x" }),
        JSON.stringify({ appliedDuplicates: [], waive: ["24"] }),
        JSON.stringify(["20261007120000_add_reports"]),
      ])
        expect(
          migrationFindings(
            ctxOf({ ...applied, "prisma/migration-baseline.json": text }),
          )[0],
        ).toMatch(
          /^prisma\/migration-baseline\.json must be \{ "appliedDuplicates": \["<folder>", \.\.\.\] \} and nothing else/,
        );
    });
  });
});

describe("block 12: images pinned by digest", () => {
  it("passes digests, own images and build stages", () => {
    const ctx = ctxOf({
      "package.json": '{"name":"samplelab"}',
      "docker/Dockerfile":
        "FROM node:22-alpine@sha256:abc AS deps\nFROM deps AS builder\n",
      "docker/docker-compose.yml":
        "services:\n  app:\n    image: ${APP_IMAGE:-samplelab-app:latest}\n  db:\n    image: postgres:16-alpine@sha256:def\n",
    });
    expect(imagePinFindings(ctx)).toEqual([]);
  });

  it("fails a third-party image without a digest (a FAIL now, not a warning)", () => {
    expect(
      imagePinFindings(
        ctxOf({
          "docker/docker-compose.yml":
            "services:\n  db:\n    image: postgres:16-alpine\n",
        }),
      ),
    ).toEqual([
      "docker/docker-compose.yml:3: image postgres:16-alpine is not pinned by digest; append @sha256:<digest>",
    ]);
  });
});
