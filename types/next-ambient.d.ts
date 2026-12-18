// next-env.d.ts is gitignored and only exists after `next dev` or `next build`,
// so a bare `tsc` (CI typecheck) needs Next's ambient types (CSS modules, images) from here.
/// <reference types="next" />
/// <reference types="next/image-types/global" />
