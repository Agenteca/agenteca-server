import type { ExtensionFile } from './find.js';

/** Bytes written in base64 at once: a multiple of three, so that the pieces make one text. */
const PIECE = 48 * 1024;
/** Beyond, whoever reads this slowly keeps the files in the memory of the server. */
const MAX_MS = 5 * 60 * 1000;

/** `{...head, files: [{path, executable, content}]}`, `content` in base64. */
function* written(head: Record<string, unknown>, files: ExtensionFile[]): Generator<string> {
  yield `${JSON.stringify(head).slice(0, -1)},"files":[`;
  for (const [i, { path, executable, bytes }] of files.entries()) {
    yield `${i ? ',' : ''}${JSON.stringify({ path, executable }).slice(0, -1)},"content":"`;
    for (let at = 0; at < bytes.length; at += PIECE) yield bytes.toString('base64', at, at + PIECE);
    yield '"}';
  }
  yield ']}';
}

/** Sends the files of an extension as they are read at the other end. `over` is called once, at the end. */
export function sendFiles(
  head: Record<string, unknown>,
  files: ExtensionFile[],
  over: () => void,
  maxMs = MAX_MS,
): ReadableStream<Uint8Array> {
  const pieces = written(head, files);
  const encoder = new TextEncoder();
  let timer: NodeJS.Timeout;
  const end = (): void => {
    clearTimeout(timer);
    pieces.return(undefined);
    over();
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setTimeout(() => {
        controller.error(new Error('the files were read too slowly'));
        end();
      }, maxMs);
      timer.unref();
    },
    pull(controller) {
      const { done, value } = pieces.next();
      if (!done) return controller.enqueue(encoder.encode(value));
      controller.close();
      end();
    },
    cancel: end,
  });
}
