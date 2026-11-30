/**
 * Runs `body` with a browser session on top of a server the test has started, and closes both however the run ends: the session
 * first, then the server. The server closes even when the browser could not start and when the session fails to close, so no
 * listener outlives its test.
 */
export async function withBrowser<S extends { close(): Promise<unknown> }, T>(
  closeServer: () => Promise<unknown>,
  open: () => Promise<S>,
  body: (session: S) => Promise<T>,
): Promise<T> {
  try {
    const session = await open();
    try {
      return await body(session);
    } finally {
      await session.close();
    }
  } finally {
    await closeServer();
  }
}
