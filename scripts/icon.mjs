// Pinned resvg renders the checked-in SVGs without browser or OS font dependencies.
import { Resvg } from "@resvg/resvg-js";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../packaging/", import.meta.url));
const render = (name, size) => new Resvg(readFileSync(`${dir}${name}.svg`), { fitTo: { mode: "width", value: size } }).render().asPng();
writeFileSync(`${dir}icon.png`, render("icon", 1024));
writeFileSync(`${dir}icon-mac.png`, render("icon-mac", 1024));
// ICNS PNG representations, including Retina sizes; overrides electron-builder's PNG fallback on macOS.
const chunks = [["icp4", 16], ["icp5", 32], ["icp6", 64], ["ic07", 128], ["ic08", 256], ["ic09", 512], ["ic10", 1024]].map(([type, size]) => {
  const png = render("icon-mac", size);
  const head = Buffer.alloc(8);
  head.write(type); head.writeUInt32BE(png.length + 8, 4);
  return Buffer.concat([head, png]);
});
const header = Buffer.alloc(8);
header.write("icns"); header.writeUInt32BE(8 + chunks.reduce((n, b) => n + b.length, 0), 4);
writeFileSync(`${dir}icon.icns`, Buffer.concat([header, ...chunks]));
// PNG-backed ICO frames keep taskbar sizes sharp and preserve alpha.
const sizes = [16, 24, 32, 48, 64, 128, 256];
const images = sizes.map(size => render("icon", size));
const ico = Buffer.alloc(6 + 16 * sizes.length);
ico.writeUInt16LE(1, 2); ico.writeUInt16LE(sizes.length, 4);
let offset = ico.length;
sizes.forEach((size, i) => {
  const at = 6 + i * 16;
  ico[at] = ico[at + 1] = size === 256 ? 0 : size;
  ico.writeUInt16LE(1, at + 4); ico.writeUInt16LE(32, at + 6);
  ico.writeUInt32LE(images[i].length, at + 8); ico.writeUInt32LE(offset, at + 12);
  offset += images[i].length;
});
writeFileSync(`${dir}icon.ico`, Buffer.concat([ico, ...images]));
console.log("Rendered icon.png, icon-mac.png, icon.ico and icon.icns");
