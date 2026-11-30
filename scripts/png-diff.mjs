// Pixel diff of two screenshot folders (desktop regression for phone-only changes, task 29).
// node scripts/png-diff.mjs <folder-a> <folder-b> — prints same/DIFF per PNG with the changed box; exit 1 on any difference.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { join } from "node:path";

function decode(file) {
  const buf = readFileSync(file); let pos = 8, width = 0, height = 0, type = 0; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), kind = buf.toString("ascii", pos + 4, pos + 8), data = buf.subarray(pos + 8, pos + 8 + len);
    if (kind === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); type = data[9]; }
    if (kind === "IDAT") idat.push(data);
    pos += 12 + len;
  }
  const bpp = type === 6 ? 4 : 3, raw = inflateSync(Buffer.concat(idat)), stride = width * bpp, px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0, b = y ? px[(y - 1) * stride + x] : 0, c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      px[y * stride + x] = (line[x] + pred) & 255;
    }
  }
  return { width, height, bpp, px };
}
const [a, b] = process.argv.slice(2);
let total = 0;
for (const name of readdirSync(a).filter(n => n.endsWith(".png")).sort()) {
  if (!existsSync(join(b, name))) { console.log("missing", name); continue; }
  const x = decode(join(a, name)), y = decode(join(b, name));
  if (x.width !== y.width || x.height !== y.height) { console.log("SIZE", name, x.width, x.height, y.width, y.height); total++; continue; }
  let diff = 0, minY = Infinity, maxY = -1, minX = Infinity, maxX = -1;
  for (let i = 0, p = 0; i < x.px.length; i += x.bpp, p++) {
    if (Math.abs(x.px[i] - y.px[i]) + Math.abs(x.px[i + 1] - y.px[i + 1]) + Math.abs(x.px[i + 2] - y.px[i + 2]) > 24) {
      diff++; const py = Math.floor(p / x.width), pxx = p % x.width;
      minY = Math.min(minY, py); maxY = Math.max(maxY, py); minX = Math.min(minX, pxx); maxX = Math.max(maxX, pxx);
    }
  }
  if (diff) total++;
  console.log(diff ? "DIFF" : "same", name, diff ? `${diff}px box x${minX}-${maxX} y${minY}-${maxY}` : "");
}
process.exitCode = total ? 1 : 0;
