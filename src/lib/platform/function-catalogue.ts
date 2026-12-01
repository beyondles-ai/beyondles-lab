import { startFunctionCataloguePublisher } from "@/lib/doors/catalogue";
import { LAB_KEY } from "@/lib/lab";
import { readDoorConfig } from "@/lib/platform/door";
import { functionCatalogue } from "@/server/function-catalogue";

/**
 * Publishes this Lab's function catalogue (card #495) to the platform:
 * `PUT <PLATFORM_API_URL>/api/registry/self/functions` with the Lab's own
 * service key (`PLATFORM_API_KEY`, the same key as `/api/registry/self` and
 * `/api/keys/exchange`) as `X-API-Key`. Once at start, then every 6 hours;
 * a failure is logged in one line without the key and retried after 1, 5
 * and 30 minutes. The platform files it, and the Suite's key screen shows
 * the Lab's areas and functions from there.
 *
 * Started by `src/instrumentation.ts`. NEVER THROWS AND NEVER BLOCKS THE
 * START. Without a platform door (local development, CI, a placeholder
 * value) and during `next build` it does nothing. Returns `stop`.
 */

type Env = Record<string, string | undefined>;

export function startCataloguePublisher(
  options: {
    env?: Env;
    fetchImpl?: typeof fetch;
    log?: (line: string) => void;
  } = {},
): () => void {
  try {
    const config = readDoorConfig(options.env ?? process.env);
    if (!config) return () => {};
    const log = options.log ?? ((line: string) => console.warn(line));
    return startFunctionCataloguePublisher({
      platformUrl: config.baseUrl,
      serviceKey: config.apiKey,
      build: functionCatalogue,
      fetchImpl: options.fetchImpl,
      log: (line) => log(`[${LAB_KEY}] ${line}`),
    });
  } catch {
    // Last line of defence: nothing here may stop the start.
    return () => {};
  }
}
