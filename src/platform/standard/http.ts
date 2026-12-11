import { removeEncodedBodyHeaders } from "../../gateway/transport/compression.ts";
import { withoutHopHeaders } from "../../gateway/transport/http.ts";

const DECODED_ENCODINGS = new Set(["gzip", "x-gzip", "deflate", "br", "zstd"]);

/** Native fetch decodes the body but retains headers describing the wire bytes. */
export async function fetchUpstream(request: Request): Promise<Response> {
  const response = await fetch(request);
  const headers = withoutHopHeaders(response.headers);
  const encodings = (response.headers.get("content-encoding") ?? "")
    .toLowerCase()
    .split(",")
    .map((encoding) => encoding.trim());
  // Unknown encodings (including mixed chains) are passed through by fetch.
  // HEAD and bodyless statuses still describe the original representation.
  if (
    response.body &&
    encodings.every((encoding) => DECODED_ENCODINGS.has(encoding))
  )
    removeEncodedBodyHeaders(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
