/**
 * Lab-owned (docs/FRAME.md 10.1, check 35s): colours a Lab stored as NAMES of
 * an older palette (a stage colour stored as "blue" or as the class string it
 * was picked with), mapped to the hex value the customer saw.
 *
 * Read only by src/lib/customer-colour.ts, so a stored name reaches the screen
 * only through `customerColourStyle()` / `<CustomerColour>`. Keys are the
 * stored text in lower case (letters, digits, spaces, `-`); values are plain
 * hex colours. No imports, no code. New rows store hex; this table only keeps
 * old rows looking as they did. Empty in the template.
 */
export const LEGACY_COLOUR_NAMES: Readonly<Record<string, string>> = {};
