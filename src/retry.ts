import { setTimeout as delay } from "node:timers/promises"
import { providerReport } from "./provider-error.ts"

// The retry policy OpenCode applies to its own model calls (packages/core/src/model-retry.ts, v2.6.7): exponential
// backoff from 2 s, capped at 10 s per gap, at most 10 retries — about 84 s when every attempt fails — and never
// shorter than the wait the provider asked for, bounded to 15 minutes.
export const MAX_RETRIES = 10
const FIRST_DELAY_MS = 2_000
const GAP_MAX_MS = 10_000
const RETRY_AFTER_MAX_MS = 15 * 60_000

export function retryDelay(attempt: number, retryAfterMs?: number): number {
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(Math.min(FIRST_DELAY_MS * 2 ** attempt, GAP_MAX_MS), retryAfterMs ?? 0))
}

/** A connection that failed may follow a billed request. Keep this narrow: only affirmative transport faults. */
export function isConnectionLoss(error: unknown): boolean {
  const seen = new Set<unknown>()
  for (let depth = 0; error && depth < 8 && !seen.has(error); depth++) {
    seen.add(error)
    const value = typeof error === "object" ? error as { code?: unknown; message?: unknown; cause?: unknown } : undefined
    const message = typeof error === "string" ? error : typeof value?.message === "string" ? value.message : ""
    const code = typeof value?.code === "string" ? value.code : ""
    if (/\b(?:ECONNRESET|EPIPE|UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE)\b/i.test(`${code} ${message}`) ||
        /\bconnection lost while reading the response\b|\bsocket hang up\b|\bsocket connection was closed unexpectedly\b/i.test(message)) return true
    error = value?.cause
  }
  return false
}

// A plan or balance limit shares the throttling category; waiting rarely helps, so its wording is told apart the
// way OpenCode tells it apart by error code, which a plugin's error does not carry. The last line covers how
// Chinese gateways phrase the same refusals.
const QUOTA = /insufficient[-_\s]?(?:quota|balance)|(?<!token_)quota[-_\s]?exceeded|exceeded (?:your |the )?(?:current )?quota|budget exceeded|usage limit|(?<!rate[-_\s]?)limit exhausted|package has expired|plan does not yet include|usage_not_included|billing_error|limiterror|limitgoactive|creditlimitexceeded|余额不足|欠费|(?:套餐|资源包)已?(?:过期|到期|用尽|用完|耗尽)|额度已(?:用完|用尽|耗尽)/i
// A certificate failure is permanent until the trust store changes, so another attempt cannot fix it.
const CERTIFICATE = /ERR_CERT_|ERR_TLS_CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|CERT_SIGNATURE_FAILURE|CERT_REVOKED/

/**
 * Whether OpenCode would send the same request again: throttles, overload, server faults and lost connections.
 * Credentials, rejected requests and content blocks fail at once.
 */
export function isRetryable(error: unknown): boolean {
  if (isConnectionLoss(error)) return true
  const report = providerReport(error)
  if (!report) return false
  if (report.category === "overloaded") return true
  if (report.category === "rate_limit") return !QUOTA.test(report.message)
  if (report.category !== "provider") return false
  return !CERTIFICATE.test(report.message)
}

export function retryAfterMs(error: unknown): number | undefined {
  return providerReport(error)?.retryAfterMs
}

export async function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  await delay(ms, undefined, { signal })
}
