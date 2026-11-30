import type { StorageRoute } from "../node/route.ts";

/**
 * A fetch that hands each request to `route` the way a shell's protocol
 * handler would, adding the headers a browser adds to a same-origin request:
 * `Origin` on every request but a GET or HEAD, and `Sec-Fetch-Site`.
 */
export function routeFetch(route: StorageRoute, origin: string): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") headers.set("Origin", origin);
    headers.set("Sec-Fetch-Site", "same-origin");
    const request = new Request(input, { ...init, headers, duplex: "half" } as RequestInit);
    const response = await route.handle(request);
    if (!response) throw new TypeError("Failed to fetch");
    return response;
  }) as typeof fetch;
}
