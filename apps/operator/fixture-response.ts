// Playwright routes only the first request in a redirect chain. Keep a
// successful form POST inside the test and check its destination locally.
export async function fixtureResponse(response: Response, origin: string) {
  const headers = Object.fromEntries(response.headers);
  if (response.status === 303) {
    if (!headers.location || new URL(headers.location, origin).origin !== origin) {
      throw new Error("Missing or external fixture redirect");
    }
    delete headers.location;
  }
  return { status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) };
}
