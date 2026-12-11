export type RestrictedFetchOptions = {
  /**
   * Whether a host may be called. Asked about every request to a public https host, and about no
   * other, which are always refused. Default: all of them.
   */
  allow?(url: URL): boolean | Promise<boolean>
  /** Give up on a request after this long. Default 10 000 ms. */
  timeoutMs?: number
  /** Requests a minute, over all hosts. Default: no limit. */
  perMinute?: number
}

/** https on its standard port, at a name with a top-level domain: no IP address, nothing private. */
export function isPublicHost(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    /^([a-z0-9-]+\.)+[a-z][a-z0-9-]+$/.test(url.hostname) &&
    !/\.(localhost|local|internal|lan|home|corp|test|invalid|onion|arpa)$/.test(url.hostname)
  )
}

/**
 * A `fetch` for emulators that strangers can configure. They deliver webhooks wherever they are
 * told to, so a public host must limit where that is. Redirects are returned, never followed.
 *
 * It goes by the name, not the address the name resolves to: on a network with private services,
 * which a Worker is not on, keep the process from reaching them as well.
 *
 * Pass it as the fleet's `fetch` for webhooks. A few emulators also call out by themselves; in a
 * Worker that runs nothing else, `globalThis.fetch = restrictFetch(globalThis.fetch)` covers all.
 */
export function restrictFetch(
  send: typeof globalThis.fetch,
  options: RestrictedFetchOptions = {},
): typeof globalThis.fetch {
  let minute = 0
  let sent = 0
  const restricted = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (!isPublicHost(url))
      throw new TypeError(`refused to call ${url.host}: only public https hosts are allowed`)
    if (options.allow && !(await options.allow(url)))
      throw new TypeError(`refused to call ${url.host}: it is not allowed`)
    if (options.perMinute !== undefined) {
      const now = Math.floor(Date.now() / 60_000)
      if (now !== minute) {
        minute = now
        sent = 0
      }
      if (++sent > options.perMinute)
        throw new TypeError("too many outbound requests; retry in a minute")
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000)
    return send(
      new Request(request, {
        redirect: "manual",
        signal: AbortSignal.any([request.signal, timeout]),
      }),
    )
  }
  return restricted as typeof globalThis.fetch
}
