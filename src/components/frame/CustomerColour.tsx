import type { ReactNode } from "react";

import { type CustomerColourProperty, customerColourStyle } from "@/lib/customer-colour";

/**
 * A colour the customer stored, rendered from the data (docs/FRAME.md 10.1).
 * The one place a closed page sets a colour as an inline style: the value
 * comes from a variable (the stored row), never a literal, and is checked to
 * be a hex colour. Without a valid value the element keeps its classes'
 * Beyondles colours.
 *
 *   <CustomerColour colour={stage.colour} className="by-app-pill">{stage.name}</CustomerColour>
 *   <CustomerColour colour={label.colour} property="borderColor" as="div" className="..." />
 */
export function CustomerColour({
  colour,
  property = "backgroundColor",
  as: Tag = "span",
  className,
  title,
  children,
}: {
  colour: string | null | undefined;
  property?: CustomerColourProperty;
  as?: "span" | "div" | "i";
  className?: string;
  title?: string;
  children?: ReactNode;
}) {
  return (
    <Tag className={className} title={title} style={customerColourStyle(colour, property)}>
      {children}
    </Tag>
  );
}
