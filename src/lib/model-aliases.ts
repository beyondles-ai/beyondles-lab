/**
 * Lab-owned table of old model names (docs/FRAME.md 7c, check 35p): a name
 * the Lab stored before the platform catalogue, mapped to a catalogue id.
 * Used only through resolveCatalogueModel(name, models, LAB_MODEL_ALIASES)
 * from src/lib/platform/models.ts; a target that is not in the catalogue is
 * ignored, so the platform then chooses. No imports.
 */
export const LAB_MODEL_ALIASES: Readonly<Record<string, string>> = {};
