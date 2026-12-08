/**
 * `JSON.parse` for MAX payloads. MAX ids (`user_id`, `chat_id`, `marker`, `seq`) are int64; an
 * integer that does not fit a JS safe integer becomes its exact decimal string, using the
 * reviver's source text (Node 24+). Everything else parses as usual.
 */
export function parseMaxJson(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' &&
    !Number.isSafeInteger(value) &&
    context?.source !== undefined &&
    /^-?\d+$/.test(context.source)
      ? context.source
      : value,
  );
}
