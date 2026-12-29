// Small helpers for the page and its texts.

export const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
export const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
// localStorage can refuse a value, for example when it is full or turned off. The setting then holds only for this visit.
export function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch (err) {
    console.warn(`cannot keep ${key}: ${message(err)}`);
  }
}
export const still = matchMedia("(prefers-reduced-motion: reduce)");
export const typing = (e: Event) => e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;

// Fills el with texts that wrap only between them, not inside.
export function setParts(el: HTMLElement, texts: string[]) {
  el.replaceChildren(...texts.filter(Boolean).map((t) => {
    const span = document.createElement("span");
    span.textContent = t;
    return span;
  }));
}

export const duration = (s: number) => (s < 55 ? `${Math.max(5, Math.ceil(s / 5) * 5)} s` : `${Math.round(s / 60)} min`);

export const pct = (s: number) => `${Math.round(s * 100)}%`;
export const secs = (s: number) => `${s.toFixed(1)} s`;

export function esc(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}
