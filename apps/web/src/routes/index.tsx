/**
 * Central React Router route definitions for the FrostSlot Operations Console.
 * Maps top-level paths to page components under `src/pages/`.
 */

import type { RouteObject } from "react-router";

import { createBrowserRouter } from "react-router";

import AppShell from "@/app-shell";
import { ConsolePage } from "@/pages/ConsolePage";
import { NotFoundPage } from "@/pages/NotFoundPage";
import { ShipmentsPage } from "@/pages/ShipmentsPage";
import { SystemHealthPage } from "@/pages/SystemHealthPage";

/** Declarative route tree shared by browser and memory test routers. */
export const appRoutes: RouteObject[] = [
  {
    path: "/",
    element: <AppShell />,
    children: [
      { index: true, element: <ConsolePage /> },
      { path: "shipments", element: <ShipmentsPage /> },
      { path: "system", element: <SystemHealthPage /> },
      { path: "*", element: <NotFoundPage /> },
    ],
  },
];

/** Browser router instance used by `src/main.tsx`. */
export const router = createBrowserRouter(appRoutes);
