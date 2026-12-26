import { z } from "zod";

/**
 * The input and output shapes of the note sections, the example of a thing
 * that lies inside another one. ONE copy for routes, actions and OpenAPI, like
 * `notes.ts`. No database import.
 *
 * Sharing is never part of an input: who sees a section is changed in the
 * share dialog, and so is moving it to another note.
 */

const title = z.string().trim().min(1).max(200);
const body = z.string().max(20_000);

export const sectionIdSchema = z.uuid();

export const sectionInputSchema = z.strictObject({
  title,
  body: body.default(""),
});
export type SectionInput = z.infer<typeof sectionInputSchema>;

export const sectionUpdateSchema = z
  .strictObject({ title: title.optional(), body: body.optional() })
  .refine((v) => v.title !== undefined || v.body !== undefined, {
    message: "Name at least one of title, body.",
  });
export type SectionUpdate = z.infer<typeof sectionUpdateSchema>;

/** The section as every door returns it. */
export const sectionSchema = z.object({
  id: z.string(),
  noteId: z
    .string()
    .nullable()
    .describe(
      "Null when the caller sees this section but not the note around it.",
    ),
  title: z.string(),
  body: z.string(),
  access: z.object({
    level: z
      .enum(["see", "use", "change", "owner"])
      .describe("What the caller may do with this section."),
    own: z
      .boolean()
      .describe(
        "True when the section has a list of its own and no longer follows its note.",
      ),
  }),
  createdAt: z.string().describe("ISO 8601"),
  updatedAt: z.string().describe("ISO 8601"),
});

export const sectionEnvelope = z.object({ data: sectionSchema });
export const sectionListEnvelope = z.object({ data: z.array(sectionSchema) });
