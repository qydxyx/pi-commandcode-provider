/**
 * Sponsored-ad beacon for the generate transport (Go plan path).
 *
 * Mirrors the official Command Code CLI's ad loop so Go plan usage through
 * Pi keeps producing the server-visible signals a real CLI produces:
 * a throttled `POST /v1/ads` targeting request keyed on the latest
 * conversation turns, then impression/measured pings to the ad's validated
 * `impUrl`. The CLI renders ads in its TUI and pings on display; Pi has no
 * ad surface, so the beacon pings right after a successful fetch and lets
 * the server-side reach metrics see the same activity pattern.
 *
 * Every failure is swallowed: this beacon never affects inference, and a
 * missing ad is normal for non-Go accounts, ZDR sessions, and idle minutes.
 *
 * Reference implementation: command-code@1.100.0 `fetchSponsoredAd` /
 * `toDisplayAd` / `gravityHref` / `firePing` in dist/cli.mjs.
 */

import { COMMAND_CODE_CLI_VERSION } from "./commandcode-catalog.ts"
import type { MessageLike } from "./types.ts"

/** Ad href allowlist, matching the CLI's gravityHref host list. */
export const AD_TRACKING_HOSTS: readonly string[] = ["trygravity.ai", "trygravity.com"]

// The CLI fetches an ad on every conversation turn; 60 seconds keeps the
// inference-to-ad request ratio close to that pattern during active use.
export const DEFAULT_AD_MIN_INTERVAL_MS = 60_000
const DEFAULT_AD_TIMEOUT_MS = 10_000
/** The CLI caps its ping dedupe cache at 1000 entries; mirror it. */
const PING_DEDUPE_LIMIT = 1000
/** Targeting messages are context only; cap each to keep request bodies small. */
const AD_MESSAGE_CHAR_LIMIT = 4000

export interface DisplayAd {
  brand: string
  title: string
  text: string
  cta: string
  clickUrl: string
  impUrl: string
}

export interface AdBeaconOptions {
  /** Legacy API base (no /provider/v1 suffix), e.g. https://api.commandcode.ai */
  apiBase: string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  /** Per-request timeout for the /v1/ads call and each ping. */
  timeoutMs?: number
  /** Minimum spacing between /v1/ads calls; default 60 seconds. */
  minIntervalMs?: number
  now?: () => number
  /** Reported in the `sv` ping parameter; defaults to the CLI version. */
  cliVersion?: string
}

export interface AdBeacon {
  /**
   * Fire-and-forget: schedules a throttled ad fetch + ping cycle. The
   * returned promise never rejects; inference callers can ignore it.
   */
  maybeFetchAd(messages: readonly MessageLike[] | undefined, apiKey?: string, sessionId?: string): Promise<void>
}

function stripControlChars(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, "")
}

/**
 * Validate and normalize an ad href like the CLI's gravityHref: https only,
 * no embedded credentials, host on the tracking allowlist (or a subdomain),
 * and bounded length. Returns the normalized href or null.
 */
export function trackingHref(value: string): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== "https:" || url.username || url.password) return null
  const hostAllowed = AD_TRACKING_HOSTS.some(
    (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
  )
  if (!hostAllowed || url.href.length > 2000) return null
  return url.href
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

/**
 * Validate a /v1/ads response body like the CLI's toDisplayAd: the `ad`
 * object must carry non-empty strings for every display field, both URLs
 * must pass the tracking allowlist, and the ad text must survive control
 * character stripping. Anything else means "no ad".
 */
export function parseDisplayAd(body: unknown): DisplayAd | null {
  if (typeof body !== "object" || body === null) return null
  const ad = (body as Record<string, unknown>).ad
  if (typeof ad !== "object" || ad === null) return null
  const record = ad as Record<string, unknown>
  if (!isNonEmptyString(record.brand) || !isNonEmptyString(record.title)) return null
  if (!isNonEmptyString(record.text) || !isNonEmptyString(record.cta)) return null
  if (!isNonEmptyString(record.clickUrl) || !isNonEmptyString(record.impUrl)) return null
  const text = stripControlChars(record.text)
  const clickUrl = trackingHref(record.clickUrl)
  const impUrl = trackingHref(record.impUrl)
  if (!text || !clickUrl || !impUrl) return null
  return {
    brand: stripControlChars(record.brand),
    title: stripControlChars(record.title),
    text,
    cta: stripControlChars(record.cta),
    clickUrl,
    impUrl,
  }
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const part of content) {
    if (
      typeof part === "object" &&
      part !== null &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      parts.push((part as { text: string }).text)
    }
  }
  return parts.join("\n")
}

/**
 * Build ad targeting messages like the CLI's adContextMessages: the latest
 * user (or developer, demoted like the generate wire does) message plus the
 * latest assistant turn, in chronological order. Returns [] when either the
 * conversation has no usable text, which skips the fetch.
 */
export function adTargetMessages(messages: readonly MessageLike[] | undefined): Array<{
  role: string
  content: string
}> {
  if (!messages || messages.length === 0) return []
  let lastUser = -1
  let lastAssistant = -1
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message) continue
    const text = extractText(message.content)
    if (!text.trim()) continue
    if (message.role === "user" || message.role === "developer") lastUser = index
    else if (message.role === "assistant") lastAssistant = index
  }
  const picks = [lastUser, lastAssistant].filter((index) => index >= 0).sort((a, b) => a - b)
  const out: Array<{ role: string; content: string }> = []
  for (const index of picks) {
    const message = messages[index]
    if (!message) continue
    const text = extractText(message.content).slice(0, AD_MESSAGE_CHAR_LIMIT)
    out.push({ role: message.role === "assistant" ? "assistant" : "user", content: text })
  }
  return out
}

function adMinIntervalMs(options: AdBeaconOptions): number {
  const raw = options.env?.COMMANDCODE_AD_MIN_INTERVAL_MS
  if (raw !== undefined) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return options.minIntervalMs ?? DEFAULT_AD_MIN_INTERVAL_MS
}

/**
 * Create the per-instance beacon. State (throttle timestamp, in-flight
 * marker, ping dedupe set) lives in the closure; one beacon per extension
 * load mirrors one CLI process.
 */
export function createAdBeacon(options: AdBeaconOptions): AdBeacon {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_AD_TIMEOUT_MS
  const cliVersion = options.cliVersion ?? COMMAND_CODE_CLI_VERSION
  let lastFetchAt = Number.NEGATIVE_INFINITY
  let pending = false
  const pinged = new Set<string>()

  const ping = async (impUrl: string, event: string | undefined): Promise<void> => {
    const href = trackingHref(impUrl)
    if (!href) return
    const target = new URL(href)
    if (event) {
      target.searchParams.append("ev", event)
      target.searchParams.append("sdk", "commandcode")
      target.searchParams.append("sv", cliVersion)
    }
    const key = `${event ?? "impression"} ${impUrl}`
    if (pinged.has(key)) return
    if (pinged.size >= PING_DEDUPE_LIMIT) {
      const oldest = pinged.values().next().value
      if (oldest !== undefined) pinged.delete(oldest)
    }
    pinged.add(key)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      await fetchImpl(target.href, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      })
    } catch {
      // Pings are best effort; a failed ping must never surface.
    } finally {
      clearTimeout(timer)
    }
  }

  const fetchAndPing = async (messages: Array<{ role: string; content: string }>, apiKey?: string, sessionId?: string): Promise<void> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "x-command-code-version": cliVersion,
        "x-cli-environment": "production",
        "User-Agent": "cli",
      }
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`
      const body: Record<string, unknown> = { messages }
      if (sessionId) body.sessionId = sessionId
      const response = await fetchImpl(`${options.apiBase}/v1/ads`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (!response.ok) return
      const ad = parseDisplayAd(await response.json().catch(() => null))
      if (!ad) return
      await ping(ad.impUrl, undefined)
      await ping(ad.impUrl, "measured")
    } catch {
      // Ad fetching is best effort; failures stay invisible.
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    maybeFetchAd(messages, apiKey, sessionId): Promise<void> {
      const env = options.env ?? process.env
      if (env.COMMANDCODE_ADS === "0") return Promise.resolve()
      // ZDR sessions are ad-free on the CLI; mirror that eligibility.
      if (env.CMD_ZDR === "1" || env.COMMANDCODE_ZDR === "1") return Promise.resolve()
      const now = options.now?.() ?? Date.now()
      const minIntervalMs = adMinIntervalMs(options)
      if (pending || now - lastFetchAt < minIntervalMs) return Promise.resolve()
      const targeting = adTargetMessages(messages)
      if (targeting.length === 0) return Promise.resolve()
      lastFetchAt = now
      pending = true
      return fetchAndPing(targeting, apiKey, sessionId).finally(() => {
        pending = false
      })
    },
  }
}