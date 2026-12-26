// Vite's "?raw" import: the file's contents as a string. The Worker imports each built widget
// (widgets/dist/<name>/index.html) this way, so the HTML is bundled into the Worker at build time.
declare module "*.html?raw" {
  const html: string;
  export default html;
}
