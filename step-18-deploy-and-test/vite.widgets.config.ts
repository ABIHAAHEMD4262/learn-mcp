import path from "node:path";
import react from "@vitejs/plugin-react";
import type { InlineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// The build for the MCP Apps widgets (step 09). It is separate from vite.config.ts, which builds
// the Worker: a widget runs in the browser, inside the chat's sandboxed iframe, not on Cloudflare.
//
// Each widget is a small React app in widgets/<name>/ (an index.html and a main.tsx). This config
// turns one of them into ONE self-contained HTML file, widgets/dist/<name>/index.html, with React,
// the ext-apps code and the CSS inlined. It must be one file: the host's iframe blocks scripts from
// other origins (a CDN), so anything the widget needs has to travel inside the HTML. The Worker then
// imports that file as text and serves it as a ui:// resource (src/widgets/).
//
// scripts/build-widgets.ts calls this once per widget folder (npm run build:widgets).

export const WIDGETS_DIR = path.join(import.meta.dirname, "widgets");
export const WIDGETS_OUT_DIR = path.join(WIDGETS_DIR, "dist");

export function widgetConfig(name: string): InlineConfig {
	return {
		// Ignore vite.config.ts: that one builds the Worker.
		configFile: false,
		root: path.join(WIDGETS_DIR, name),
		// Widgets import shared code from widgets/shared/, outside their own folder.
		server: { fs: { allow: [WIDGETS_DIR] } },
		plugins: [react(), viteSingleFile()],
		logLevel: "warn",
		build: {
			outDir: path.join(WIDGETS_OUT_DIR, name),
			emptyOutDir: true,
			// No source maps: they would be inlined too and make the HTML much bigger.
			sourcemap: false,
		},
	};
}
