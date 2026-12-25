// How OpenCode reads a provider's refusal (packages/ai/src/provider-error.ts, v2.6.7), copied so that a request
// it would recover from is recovered from here too: one the model cannot take splits, a transient fault waits.

/** What a failed plugin model call reports: OpenCode's category, the HTTP status, and the wait the provider asked for. */
export function providerReport(error: unknown): { category?: string; status?: number; retryAfterMs?: number; message: string } | undefined {
  const seen = new Set<unknown>()
  for (let depth = 0; error && typeof error === "object" && depth < 8 && !seen.has(error); depth++) {
    seen.add(error)
    const value = error as { reason?: unknown; status?: unknown; retryAfterMs?: unknown; message?: unknown; cause?: unknown }
    if (typeof value.reason === "string") {
      return {
        category: value.reason,
        ...(typeof value.status === "number" ? { status: value.status } : {}),
        ...(typeof value.retryAfterMs === "number" ? { retryAfterMs: value.retryAfterMs } : {}),
        message: typeof value.message === "string" ? value.message : "",
      }
    }
    error = value.cause
  }
  return undefined
}

// Longer than the model's context window.
const OVERFLOW = [
  /prompt is too long/i,
  /input is too long for (?:the )?(?:requested|selected) model/i,
  /too large for the model'?s configured input limit/i,
  /input tokens exceeds? the model'?s? context limit/i,
  /exceeded this model context window limit/i,
  /exceeds the context window/i,
  /exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i,
  /input token count.*exceeds the maximum/i,
  /number of input tokens exceeds maximum length/i,
  /tokens in request more than max tokens allowed/i,
  /maximum prompt length is \d+/i,
  /reduce the length of the messages/i,
  /requested input length \d+ exceeds maximum input length/i,
  /maximum context length is \d+ tokens/i,
  /exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i,
  /input(?: \(\d+ tokens\))? is longer than the model'?s context length/i,
  /exceeds the limit of \d+/i,
  /exceeds the available context size/i,
  /greater than the context length/i,
  /`inputs` tokens \+ `max_new_tokens` must be <= \d+/i,
  /context window exceeds limit/i,
  /context window exceeded/i,
  /exceeded model token limit/i,
  /context[_ ]length[_ ]exceeded/i,
  /context length is only \d+ tokens/i,
  /input length.*exceeds.*context length/i,
  // Z.ai code 1261 arrives as `Prompt too long`, `Prompt exceeds max length` or `Prompt 超长`.
  /prompt (?:too long|exceeds max length|超长)/i,
  /too large for model with \d+ maximum context length/i,
  /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i,
  /model_context_window_exceeded/i,
  /range of input length should be/i,
  /too many tokens/i,
  /token limit exceeded/i,
  // Anthropic reports this with code `request_too_large`, which OpenCode reads from the body and a plugin's
  // error does not carry, so its wording is matched here.
  /input length.*exceed(?:s|ed)? context limit/i,
]

// Over a byte cap, which inline media almost always accounts for.
const PAYLOAD = [
  /request entity too large/i,
  /payload too large/i,
  /request too large/i,
  /\bdecoded body exceeds \d+ bytes\b/i,
  /\brequest bodies must be at most \d+(?:\.\d+)?\s*(?:b|bytes|kb|kib|mb|mib|gb|gib)\b/i,
  /\bmessage size \(\d+ bytes\) exceeds [\d.]+\s*mb limit\b/i,
  /\brequest body(?: is)? too large\b/i,
  /\brequest size exceeds the limit of\b/i,
  /\bexceeds the body size limit\b/i,
  /\brequest exceeds the maximum (?:size|number of bytes)\b/i,
  /\buse a smaller request size\b/i,
]

// Throttles and output limits that merely sound like overflow; they are not fixed by sending less history.
const NOT_OVERFLOW = [
  /^(throttling error|service unavailable):/i,
  /rate limit/i,
  /too many requests/i,
  // Byte caps, which the list above already reads as payload; kept from OpenCode so its wording stays whole.
  /\brequest size exceeds the limit of\b/i,
  /\brequest bodies must be at most\b/i,
  /max[_ ]tokens must be less than/i,
  /too many tokens(?: per day)?, please wait/i,
]

const NO_BODY = /^4(?:00|13)\s*(status code)?\s*\(no body\)/i

/** Whether the provider refused the request as too large to take, by tokens or by bytes. */
export function isTooLarge(error: unknown): boolean {
  const seen = new Set<unknown>()
  for (let depth = 0; error && depth < 8 && !seen.has(error); depth++) {
    seen.add(error)
    const value = typeof error === "object" ? error as { status?: unknown; message?: unknown; cause?: unknown } : undefined
    const message = typeof error === "string" ? error : typeof value?.message === "string" ? value.message : ""
    // Byte caps are read first: gateways wrap them in overflow wording.
    if (value?.status === 413 || PAYLOAD.some(pattern => pattern.test(message))) return true
    if (!NOT_OVERFLOW.some(pattern => pattern.test(message)) && (OVERFLOW.some(pattern => pattern.test(message)) || NO_BODY.test(message))) return true
    error = value?.cause
  }
  return false
}
