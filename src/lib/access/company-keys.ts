/**
 * Where this Lab keeps its company keys: the table and its columns. Lab-owned: a
 * Lab writes the names of its own schema here, as they stand in the DATABASE
 * (`@@map`, `@map`), not as the Prisma model calls them.
 *
 * `src/lib/access/registry.ts` takes `companyKeys` from here, and
 * `src/server/access/keys-without-maker.ts` writes its SQL with these names. Only
 * letters, digits and underscore are accepted there.
 */
import type { CompanyKeys } from "@/lib/platform-client/core/access-list";

export const COMPANY_KEYS: CompanyKeys & {
  idColumn: string;
  nameColumn: string;
  kindColumn: string;
  revokedAtColumn: string;
} = {
  table: "api_keys",
  idColumn: "id",
  nameColumn: "name",
  /** Left out only when the table holds one organisation. */
  organisationColumn: "organisationId",
  creatorColumn: "createdByUserId",
  kindColumn: "kind",
  revokedAtColumn: "revokedAt",
  frozenAtColumn: "frozenAt",
};
