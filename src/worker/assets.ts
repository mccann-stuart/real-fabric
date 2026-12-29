/**
 * Paths that hold built files: the hashed application bundle and the audio
 * worklets. No application route lives under them. Each must also be listed in
 * `assets.run_worker_first` in wrangler.jsonc, or requests for it never reach
 * this Worker.
 */
export const BUILT_FILE_PREFIXES = ["/assets/", "/audio/"] as const;

export function isBuiltFilePath(pathname: string): boolean {
  return BUILT_FILE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/**
 * Serves a static asset through the assets binding.
 *
 * The binding answers an unknown path with the page itself, status 200. That
 * is right for an application route and wrong for a built file: a script that
 * is missing from the version handling the request would arrive as HTML, the
 * page would stay blank, and no status code would record it. Cloudflare
 * documents this happening for a few seconds while a deployment spreads, when
 * the new page asks a location still on the old version for the new bundle.
 *
 * A built-file path answered with HTML is therefore a 404 that nothing may
 * cache, and `onMissing` reports it.
 */
export async function serveStaticAsset(
  request: Request,
  assets: { fetch(request: Request): Promise<Response> },
  onMissing: (pathname: string) => void,
): Promise<Response> {
  const response = await assets.fetch(request);
  const { pathname } = new URL(request.url);
  if (!isBuiltFilePath(pathname)) return response;

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("text/html")) return response;

  await response.body?.cancel();
  onMissing(pathname);
  return new Response("Not found: this file is not part of the version that answered.\n", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
