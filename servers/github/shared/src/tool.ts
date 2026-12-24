/** What every tool is made of. */
import { z } from "zod";
import type { GitHubClient } from "./client.js";
import type { Repo } from "./config.js";
import { InputError } from "./errors.js";

export interface ToolContext {
  client: GitHubClient;
  /** The configured repository of that name, or a refusal. */
  repo: (name: string) => Repo;
  /** The events ingest's status, for get_events_status. */
  eventsStatus: () => Record<string, unknown>;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { title: string; readOnlyHint: true; destructiveHint: false; idempotentHint: true; openWorldHint: true };
  handler: (args: unknown, ctx: ToolContext) => Promise<unknown>;
}

/** Reads only: there is no other kind here. An unknown argument is refused by name. */
export function tool<S extends z.ZodRawShape>(spec: {
  name: string;
  title: string;
  description: string;
  input: S;
  handler: (args: z.output<z.ZodObject<S, z.core.$strict>>, ctx: ToolContext) => Promise<unknown>;
}): Tool {
  const schema = z.strictObject(spec.input);
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return {
    name: spec.name,
    description: spec.description,
    inputSchema,
    annotations: {
      title: spec.title,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (raw, ctx) => {
      const parsed = schema.safeParse(raw ?? {});
      if (!parsed.success) {
        const said = parsed.error.issues.map((i) => `${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`);
        throw new InputError(`Invalid arguments for ${spec.name}: ${said.join("; ")}`);
      }
      return spec.handler(parsed.data, ctx);
    },
  };
}
