/**
 * Fallback 404 page for unmatched routes in the FrostSlot Operations Console.
 */

import { Link } from "react-router";

import { Button } from "@/components/ui/button";

/**
 * Renders a concise 404 screen with a link back to the main console.
 */
export function NotFoundPage() {
  return (
    <main className="mx-auto flex max-w-xl flex-col items-start gap-3 px-4 py-12">
      <p className="font-mono text-xs text-muted-foreground">404 · NOT FOUND</p>
      <h1 className="text-xl font-semibold tracking-tight">Page not found</h1>
      <p className="text-xs text-muted-foreground">
        The requested operations route does not exist. Truck detail pages are out of scope for this
        console.
      </p>
      <Button variant="outline" size="sm">
        <Link to="/">Return to Console</Link>
      </Button>
    </main>
  );
}
