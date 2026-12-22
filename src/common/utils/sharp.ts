import * as sharpModule from 'sharp';
import type sharpFactory from 'sharp';

// sharp ships CommonJS (`module.exports = sharp`) while its typings describe
// an ESM default export. This project compiles with
// `allowSyntheticDefaultImports` but not `esModuleInterop`, so a plain
// `import sharp from 'sharp'` emits `sharp_1.default(buffer)` — and `.default`
// is undefined on the runtime function. Resolve the callable in both shapes.
const sharp: typeof sharpFactory =
  (sharpModule as unknown as { default?: typeof sharpFactory }).default ??
  (sharpModule as unknown as typeof sharpFactory);

export default sharp;
