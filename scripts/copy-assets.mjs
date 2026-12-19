// Copy static studio assets into dist/ after the TypeScript build.
import { cpSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const from = path.join(root, 'src', 'studio');
const to = path.join(root, 'dist', 'studio');
mkdirSync(to, { recursive: true });
for (const file of ['index.html', 'app.js', 'styles.css']) {
  cpSync(path.join(from, file), path.join(to, file));
}
console.log(`Copied studio assets to ${path.relative(root, to)}`);
