/**
 * Generates and persists a per-browser client identity (`X-Client-Id`) used
 * for the Token Bucket rate limiter (`max=10`, `+1 / 10s`) and targeted
 * Socket.IO rooms (`client:{clientId}`). Falls back to memory in headless tests.
 */

const STORAGE_KEY = "frostslot-client-id";
let memoryFallbackId: string | null = null;

function generateId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `client-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Returns the stable client identifier for this browser session. */
export function getBrowserClientId(): string {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const existing = window.localStorage.getItem(STORAGE_KEY);
      if (existing && existing.trim().length > 0) {
        return existing;
      }
      const created = generateId();
      window.localStorage.setItem(STORAGE_KEY, created);
      return created;
    }
  } catch {
    // Ignore storage access errors (private browsing, sandboxed iframe, etc.).
  }
  if (!memoryFallbackId) {
    memoryFallbackId = generateId();
  }
  return memoryFallbackId;
}
