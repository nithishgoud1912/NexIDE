const KEY = "nexide.localBridgeToken";

let fallbackToken: string | null = null;

/** Capture locally; fragments are never sent to the web server. */
export function getBrowserBridgeToken(): string | null {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const token = params.get("nexideBridge");
  if (token !== null) {
    params.delete("nexideBridge");
    const rest = params.toString();
    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname + window.location.search + (rest ? `#${rest}` : ""),
    );

    if (/^[a-f0-9]{64}$/.test(token)) {
      fallbackToken = token;
      try { window.sessionStorage.setItem(KEY, token); } catch {}
      return token;
    }
  }
  try { return window.sessionStorage.getItem(KEY) || fallbackToken; } catch { return fallbackToken; }
}
