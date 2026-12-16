// Copies the viewer's non-TypeScript files (HTML, CSS) into dist/ after tsc.
import {cp, readdir} from 'node:fs/promises';
import {extname, join} from 'node:path';

const src = 'src/web', out = 'dist/web';
for (const f of await readdir(src, {recursive: true})) {
  if (['.html', '.css', '.svg', '.png'].includes(extname(f))) await cp(join(src, f), join(out, f));
}
