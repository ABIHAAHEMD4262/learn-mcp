import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { build } from "vite";
import { WIDGETS_DIR, WIDGETS_OUT_DIR, widgetConfig } from "../vite.widgets.config.ts";

// Builds every widget in widgets/ into one self-contained HTML file (npm run build:widgets).
// dev, build, test and deploy run it first, so the Worker always serves the widgets' latest code.
//
// A widget is any folder in widgets/ with an index.html. shared/ (code the widgets share) and
// dist/ (the output, git-ignored) are not widgets.

const widgets = readdirSync(WIDGETS_DIR).filter(
  (name) => name !== "shared" && name !== "dist" && existsSync(path.join(WIDGETS_DIR, name, "index.html")),
);

if (widgets.length === 0) {
  console.log("No widgets to build yet (no widgets/<name>/index.html).");
}

for (const name of widgets) {
  await build(widgetConfig(name));
  const file = path.join(WIDGETS_OUT_DIR, name, "index.html");
  // The size matters: the host downloads the whole file every time it shows the widget.
  const kb = (statSync(file).size / 1024).toFixed(0);
  console.log(`Built widget ${name}: widgets/dist/${name}/index.html (${kb} KB)`);
}
