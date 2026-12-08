import { z, type ZodRawShape } from "zod";
import { ToolSchema, type CallToolResult, type Tool, type ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { withErrorMapping } from "../errors.js";
import { ensureFreshOAuth } from "../oauth.js";
import type { RendobarContext } from "../context.js";

/**
 * MCP server passes a second `extra` arg to handlers carrying:
 *   - signal: AbortSignal for cancellation
 *   - sendNotification: emit notifications/progress, etc.
 *   - _meta: client-supplied metadata (includes progressToken when set)
 *   - sessionId, requestId, etc.
 *
 * The SDK's `ToolCallback` is generic over input args via a union with `undefined`,
 * which makes `Parameters<>` extraction collapse to `never`. We instead declare the
 * structural minimum we depend on; the runtime value is whatever the SDK passes.
 */
export interface ToolExtra {
  signal: AbortSignal;
  sessionId?: string;
  requestId?: string | number;
  _meta?: { progressToken?: string | number } & Record<string, unknown>;
  sendNotification?: (n: {
    method: string;
    params: Record<string, unknown>;
  }) => Promise<void>;
}

export interface ToolDef<I extends ZodRawShape, O extends ZodRawShape> {
  name: string;
  title: string;
  description: string;
  inputSchema: I;
  outputSchema?: O;
  annotations: ToolAnnotations;
  execute: (
    args: z.infer<z.ZodObject<I>>,
    ctx: RendobarContext,
    extra: ToolExtra,
  ) => Promise<unknown>;
}

export function defineTool<I extends ZodRawShape, O extends ZodRawShape>(
  def: ToolDef<I, O>,
): ToolDef<I, O> {
  return def;
}

// Common element type for heterogeneous tool arrays. Each ToolDef preserves
// its precise per-tool input/output shape internally; we widen only at the
// array boundary so iteration with `callLocalTool` works without TS
// trying to unify all the per-tool input schemas into an intersection.
//
// The cast is necessary because `execute` is contravariant in `args` — the
// per-tool args are narrower than `ZodRawShape`'s synthesized object.
// callLocalTool validates args against the Zod inputSchema before execute, so
// runtime safety holds; only the TS variance check needs the widening cast.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolDef = ToolDef<ZodRawShape, any>;
export const widen = <I extends ZodRawShape, O extends ZodRawShape>(t: ToolDef<I, O>): AnyToolDef =>
  // Variance escape hatch — see comment above.
  t as unknown as AnyToolDef;

/** The tools/list entry for a local tool. */
export function toolListing(tool: AnyToolDef): Tool {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    // Parsed into the SDK's Tool shape: zod's JSON Schema type allows boolean
    // subschemas that MCP's does not, and a shape our tools never produce.
    inputSchema: ToolSchema.shape.inputSchema.parse(z.toJSONSchema(z.object(tool.inputSchema), { io: "input" })),
    ...(tool.outputSchema === undefined
      ? {}
      : { outputSchema: ToolSchema.shape.outputSchema.parse(z.toJSONSchema(z.object(tool.outputSchema))) }),
    annotations: tool.annotations,
  };
}

/**
 * Run a local tool: validate the arguments, refresh an `rb login` token, map API
 * errors. Any other failure becomes an isError result the agent can read, as
 * the SDK's McpServer did for these tools before the proxy.
 */
export async function callLocalTool(
  tool: AnyToolDef,
  args: unknown,
  ctx: RendobarContext,
  extra: ToolExtra,
): Promise<CallToolResult> {
  const parsed = z.object(tool.inputSchema).safeParse(args ?? {});
  if (!parsed.success) return textError(`Invalid arguments for ${tool.name}: ${z.prettifyError(parsed.error)}`);
  try {
    return await withErrorMapping(ctx, tool.name, async () => {
      await ensureFreshOAuth(ctx);
      return tool.execute(parsed.data, ctx, extra);
    })();
  } catch (e) {
    return textError(e instanceof Error ? e.message : String(e));
  }
}

const textError = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });
