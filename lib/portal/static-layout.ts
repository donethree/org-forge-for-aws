export const portalStaticJs = /^assets\/index-[A-Za-z0-9_-]+\.js$/;
export const portalStaticCss = /^assets\/index-[A-Za-z0-9_-]+\.css$/;

// Nx/Vite emits this fixed shell. Matching the whole document excludes extra
// resource tags, attributes and base URLs; this is not a JS or CSP audit.
const staticIndexShape = new RegExp(
  [
    /^<!DOCTYPE html>/,
    /<html lang="[a-zA-Z0-9-]+">/,
    /<head>/,
    /<meta charset="utf-8"\s*\/?>/,
    /<title>[^<>]*<\/title>/,
    /<base href="\/"\s*\/?>/,
    /<meta name="viewport" content="[^"<>]*"\s*\/?>/,
    /<link rel="icon" type="image\/x-icon" href="\/favicon\.ico"\s*\/?>/,
    /<script type="module"(?:\s+crossorigin)? src="\/([^"<>]+)"><\/script>/,
    /<link rel="stylesheet"(?:\s+crossorigin)? href="\/([^"<>]+)"\s*\/?>/,
    /<\/head>/,
    /<body>/,
    /<div id="root"><\/div>/,
    /<\/body>/,
    /<\/html>$/,
  ]
    .map((part) => part.source)
    .join('\\s*'),
);

export function verifyPortalStaticIndex(files: readonly { name: string; bytes: Uint8Array }[]): readonly [string, string] {
  const index = files.find(({ name }) => name === 'index.html');
  if (!index) throw new Error('Missing static index');
  const match = staticIndexShape.exec(new TextDecoder('utf-8', { fatal: true }).decode(index.bytes).trim());
  if (!match || !portalStaticJs.test(match[1]) || !portalStaticCss.test(match[2])) {
    throw new Error('Unexpected static index or asset reference');
  }
  if (
    files.length !== 4 ||
    ![match[1], match[2]].every((asset) =>
      files.some(({ name, bytes }) => name === asset && bytes.length > 0),
    )
  ) {
    throw new Error('Static index does not match the packaged assets');
  }
  return [match[1], match[2]];
}
