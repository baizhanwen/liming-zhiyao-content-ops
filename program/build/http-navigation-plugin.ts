import type { Plugin } from "vite";

// Vinext 1.0.0-beta.2 accepts both URL discriminators on the server. Only
// switch the browser's RSC cache key on HTTP, where SubtleCrypto is absent.
// Keep authentication, Web Crypto and the server's validation untouched.
export function httpNavigation(): Plugin {
  return {
    name: "workbench-http-navigation",
    enforce: "pre",
    applyToEnvironment: (environment) => environment.name === "client",
    transform(code, id) {
      if (!id.split("?")[0].endsWith("/vinext/dist/server/app-rsc-cache-busting.js")) return;
      const signature = "async function computeRscCacheBustingSearchParam(headers) {";
      if (!code.includes(signature) || !code.includes("acceptedHashes.add(computeLegacyRscCacheBustingSearchParam(")) {
        this.error("Review HTTP navigation compatibility with the installed Vinext version.");
      }
      return {
        code: code.replace(signature, signature + "\n\tif (!globalThis.crypto?.subtle) return computeLegacyRscCacheBustingSearchParam(headers);"),
        map: null,
      };
    },
  };
}
