import "server-only";

export async function readMcpForm(request: Request, limit: number) {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") return;
  const reader = request.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return new URLSearchParams(text + decoder.decode());
    bytes += chunk.value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      return;
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
}
