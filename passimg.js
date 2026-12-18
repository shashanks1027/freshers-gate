// Draws a participant's full Fresher's Day pass (the "Books down, party up" design) as a PNG.
// The layout numbers below were measured from the approved design, so server-made passes match
// the ones that were printed/sent earlier.
const fs = require("fs");
const path = require("path");
const QRCode = require("qrcode");
const opentype = require("opentype.js");
const { Resvg } = require("@resvg/resvg-js");

const DIR = path.join(__dirname, "passart");
const FONT_DIR = path.join(DIR, "fonts");
const FONT_FILES = fs.readdirSync(FONT_DIR).filter(f => f.endsWith(".ttf")).map(f => path.join(FONT_DIR, f));
const NAME_FONT = opentype.loadSync(path.join(FONT_DIR, "PlusJakartaSans-800-latin.ttf"));
const SCENE = fs.readFileSync(path.join(DIR, "scene.svgfrag"), "utf8");
const BODY = fs.readFileSync(path.join(DIR, "body.svgfrag"), "utf8");
const LOGO = "data:image/png;base64," + fs.readFileSync(path.join(DIR, "logo.png")).toString("base64");

const MAROON = "#991b1b";
const JAKARTA = "Plus Jakarta Sans";

const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Same rule as the browser render: start at 60px and step down by 2 until the name fits 920px (min 34).
function nameSize(name) {
  let s = 60;
  while (s > 34 && NAME_FONT.getAdvanceWidth(name, s, { kerning: true }) > 920) s -= 2;
  return s;
}

function qrPath(code, x, y, size) {
  const q = QRCode.create(code, { errorCorrectionLevel: "M" });
  const n = q.modules.size, data = q.modules.data, margin = 2, cell = size / (n + margin * 2);
  let d = "";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!data[r * n + c]) continue;
      let run = 1;
      while (c + run < n && data[r * n + c + run]) run++;
      const px = x + (c + margin) * cell, py = y + (r + margin) * cell;
      d += `M${px.toFixed(3)} ${py.toFixed(3)}h${(run * cell).toFixed(3)}v${cell.toFixed(3)}h${(-run * cell).toFixed(3)}z`;
      c += run - 1;
    }
  }
  return `<rect x="${x}" y="${y}" width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000" shape-rendering="crispEdges"/>`;
}

function passSvg({ name, usn, code, date }) {
  const s = nameSize(name);
  const shift = 66 - Math.round(1.1 * s); // a smaller name line pulls the rest of the body up, as in the design
  const label = (t, x, y) => `<text x="${x}" y="${y}" font-family="Inter" font-size="22" font-weight="600" letter-spacing="1.32" fill="#796b73">${t}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1080" height="1620" viewBox="0 0 1080 1620">
<defs><clipPath id="hd"><rect width="1080" height="740"/></clipPath><clipPath id="bd"><rect width="1080" height="880"/></clipPath></defs>
<rect width="1080" height="1620" fill="#fff5e4"/>
<g clip-path="url(#hd)"><rect width="1080" height="740" fill="${MAROON}"/>${SCENE}</g>
<g transform="translate(0 740)"><g clip-path="url(#bd)">${BODY}</g></g>
<image x="80" y="52" width="70.75" height="88" xlink:href="${LOGO}" href="${LOGO}" preserveAspectRatio="xMidYMid meet"/>
<text x="846.03" y="104" font-family="Inter" font-size="22" font-weight="600" letter-spacing="1.76" fill="#fcd34d">ENTRY PASS</text>
<text x="80" y="189" font-family="Inter" font-size="26" font-weight="500" fill="#ffe9e4">NIAT Bengaluru presents</text>
<text font-family="${JAKARTA}" font-size="96" font-weight="800" fill="#ffffff"><tspan x="80" y="291">Fresher's Day</tspan><tspan x="80" y="388.9">2026</tspan></text>
<rect x="80" y="422.81" width="365.64" height="55" rx="27.5" fill="#fcd34d"/>
<text x="106" y="461.81" font-family="${JAKARTA}" font-size="28" font-weight="800" fill="#450a0a">Books down, party up!</text>
${label("NAME", 80, 813)}
<text x="80" y="${(824 + 0.95 * s).toFixed(2)}" font-family="${JAKARTA}" font-size="${s}" font-weight="800" fill="#2f2028">${esc(name)}</text>
<g transform="translate(0 ${-shift})">
${label("USN", 80, 943)}${label("DATE", 556, 943)}
<text x="80" y="993" font-family="Inter" font-size="40" font-weight="600" fill="#2f2028">${esc(usn)}</text>
<text x="556" y="993" font-family="Inter" font-size="40" font-weight="600" fill="#2f2028">${esc(date)}</text>
<rect x="314.5" y="1036.5" width="451" height="451" rx="26.5" fill="#fff" stroke="${MAROON}" stroke-width="3"/>
${qrPath(code, 340, 1062, 400)}
</g>
<rect x="262.11" y="1534" width="555.77" height="42" rx="21" fill="#fff5e4"/>
<text x="540" y="1563" text-anchor="middle" font-family="Inter" font-size="22" font-weight="400" fill="#6b5b63">Single entry · Show this pass with your college ID</text>
</svg>`;
}

// width: 1080 for the full pass, smaller for link previews.
function renderPass(pass, width = 1080) {
  const svg = passSvg(pass);
  const r = new Resvg(svg, {
    fitTo: { mode: "width", value: width },
    font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: "Inter" },
    shapeRendering: 2, textRendering: 1, imageRendering: 0,
  });
  return r.render().asPng();
}

module.exports = { renderPass, passSvg, nameSize };
