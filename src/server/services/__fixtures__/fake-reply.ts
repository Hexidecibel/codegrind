// =============================================================================
// fakeReply: a canned Anthropic 200 in whichever shape the request asked for
// =============================================================================
// TEST-ONLY. The Anthropic adapter sends a structured call in one of two
// shapes, depending on the model and on `preferJsonOutput`:
//
//   - a tool call: `tools` + `tool_choice` (forced `{type:'tool', name}` on
//     models that accept it, `{type:'auto'}` on Sonnet 5.5 and the others that
//     reject forced tool use), answered with a `tool_use` block;
//   - structured outputs: `output_config.format`, answered with the JSON as a
//     `text` block.
//
// A fake SDK that only knew the first shape would answer a structured-outputs
// request with a tool_use block the adapter never looks for. This helper reads
// the body and answers in kind, so every test that fakes the SDK exercises the
// same unwrapping production does.

export interface FakeReplyOptions {
  /** stop_reason to report. Defaults to what a clean answer reports in that shape. */
  stop?: string;
  outputTokens?: number;
  model?: string;
  /** Cut the JSON text short, the way a max_tokens stop does in JSON mode. */
  truncateJson?: boolean;
}

interface FakeBody {
  output_config?: unknown;
  tool_choice?: { name?: string };
  tools?: { name?: string }[];
}

export function fakeReply(body: unknown, input: Record<string, unknown>, opts: FakeReplyOptions = {}) {
  const b = (body ?? {}) as FakeBody;
  const usage = { input_tokens: 100, output_tokens: opts.outputTokens ?? 200, cache_read_input_tokens: 0 };
  const model = opts.model ?? 'claude-fixture';
  if (b.output_config) {
    const json = JSON.stringify(input);
    return {
      model,
      stop_reason: opts.stop ?? 'end_turn',
      usage,
      content: [{ type: 'text', text: opts.truncateJson ? json.slice(0, Math.max(1, json.length - 7)) : json }],
    };
  }
  const name = b.tool_choice?.name ?? b.tools?.[0]?.name;
  return {
    model,
    stop_reason: opts.stop ?? 'tool_use',
    usage,
    content: [{ type: 'tool_use', id: 'toolu_fixture', name, input }],
  };
}

/** The tool's name, whichever shape the body is in (structured outputs carry none). */
export function toolNameOf(body: unknown): string | undefined {
  const b = (body ?? {}) as FakeBody;
  return b.tool_choice?.name ?? b.tools?.[0]?.name;
}

/** The response schema, whichever shape the body is in. */
export function schemaOf(body: unknown): Record<string, unknown> {
  const b = (body ?? {}) as {
    output_config?: { format?: { schema?: Record<string, unknown> } };
    tools?: { input_schema?: Record<string, unknown> }[];
  };
  return b.output_config?.format?.schema ?? b.tools?.[0]?.input_schema ?? {};
}

/**
 * Re-shape a canned tool_use reply to match the request it answers. Tests that
 * queue replies ahead of time (mockResolvedValueOnce) cannot see the body, so
 * the fake SDK runs each queued reply through this: a structured-outputs
 * request gets the tool input back as JSON text (cut short on max_tokens), a
 * tool request gets the reply untouched.
 */
export function adaptReplyToBody<R>(body: unknown, reply: R): R {
  const b = (body ?? {}) as FakeBody;
  const r = reply as { stop_reason?: string; content?: { type: string; input?: unknown }[] } | undefined;
  if (!b.output_config || !r?.content) return reply;
  const tool = r.content.find((c) => c.type === 'tool_use');
  if (!tool) return reply;
  const json = JSON.stringify(tool.input ?? {});
  const truncated = r.stop_reason === 'max_tokens';
  return {
    ...r,
    stop_reason: r.stop_reason === 'tool_use' ? 'end_turn' : r.stop_reason,
    content: [{ type: 'text', text: truncated ? json.slice(0, Math.max(1, json.length - 7)) : json }],
  } as R;
}
