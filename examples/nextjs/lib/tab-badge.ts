import { watch } from "kybersql/browser";
import type { GET } from "@/app/api/home/route";

/**
 * Keeps the browser tab's title and icon showing how many open jobs you own. Neither belongs to
 * React, so nothing renders when they change. Returns the function that stops it.
 */
export function startTabBadge() {
  const icon = document.querySelector<HTMLLinkElement>("link[rel~='icon']") ?? document.createElement("link");
  icon.rel = "icon";
  document.head.append(icon);

  return watch<typeof GET>("/api/home", ({ mine }) => {
    const { open, urgent } = mine[0] ?? { open: 0, urgent: 0 };
    document.title = open > 0 ? `(${open}) Callsheet` : "Callsheet";
    icon.href = drawIcon(open, urgent > 0);
  });
}

function drawIcon(open: number, urgent: boolean) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = urgent ? "#d9480f" : "#1c2226";
  ctx.beginPath();
  ctx.roundRect(0, 0, 64, 64, 14);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.font = "700 40px system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(open > 9 ? "9+" : String(open), 32, 35);
  return canvas.toDataURL();
}
