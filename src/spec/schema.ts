import { z } from "zod";

/**
 * What the model must return. Every field is required and optional values are nullable, because
 * strict modes demand it. No length or range limits: providers support them unevenly.
 */
export const AuditSchema = z.strictObject({
  requirements: z.array(
    z.strictObject({
      requirement: z.string().describe("The requirement, restated in one short sentence"),
      spec_line: z.number().nullable().describe("Line of the spec it comes from"),
      status: z.enum(["implemented", "partial", "missing", "cannot_tell"]),
      explanation: z.string().describe("What is done or not done, in one or two sentences"),
      file: z.string().nullable().describe("The changed file that best shows this, or null"),
      line: z.number().nullable().describe("Line number shown in the diff, or null"),
    }),
  ),
  scope_creep: z.array(z.strictObject({ explanation: z.string(), file: z.string(), line: z.number().nullable() })),
  risks: z.array(
    z.strictObject({
      explanation: z.string().describe("The input or state that triggers the bug, and what goes wrong"),
      confidence: z.enum(["high", "low"]),
      file: z.string(),
      line: z.number().nullable(),
    }),
  ),
});
export type Audit = z.infer<typeof AuditSchema>;

export function auditJsonSchema(): Record<string, unknown> {
  const { $schema: _, ...schema } = z.toJSONSchema(AuditSchema);
  return schema;
}
