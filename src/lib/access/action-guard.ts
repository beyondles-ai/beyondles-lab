import "server-only";

import { writesClosed } from "@/lib/access/maintenance";

/**
 * The question of a door that writes and calls no service with
 * `assertWritesOpen` in it: a server action, a form of somebody without a
 * sign-in (Dev #453, contract 24x.4). `null` = go on, else the code to answer
 * with. A code and not a finished answer, because the shape of an answer
 * belongs to the Lab.
 *
 * Asked as soon as the organisation is known and BEFORE the thing is looked
 * at: the answer then says nothing about the thing. Throws when the database
 * does not answer; "nobody can tell" is never "open".
 */
export async function pausedCode(
  organisationId: string,
): Promise<"maintenance" | null> {
  return (await writesClosed(organisationId)) ? "maintenance" : null;
}
