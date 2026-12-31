import { randomUUID } from "node:crypto";

/**
 * The leak probe for rows a person owns that point at a thing with an access
 * list (Dev #453, src/lib/access/pointing.ts). A frame file, the same in every Lab.
 *
 * One row, one thing, and the person who may see it: taken off the list, in the
 * trash and erased must read the same, byte for byte, and shared again the row
 * points at it as before. The Lab says how each of these is done on its tables:
 *
 *   expect(await probePointing({ share, point, read, unshare, trash, erase })).toEqual([]);
 *
 * `read` returns EVERYTHING the person's doors say about his rows: list, single
 * row, count, the text of a mail. Without what changes by itself, like "now".
 */
export interface PointingProbe {
  /** Without an id: makes a thing this person sees through the list alone, and returns its id. With one: puts him back on its list. */
  share(id?: string): Promise<string>;
  /** The person points his row at the thing, always the same row. Throws or answers with a refusal. */
  point(id: string): Promise<unknown>;
  read(): Promise<unknown>;
  /** Takes the person off the list. */
  unshare(id: string): Promise<unknown>;
  /** The person still stands on the list. */
  trash(id: string): Promise<unknown>;
  /** Out of the trash, for good. */
  erase(id: string): Promise<unknown>;
  /** A door that takes the id from outside, like `?case=<id>`. */
  filter?(id: string): Promise<unknown>;
  /** What the person must not read any more: the title of the thing, the name of its owner. */
  words?: readonly string[];
  /** An id of the same form that never was. Default: a new uuid. */
  unknownId?: string;
}

/** What somebody outside gets, as text: the answer, or the refusal. */
async function said(answer: () => Promise<unknown>): Promise<string> {
  try {
    return `answer ${JSON.stringify(await answer()) ?? "nothing"}`;
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    return `refused ${JSON.stringify({ code, message })}`;
  }
}

/** What is wrong, in words. Empty = the rows tell nothing. No id and no title stands in a problem. */
export async function probePointing(probe: PointingProbe): Promise<string[]> {
  const { words = [], unknownId = randomUUID() } = probe;
  const problems: string[] = [];
  const say = (text: string) => void problems.push(`(pointing) ${text}`);
  const read = () => said(() => probe.read());

  const id = await probe.share();
  await probe.point(id);
  const seen = await read();
  if (!seen.startsWith("answer ") || !seen.includes(id))
    return [
      "(pointing) the person does not read the id of a thing he sees, so this proves nothing",
    ];

  const answers: [state: string, text: string][] = [];
  const look = async (state: string): Promise<void> => {
    const text = await read();
    if (text.includes(id)) say(`${state}: the answer still holds the id`);
    words.forEach((word, at) => {
      // As it stands inside JSON.
      if (text.includes(JSON.stringify(word).slice(1, -1)))
        say(`${state}: the answer still holds word ${at + 1}`);
    });
    answers.push([state, text]);

    const same = async (
      what: string,
      door: (id: string) => Promise<unknown>,
    ) => {
      const [hidden, never] = [
        await said(() => door(id)),
        await said(() => door(unknownId)),
      ];
      if (hidden.replaceAll(id, "<id>") !== never.replaceAll(unknownId, "<id>"))
        say(
          `${state}: ${what} answers differently than for an id that never was`,
        );
    };
    const { filter } = probe;
    if (filter) await same("the filter", (one) => filter(one));
    await same("pointing at it", (one) => probe.point(one));
    if ((await read()) !== text)
      say(`${state}: pointing at it was refused and still changed something`);
  };

  await probe.unshare(id);
  await look("narrowed");
  await probe.share(id);
  if ((await read()) !== seen)
    say("shared again: the row does not read as it did before");
  await probe.trash(id);
  await look("in the trash");
  await probe.erase(id);
  await look("erased");

  const [last, ...before] = [...answers].reverse();
  for (const [state, text] of before.reverse())
    if (last !== undefined && text !== last[1])
      say(`"${state}" and "${last[0]}" differ`);
  return problems;
}
