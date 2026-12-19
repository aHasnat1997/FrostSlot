/**
 * Application shell providing React Query, Light/Dark theme context,
 * persistent Stitch header, routed workspace outlet, and toast notifications.
 */

import { QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import { Outlet } from "react-router";

import Header from "@/components/header";
import { ThemeProvider } from "@/components/theme-provider";
import { Toaster } from "@/components/ui/sonner";
import { queryClient } from "@/utils/trpc";

function RoutedLayout() {
  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="light"
      disableTransitionOnChange
      storageKey="frostslot-theme"
    >
      <div className="flex min-h-screen flex-col bg-background text-ink">
        <Header />
        <Outlet />
      </div>
      <Toaster richColors />
    </ThemeProvider>
  );
}

/**
 * Root shell component wrapping all FrostSlot routes.
 */
export default function AppShell() {
  return (
    <QueryClientProvider client={queryClient}>
      <RoutedLayout />
      <ReactQueryDevtools position="bottom" buttonPosition="bottom-right" />
    </QueryClientProvider>
  );
}
