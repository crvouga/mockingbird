// HTTP port of the issue's requests/httpx adapter: preserve provider envelopes and cursors.
export const synchronize = async (
  fetcher: (request: Request) => Promise<Response>,
  base: string,
  collection: string,
  token: string,
  window: Record<string, string>,
) => {
  const records: Record<string, unknown>[] = []
  let next: string | null = null
  do {
    const query = new URLSearchParams(window)
    if (next) query.set("next_token", next)
    const response = await fetcher(
      new Request(`${base}/v2/usercollection/${collection}?${query}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
    )
    if (!response.ok) return { status: response.status, error: await response.json(), records }
    const body = (await response.json()) as {
      data: Record<string, unknown>[]
      next_token: string | null
    }
    records.push(...body.data)
    next = body.next_token
  } while (next)
  return { status: 200, records }
}
export const refresh = (
  fetcher: (request: Request) => Promise<Response>,
  base: string,
  refreshToken: string,
) =>
  fetcher(
    new Request(`${base}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: "mock_client",
        client_secret: "mock_client_secret",
      }),
    }),
  )
// Open Wearables reads one workout by id after a webhook or to fill in a summary.
export const workout = async (
  fetcher: (request: Request) => Promise<Response>,
  base: string,
  token: string,
  id: string,
) => {
  const response = await fetcher(
    new Request(`${base}/v2/usercollection/workout/${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  )
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}
