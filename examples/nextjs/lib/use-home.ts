"use client";

import { useLive } from "kybersql/react";
import type { GET } from "@/app/api/home/route";

/** Everything around the board. Any component can call this: they all read one connection. */
export function useHome() {
  return useLive<typeof GET>("/api/home");
}
