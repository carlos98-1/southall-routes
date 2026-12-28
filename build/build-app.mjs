// Collects the website files into www/ for the phone app, with the map library and native bridge bundled in.
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const FILES = ['app.js', 'style.css', 'routes.json', 'icon.svg', 'icon-192.png'];

await rm('www', { recursive: true, force: true });
await mkdir('www');
await Promise.all([
  ...FILES.map((f) => cp(f, `www/${f}`)),
  ...['maplibre-gl.js', 'maplibre-gl.css'].map((f) => cp(`node_modules/maplibre-gl/dist/${f}`, `www/${f}`)),
  build({ entryPoints: ['native/native.js'], outfile: 'www/native.js', bundle: true, minify: true, format: 'iife', target: 'es2020' }),
]);

let html = await readFile('index.html', 'utf8');
const swap = (from, to) => {
  if (!html.match(from)) throw new Error(`index.html no longer contains ${from}`);
  html = html.replace(from, to);
};
swap(/https:\/\/unpkg\.com\/maplibre-gl@[\d.]+\/dist\/maplibre-gl\.css/, 'maplibre-gl.css');
swap(/https:\/\/unpkg\.com\/maplibre-gl@[\d.]+\/dist\/maplibre-gl\.js/, 'maplibre-gl.js');
swap(/ *<link rel="manifest"[^>]*>\n/, '');
swap('<script src="app.js">', '<script src="native.js"></script>\n  <script src="app.js">');
await writeFile('www/index.html', html);
console.log('Built www/');
