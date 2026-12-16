// The Vite component fixtures have no Next app router. Keep real URL changes,
// including history replacement, but navigate to another fixture document.
export function usePathname() { return window.location.pathname; }
export function useSearchParams() { return new URLSearchParams(window.location.search); }

export async function navigateClientSide(url, mode) {
  if (mode === "replace") window.location.replace(url);
  else window.location.assign(url);
}

const router = {
  push: url => navigateClientSide(url, "push"),
  replace: url => navigateClientSide(url, "replace"),
  refresh: () => window.location.reload(),
  prefetch: () => undefined,
};
export function useRouter() { return router; }
