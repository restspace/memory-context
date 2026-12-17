// Usage: node build-pdf.mjs <paper dir> <out html>
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [paperDir, outHtml] = process.argv.slice(2);
const require = createRequire(path.join(paperDir, "..", "package.json"));
const { marked } = require("marked");

let md = fs.readFileSync(path.join(paperDir, "paper.md"), "utf8");
// Inline the SVG figure so the HTML is self-contained.
md = md.replace(/!\[([^\]]*)\]\((figures\/[^)]+\.svg)\)/g, (_, alt, p) => {
  const b64 = fs.readFileSync(path.join(paperDir, p)).toString("base64");
  return `<figure class="fig"><img style="width:100%" alt="${alt.replace(/"/g, "&quot;")}" src="data:image/svg+xml;base64,${b64}"></figure>`;
});

const body = marked.parse(md, { gfm: true });

const css = `
@page { size: A4; margin: 20mm 18mm 20mm 18mm; }
html { font-family: "Charter", "Georgia", "Times New Roman", serif; font-size: 10.5pt; line-height: 1.42; color: #111; }
body { margin: 0; }
h1 { font-size: 17pt; line-height: 1.25; text-align: center; margin: 0 0 10pt; }
h1 + p, h1 + p + p { text-align: center; margin: 2pt 0; }
h1 + p + p { margin-bottom: 16pt; }
h2 { font-size: 13pt; margin: 18pt 0 6pt; break-after: avoid; }
h3 { font-size: 11pt; margin: 12pt 0 4pt; break-after: avoid; }
h4 { font-size: 10.5pt; margin: 10pt 0 4pt; break-after: avoid; }
p { margin: 0 0 7pt; text-align: justify; hyphens: auto; }
a { color: #1d4ed8; text-decoration: none; }
ul, ol { margin: 0 0 7pt; padding-left: 18pt; }
li { margin-bottom: 2pt; }
table { border-collapse: collapse; margin: 6pt 0 10pt; font-size: 8.8pt; line-height: 1.3; width: auto; max-width: 100%; }
thead { display: table-header-group; }
tr { break-inside: avoid; }
th, td { border-top: 0.5pt solid #bbb; border-bottom: 0.5pt solid #bbb; padding: 2.5pt 6pt; text-align: left; vertical-align: top; }
table:has(th:nth-child(8)) { font-size: 7.8pt; }
table:has(th:nth-child(8)) th, table:has(th:nth-child(8)) td { padding: 2pt 4pt; }
table:has(th:nth-child(11)) { font-size: 7.2pt; }
table:has(th:nth-child(11)) th, table:has(th:nth-child(11)) td { padding: 2pt 3pt; }
th { border-top: 1pt solid #333; border-bottom: 1pt solid #333; }
code { font-family: "Consolas", "Menlo", monospace; font-size: 8.8pt; }
pre { background: #f6f7f9; border: 0.5pt solid #ddd; padding: 6pt 8pt; white-space: pre-wrap; word-break: break-word; font-size: 8.2pt; line-height: 1.35; margin: 4pt 0 9pt; }
pre code { font-size: inherit; }
blockquote { margin: 6pt 0 8pt 12pt; padding-left: 8pt; border-left: 2pt solid #ccc; color: #333; }
figure.fig { margin: 10pt 0 4pt; break-inside: avoid; }
figure.fig + p { font-size: 9.5pt; margin-bottom: 14pt; }
hr { border: 0; border-top: 0.5pt solid #ccc; margin: 12pt 0; }
`;

const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>A searchable event log enables a small, capped context</title><style>${css}</style></head>
<body>${body}</body></html>`;
fs.writeFileSync(outHtml, html);
console.log("wrote", outHtml, pathToFileURL(outHtml).href);
