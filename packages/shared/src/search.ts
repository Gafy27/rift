/** A directory prefix for listings. Empty means the root; anything else ends with "/". */
export const dirPrefix = (path: string): string => (path === '' || path.endsWith('/') ? path : `${path}/`);
