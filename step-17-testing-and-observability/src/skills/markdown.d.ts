// Vite's "?raw" import: the file's contents as a string. A Worker has no file system to read
// skills/<name>/SKILL.md from at run time, so the text is bundled into it at build time.
declare module "*.md?raw" {
  const markdown: string;
  export default markdown;
}
