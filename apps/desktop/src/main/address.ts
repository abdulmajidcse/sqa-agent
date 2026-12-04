const search = (q: string) => `https://www.google.com/search?q=${encodeURIComponent(q)}`;

/**
 * Turns what the user typed in the address bar into a URL, like a browser's omnibox: an address gets a scheme when
 * it has none, and anything that isn't an address (words, spaces, other schemes) becomes a Google search.
 */
export function addressToUrl(input: string): string {
  const t = input.trim();
  if (!t) throw new Error("enter an address or search");
  if (/\s/.test(t)) return search(t);
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(t);
  const local = /^(localhost|127\.|\[::1\]|10\.|192\.168\.)/i.test(t);
  let u: URL;
  try {
    u = new URL(hasScheme ? t : `${local ? "http" : "https"}://${t}`);
  } catch {
    return search(t);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return search(t);
  // A bare word ("checkout") is a search, not a host; dotted names, localhost and IP literals are addresses.
  if (!hasScheme && !u.hostname.includes(".") && u.hostname !== "localhost" && !u.hostname.startsWith("["))
    return search(t);
  return u.toString();
}
