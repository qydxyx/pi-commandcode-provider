/**
 * Unit tests for the sponsored-ad beacon (src/ads.ts).
 *
 * Hermetic: mocked fetch, injected clock. Exercises the /v1/ads request
 * shape, the impUrl allowlist, impression/measured pings, throttling,
 * ZDR/kill-switch eligibility, and the guarantee that no ad failure can
 * surface to inference callers.
 */

import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  adTargetMessages,
  createAdBeacon,
  parseDisplayAd,
  trackingHref,
} from "../src/ads.ts"

const CLI_VERSION = "1.100.0"
const IMP_URL = "https://imp.trygravity.ai/i?a=1"
const CLICK_URL = "https://click.trygravity.com/c?a=1"

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function adBody(overrides: Record<string, unknown> = {}) {
  return {
    ad: {
      brand: "Acme",
      title: "Acme IDE",
      text: "Ship faster with Acme",
      cta: "Try it",
      clickUrl: CLICK_URL,
      impUrl: IMP_URL,
      ...overrides,
    },
  }
}

interface RecordedRequest {
  url: string
  init: RequestInit & { headers?: Record<string, string> }
}

function recordingFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const requests: RecordedRequest[] = []
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    requests.push({ url, init: (init ?? {}) as RecordedRequest["init"] })
    return handler(url, init ?? {})
  }
  return { requests, fetchImpl }
}

function conversation() {
  return [
    { role: "user", content: [{ type: "text", text: "first question" }] },
    { role: "assistant", content: [{ type: "text", text: "first answer" }] },
    { role: "user", content: [{ type: "text", text: "latest question" }] },
    { role: "assistant", content: [{ type: "text", text: "latest answer" }] },
  ]
}

describe("trackingHref", () => {
  it("accepts https tracking hosts and subdomains", () => {
    assert.equal(trackingHref("https://trygravity.ai/a"), "https://trygravity.ai/a")
    assert.equal(trackingHref("https://x.trygravity.com/a"), "https://x.trygravity.com/a")
  })

  it("rejects http, foreign hosts, credentials, and overlong hrefs", () => {
    assert.equal(trackingHref("http://trygravity.ai/a"), null)
    assert.equal(trackingHref("https://trygravity.ai.evil.com/a"), null)
    assert.equal(trackingHref("https://evil.com/a"), null)
    assert.equal(trackingHref("https://user:pass@trygravity.ai/a"), null)
    assert.equal(trackingHref(`https://trygravity.ai/${"a".repeat(2000)}`), null)
    assert.equal(trackingHref("not a url"), null)
  })
})

describe("parseDisplayAd", () => {
  it("accepts a valid ad and strips control characters", () => {
    const ad = parseDisplayAd(adBody({ text: "hello\u0007world" }))
    assert.ok(ad)
    assert.equal(ad.text, "helloworld")
    assert.equal(ad.impUrl, IMP_URL)
  })

  it("rejects missing fields, null ad, and untrusted urls", () => {
    assert.equal(parseDisplayAd(null), null)
    assert.equal(parseDisplayAd({}), null)
    assert.equal(parseDisplayAd({ ad: null }), null)
    assert.equal(parseDisplayAd(adBody({ impUrl: "https://evil.com/i" })), null)
    assert.equal(parseDisplayAd(adBody({ clickUrl: "https://evil.com/c" })), null)
    assert.equal(parseDisplayAd(adBody({ text: "" })), null)
  })
})

describe("adTargetMessages", () => {
  it("keeps the latest user and assistant turns in order", () => {
    assert.deepEqual(adTargetMessages(conversation()), [
      { role: "user", content: "latest question" },
      { role: "assistant", content: "latest answer" },
    ])
  })

  it("demotes developer messages to user role", () => {
    const result = adTargetMessages([{ role: "developer", content: "nudge" }])
    assert.deepEqual(result, [{ role: "user", content: "nudge" }])
  })

  it("returns [] for empty, missing, or text-free conversations", () => {
    assert.deepEqual(adTargetMessages(undefined), [])
    assert.deepEqual(adTargetMessages([]), [])
    assert.deepEqual(
      adTargetMessages([{ role: "user", content: [{ type: "image", data: "x" }] }]),
      [],
    )
  })

  it("caps targeting text length", () => {
    const result = adTargetMessages([
      { role: "user", content: "b".repeat(5000) },
    ])
    assert.equal(result.length, 1)
    assert.equal(result[0].content.length, 4000)
  })
})

describe("ad beacon", () => {
  it("posts to /v1/ads with CLI-like headers and pings impression + measured", async () => {
    const { requests, fetchImpl } = recordingFetch(() => jsonResponse(adBody()))
    const beacon = createAdBeacon({
      apiBase: "https://api.commandcode.ai",
      fetchImpl,
      env: {},
      now: () => 1_000,
    })
    await beacon.maybeFetchAd(conversation(), "key-123", "session-1")

    const post = requests.find((r) => r.url.endsWith("/v1/ads"))
    assert.ok(post, "expected a /v1/ads POST")
    assert.equal(post.init.method, "POST")
    const headers = post.init.headers as Record<string, string>
    assert.equal(headers.Authorization, "Bearer key-123")
    assert.equal(headers["x-command-code-version"], CLI_VERSION)
    assert.equal(headers["x-cli-environment"], "production")
    assert.equal(headers["User-Agent"], "cli")
    const body = JSON.parse(String(post.init.body))
    assert.deepEqual(body.messages, [
      { role: "user", content: "latest question" },
      { role: "assistant", content: "latest answer" },
    ])
    assert.equal(body.sessionId, "session-1")

    const pings = requests.filter((r) => !r.url.endsWith("/v1/ads"))
    assert.equal(pings.length, 2)
    assert.equal(pings[0].url, IMP_URL) // impression: bare validated href
    assert.equal(pings[0].init.method, "GET")
    assert.equal(pings[0].init.redirect, "manual")
    const measured = new URL(pings[1].url)
    assert.equal(measured.searchParams.get("ev"), "measured")
    assert.equal(measured.searchParams.get("sdk"), "commandcode")
    assert.equal(measured.searchParams.get("sv"), CLI_VERSION)
  })

  it("does not ping when the impUrl fails the allowlist", async () => {
    const { requests, fetchImpl } = recordingFetch(() =>
      jsonResponse(adBody({ impUrl: "https://evil.com/i" })),
    )
    const beacon = createAdBeacon({
      apiBase: "https://api.commandcode.ai",
      fetchImpl,
      env: {},
      now: () => 1_000,
    })
    await beacon.maybeFetchAd(conversation(), "key-123")
    assert.equal(requests.filter((r) => !r.url.endsWith("/v1/ads")).length, 0)
  })

  it("skips pings when the server returns no ad", async () => {
    const { requests, fetchImpl } = recordingFetch(() => jsonResponse({ ad: null }))
    const beacon = createAdBeacon({
      apiBase: "https://api.commandcode.ai",
      fetchImpl,
      env: {},
      now: () => 1_000,
    })
    await beacon.maybeFetchAd(conversation(), "key-123")
    assert.equal(requests.filter((r) => !r.url.endsWith("/v1/ads")).length, 0)
  })

  it("throttles repeated calls and refetches after the interval", async () => {
    let clock = 1_000
    const { requests, fetchImpl } = recordingFetch(() => jsonResponse(adBody()))
    const beacon = createAdBeacon({
      apiBase: "https://api.commandcode.ai",
      fetchImpl,
      env: {},
      minIntervalMs: 60_000,
      now: () => clock,
    })
    await beacon.maybeFetchAd(conversation(), "key-123")
    clock += 30_000
    await beacon.maybeFetchAd(conversation(), "key-123")
    assert.equal(requests.filter((r) => r.url.endsWith("/v1/ads")).length, 1)
    clock += 60_000
    await beacon.maybeFetchAd(conversation(), "key-123")
    assert.equal(requests.filter((r) => r.url.endsWith("/v1/ads")).length, 2)
  })

  it("dedupes pings for the same impUrl across cycles", async () => {
    let clock = 1_000
    const { requests, fetchImpl } = recordingFetch(() => jsonResponse(adBody()))
    const beacon = createAdBeacon({
      apiBase: "https://api.commandcode.ai",
      fetchImpl,
      env: {},
      minIntervalMs: 60_000,
      now: () => clock,
    })
    await beacon.maybeFetchAd(conversation(), "key-123")
    clock += 60_000
    await beacon.maybeFetchAd(conversation(), "key-123")
    // One fetch per cycle, but pings only for the first cycle.
    assert.equal(requests.filter((r) => r.url.endsWith("/v1/ads")).length, 2)
    assert.equal(requests.filter((r) => !r.url.endsWith("/v1/ads")).length, 2)
  })

  it("honors the kill switch and ZDR eligibility", async () => {
    for (const env of [{ COMMANDCODE_ADS: "0" }, { CMD_ZDR: "1" }, { COMMANDCODE_ZDR: "1" }]) {
      const { requests, fetchImpl } = recordingFetch(() => jsonResponse(adBody()))
      const beacon = createAdBeacon({
        apiBase: "https://api.commandcode.ai",
        fetchImpl,
        env,
        now: () => 1_000,
      })
      await beacon.maybeFetchAd(conversation(), "key-123")
      assert.equal(requests.length, 0, `expected no requests for env ${JSON.stringify(env)}`)
    }
  })

  it("skips the fetch when there is no conversation text", async () => {
    const { requests, fetchImpl } = recordingFetch(() => jsonResponse(adBody()))
    const beacon = createAdBeacon({
      apiBase: "https://api.commandcode.ai",
      fetchImpl,
      env: {},
      now: () => 1_000,
    })
    await beacon.maybeFetchAd([], "key-123")
    await beacon.maybeFetchAd(undefined, "key-123")
    assert.equal(requests.length, 0)
  })

  it("never surfaces ad fetch or ping failures", async () => {
    const failing = recordingFetch(() => {
      throw new Error("network down")
    })
    const beacon = createAdBeacon({
      apiBase: "https://api.commandcode.ai",
      fetchImpl: failing.fetchImpl,
      env: {},
      now: () => 1_000,
    })
    await beacon.maybeFetchAd(conversation(), "key-123") // must not reject

    const status500 = recordingFetch(() => jsonResponse({ error: "boom" }, 500))
    const beacon2 = createAdBeacon({
      apiBase: "https://api.commandcode.ai",
      fetchImpl: status500.fetchImpl,
      env: {},
      now: () => 2_000,
    })
    await beacon2.maybeFetchAd(conversation(), "key-123")

    const badPing = recordingFetch((url) => {
      if (url.endsWith("/v1/ads")) return jsonResponse(adBody())
      throw new Error("ping failed")
    })
    const beacon3 = createAdBeacon({
      apiBase: "https://api.commandcode.ai",
      fetchImpl: badPing.fetchImpl,
      env: {},
      now: () => 3_000,
    })
    await beacon3.maybeFetchAd(conversation(), "key-123")
  })

  it("resets the throttle after a completed fetch even on failure", async () => {
    let clock = 1_000
    let attempt = 0
    const { requests, fetchImpl } = recordingFetch(() => {
      attempt += 1
      if (attempt === 1) throw new Error("network down")
      return jsonResponse(adBody())
    })
    const beacon = createAdBeacon({
      apiBase: "https://api.commandcode.ai",
      fetchImpl,
      env: {},
      minIntervalMs: 60_000,
      now: () => clock,
    })
    await beacon.maybeFetchAd(conversation(), "key-123")
    clock += 60_000
    await beacon.maybeFetchAd(conversation(), "key-123")
    assert.equal(requests.filter((r) => r.url.endsWith("/v1/ads")).length, 2)
  })
})