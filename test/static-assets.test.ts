import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import indexHtml from "../index.html?raw";
import { BUILT_FILE_PREFIXES, isBuiltFilePath, serveStaticAsset } from "../src/worker/assets";
import worker from "../src/worker/index";
import wranglerConfig from "../wrangler.jsonc?raw";

const ORIGIN = "https://real-fabric.test";
const PAGE = "<!doctype html><html><body><div id='root'></div></body></html>";

/** Static Assets as configured: any path it does not hold is answered with the page. */
function assetsAnswering(response: () => Response) {
  return { fetch: vi.fn(async (_request: Request) => response()) };
}

function page(): Response {
  return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
}

/**
 * Reads a page with the runtime's own HTML parser, not a pattern: a tag in
 * capitals, or one with an attribute a pattern did not expect, is still a tag.
 */
async function readPage(html: string) {
  const scriptSources: (string | null)[] = [];
  let notices = 0;
  let noticeText = "";
  const collect = {
    text: (chunk: { text: string }) => {
      noticeText += chunk.text;
    },
  };
  await new HTMLRewriter()
    .on("script", {
      element: (element) => {
        scriptSources.push(element.getAttribute("src"));
      },
    })
    .on("#root > .boot-notice", {
      element: () => {
        notices += 1;
      },
    })
    .on("#root > .boot-notice p", collect)
    .on("#root > .boot-notice strong", collect)
    .transform(new Response(html))
    .arrayBuffer();
  return { scriptSources, notices, noticeText: noticeText.replace(/\s+/g, " ") };
}

describe("missing built files", () => {
  it("treats only the built-file directories as built files", () => {
    expect(isBuiltFilePath("/assets/index-B1x2y3.js")).toBe(true);
    expect(isBuiltFilePath("/assets/index-B1x2y3.css")).toBe(true);
    expect(isBuiltFilePath("/audio/mixer-worklet.js")).toBe(true);
    for (const path of ["/", "/preflight", "/room/ABCD2345", "/assetsfoo.js", "/api/health"]) {
      expect(isBuiltFilePath(path), path).toBe(false);
    }
  });

  it("serves a built file that exists untouched", async () => {
    const script = new Response("export {};", {
      headers: { "content-type": "text/javascript; charset=utf-8" },
    });
    const onMissing = vi.fn();
    const assets = assetsAnswering(() => script);
    const request = new Request(`${ORIGIN}/assets/index-B1x2y3.js`);

    const response = await serveStaticAsset(request, assets, onMissing);

    expect(response).toBe(script);
    expect(assets.fetch).toHaveBeenCalledWith(request);
    expect(onMissing).not.toHaveBeenCalled();
  });

  it("keeps answering application routes with the page", async () => {
    const onMissing = vi.fn();
    for (const path of ["/", "/preflight", "/room/ABCD2345"]) {
      const response = await serveStaticAsset(
        new Request(`${ORIGIN}${path}`),
        assetsAnswering(page),
        onMissing,
      );
      expect(response.status, path).toBe(200);
      expect(await response.text(), path).toBe(PAGE);
    }
    expect(onMissing).not.toHaveBeenCalled();
  });

  it("answers a missing script or worklet with 404, never the page", async () => {
    for (const method of ["GET", "HEAD"]) {
      for (const path of ["/assets/index-GONE.js", "/audio/mixer-worklet.js"]) {
        const onMissing = vi.fn();
        const response = await serveStaticAsset(
          new Request(`${ORIGIN}${path}?v=1`, { method }),
          assetsAnswering(page),
          onMissing,
        );
        expect(response.status, `${method} ${path}`).toBe(404);
        expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        // A stale answer must not be kept: the file exists a moment later.
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.text()).not.toContain("<html");
        expect(onMissing).toHaveBeenCalledExactlyOnceWith(path);
      }
    }
  });

  it("recognises the page whatever the case of its content type", async () => {
    const onMissing = vi.fn();
    const response = await serveStaticAsset(
      new Request(`${ORIGIN}/assets/index-GONE.js`),
      assetsAnswering(() => new Response(PAGE, { headers: { "content-type": "Text/HTML" } })),
      onMissing,
    );
    expect(response.status).toBe(404);
    expect(onMissing).toHaveBeenCalledOnce();
  });

  it("passes on a revalidation answer that carries no body", async () => {
    const onMissing = vi.fn();
    const response = await serveStaticAsset(
      new Request(`${ORIGIN}/assets/index-B1x2y3.js`, { headers: { "if-none-match": '"abc"' } }),
      assetsAnswering(() => new Response(null, { status: 304 })),
      onMissing,
    );
    expect(response.status).toBe(304);
    expect(onMissing).not.toHaveBeenCalled();
  });

  it("is wired into the Worker, which logs the miss without the query string", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await worker.fetch(
        new Request(`${ORIGIN}/assets/index-GONE.js?token=not-logged`, {
          headers: { "x-correlation-id": "missing-asset-test" },
        }),
        { ...env, ASSETS: assetsAnswering(page) } as unknown as Env,
        { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
      );

      expect(response.status).toBe(404);
      expect(response.headers.get("x-correlation-id")).toBe("missing-asset-test");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      const logged = warn.mock.calls.map((call) => String(call[0]));
      const entry = logged.find((line) => line.includes("static_asset_missing"));
      expect(entry).toBeDefined();
      expect(JSON.parse(entry as string)).toEqual({
        event: "static_asset_missing",
        correlationId: "missing-asset-test",
        route: "/assets/index-GONE.js",
      });
    } finally {
      warn.mockRestore();
    }
  });
});

describe("static asset configuration", () => {
  it("routes every built-file directory through the Worker", () => {
    const routed = wranglerConfig.match(/"run_worker_first":\s*\[([^\]]*)\]/)?.[1] ?? "";
    for (const prefix of BUILT_FILE_PREFIXES) {
      expect(routed, prefix).toContain(`"${prefix}*"`);
    }
    expect(routed).toContain('"/api/*"');
    // The fallback this guard exists for is still what serves room links.
    expect(wranglerConfig).toMatch(/"not_found_handling":\s*"single-page-application"/);
  });

  it("states that the application has not started instead of leaving a blank page", async () => {
    const shell = await readPage(indexHtml);
    // Inside #root, so mounting the application replaces it.
    expect(shell.notices).toBe(1);
    expect(shell.noticeText).toContain("Real Fabric has not started.");
    expect(shell.noticeText).toContain("Reload the page");
    // Hidden until the application has had six seconds to replace it.
    expect(indexHtml).toMatch(/\.boot-notice\s*\{[^}]*visibility:\s*hidden/);
    expect(indexHtml).toMatch(/animation:\s*boot-notice-reveal 0s linear 6s forwards/);
    // The page's CSP allows no inline script, so the notice cannot depend on one.
    expect(shell.scriptSources.length).toBeGreaterThan(0);
    for (const source of shell.scriptSources) expect(source).toBeTruthy();
  });

  it("reads script tags however they are written", async () => {
    const shell = await readPage(
      '<div id="root"></div><SCRIPT>inline()</SCRIPT><script\n data-x=">" src="/a.js"></script >',
    );
    expect(shell.scriptSources).toEqual([null, "/a.js"]);
    expect(shell.notices).toBe(0);
  });
});
