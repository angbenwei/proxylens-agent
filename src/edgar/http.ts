export function createSecFetch(
  userAgent: string,
  fetchImpl: typeof fetch = fetch,
  minIntervalMs = 110
): (url: string) => Promise<Response> {
  if (!userAgent.trim()) throw new Error("SEC_USER_AGENT is required");

  let queue = Promise.resolve();
  let lastRequestAt = 0;

  const request = async (url: string): Promise<Response> => {
    const previous = queue;
    let release!: () => void;
    queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;

    try {
      const intervalMs = minIntervalMs > 0 ? minIntervalMs + 5 : 0;
      const waitMs = Math.max(0, intervalMs - (Date.now() - lastRequestAt));
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
      lastRequestAt = Date.now();
      return await fetchImpl(url, {
        headers: {
          "User-Agent": userAgent,
          "Accept-Encoding": "gzip, deflate"
        }
      });
    } finally {
      release();
    }
  };

  return async (url: string): Promise<Response> => {
    let response = await request(url);
    if (response.status === 429 || response.status >= 500) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      response = await request(url);
    }
    if (response.status === 403) {
      throw new Error(`SEC returned 403 for ${url}; check SEC_USER_AGENT`);
    }
    if (!response.ok) throw new Error(`SEC request failed (${response.status}) for ${url}`);
    return response;
  };
}
