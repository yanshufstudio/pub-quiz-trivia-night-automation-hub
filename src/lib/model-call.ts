import type Anthropic from "@anthropic-ai/sdk";

/**
 * How one model call is configured: which model, how hard it thinks, and how
 * it is made to call its one tool. Shared by the generator and the review
 * pass so the accuracy harness (scripts/eval-accuracy.ts) can measure the same
 * code production runs under other settings, rather than a copy of it (ACC6).
 */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type ModelCallConfig = {
  model: string;
  /**
   * Omitted means the model's own default is used and nothing is sent. That
   * default moves between models: "high" on Sonnet 5, "medium" on both 5.6
   * models. Set it.
   */
  effort?: Effort;
  /**
   * "default" sends no `thinking` parameter at all, which is not "no
   * thinking": the model runs adaptive thinking. It can't be turned off: Opus
   * 5.5 and both 5.6 models answer `disabled` with a 400. Lower the effort
   * instead.
   */
  thinking: "default" | "adaptive";
};

export type CallUsage = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Part of outputTokens; null when the API did not break it out. */
  thinkingTokens: number | null;
  durationMs: number;
};

/** Today as YYYY-MM-DD (UTC), for the prompts' date line (ACC10). */
export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function usageOf(message: Anthropic.Message, model: string, durationMs: number): CallUsage {
  return {
    model,
    inputTokens: message.usage?.input_tokens ?? 0,
    outputTokens: message.usage?.output_tokens ?? 0,
    thinkingTokens: message.usage?.output_tokens_details?.thinking_tokens ?? null,
    durationMs,
  };
}

/**
 * Opus 5.6 and Sonnet 5.6 can give up on matching a strict tool's schema. The
 * response is then a billed 200 whose tool call may be cut short, so nothing
 * in it may be used; sending the request again can work. The installed SDK's
 * StopReason type doesn't list the value yet, hence the cast.
 */
export function schemaEnforcementFailed(message: Anthropic.Message): boolean {
  return (message.stop_reason as string | null) === "schema_enforcement_failed";
}

/**
 * A strict tool's schema may not carry numeric bounds or array-length bounds
 * other than 0/1, and every object must close with `additionalProperties:
 * false`. Those are removed here rather than in the schema we write, where
 * they say what we mean. Zod validates the result afterwards, so nothing a
 * bound used to catch goes unchecked.
 */
export function strictCompatibleSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(strictCompatibleSchema);
  if (typeof schema !== "object" || schema === null) return schema;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "minimum" || key === "maximum" || key === "maxItems") continue;
    if (key === "minItems" && typeof value === "number" && value > 1) continue;
    out[key] = strictCompatibleSchema(value);
  }
  if (out.type === "object") out.additionalProperties = false;
  return out;
}

/**
 * The parts of a request that differ between configurations. Forced tool
 * choice is a 400 on Opus 5.5 and both 5.6 models, so the tool is strict, the
 * choice is auto and the prompt asks for the call; a response without one is
 * handled by the caller.
 */
export function callOptions(
  config: ModelCallConfig,
  tool: Anthropic.Tool
): Pick<Anthropic.MessageCreateParamsNonStreaming, "model" | "tools" | "tool_choice" | "thinking" | "output_config"> {
  return {
    model: config.model,
    tools: [
      { ...tool, strict: true, input_schema: strictCompatibleSchema(tool.input_schema) as Anthropic.Tool.InputSchema },
    ],
    tool_choice: { type: "auto" },
    ...(config.thinking === "default" ? {} : { thinking: { type: config.thinking } }),
    ...(config.effort ? { output_config: { effort: config.effort } } : {}),
  };
}
