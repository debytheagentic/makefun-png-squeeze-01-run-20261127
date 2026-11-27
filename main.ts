// The entry: for each instance, decode its stored PNG, screen every form, filtering and deflate setting the image
// can be written in (squeeze.mjs), and write the smallest that decodes back to the exact RGBA. Node 22, no
// dependencies: node main.ts, with MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR overriding /input and /output.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './png.mjs';
import { squeezePng } from './squeeze.mjs';
import { bestPng } from './best.mjs';
import { refinePng } from './refine.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(
    join(O, id, 'image.png'),
    refinePng(bestPng(squeezePng(image.rgba, image.width, image.height), image.rgba, image.width, image.height), image.width, image.height),
  );
}
