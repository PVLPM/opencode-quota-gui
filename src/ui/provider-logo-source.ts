/**
 * Where one provider mark is drawn from.
 *
 * The browser dashboard serves its marks from its own origin, under
 * `/assets/providers/` (`./provider-catalog.ts`). The embedded page has no
 * origin and no server, so its build replaces this module with the same lookup
 * answered from data URIs the bundle carries (`vite.ui.embed.config.mjs`),
 * without changing the catalog or the component that draws the mark.
 */
export function providerLogoUrl(servedPath: string): string {
  return servedPath;
}
