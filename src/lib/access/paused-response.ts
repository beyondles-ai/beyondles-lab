import "server-only";

import { getLocale, getTranslations } from "next-intl/server";

/** Seconds after which a program may ask again. A pause lasts minutes. */
const RETRY_AFTER = "120";

const inHtml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A browser that opens an address or sends a form names HTML first; `fetch` and programs do not. */
function wantsPage(request: Request): boolean {
  const accept = (request.headers.get("accept") ?? "").toLowerCase();
  const page = accept.indexOf("text/html");
  const json = accept.indexOf("application/json");
  return page !== -1 && (json === -1 || page < json);
}

/**
 * What a door for people without a sign-in answers while the writes are closed
 * (Dev #453, contract 24x.4): 503 and "back in a few minutes", as JSON or as a
 * small page. A page of the Lab shows `PausedPage`
 * (src/components/access/paused-page.tsx) with the same words.
 *
 * It takes the request and nothing else, so it cannot name a thing, a person or
 * an organisation. Nothing of the request comes back in it either.
 */
export async function pausedResponse(request: Request): Promise<Response> {
  const t = await getTranslations("paused");
  const [title, body] = [t("title"), t("body")];
  const headers = { "Cache-Control": "no-store", "Retry-After": RETRY_AFTER };
  if (!wantsPage(request)) {
    return Response.json(
      { success: false, error: { code: "MAINTENANCE", message: body } },
      { status: 503, headers },
    );
  }
  const locale = (await getLocale()) === "de" ? "de" : "en";
  return new Response(
    `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${inHtml(title)}</title>
<style>body{margin:0;font-family:system-ui,sans-serif;line-height:1.5}main{max-width:40rem;margin:0 auto;padding:4rem 1.25rem}h1{font-size:1.75rem;line-height:1.2}</style>
</head>
<body><main><h1>${inHtml(title)}</h1><p>${inHtml(body)}</p></main></body>
</html>
`,
    {
      status: 503,
      headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
    },
  );
}
