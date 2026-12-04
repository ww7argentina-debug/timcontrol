import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve('dist-electron');
for (const file of ['main.js', 'preload.js']) {
  const src = path.join(dir, file);
  const dst = path.join(dir, file.replace(/\.js$/, '.cjs'));
  if (fs.existsSync(src)) {
    fs.renameSync(src, dst);
  }
}
