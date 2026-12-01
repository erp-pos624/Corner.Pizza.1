/**
 * Renders three real station tickets with the desktop app's ticket renderer,
 * all at once, many rounds in a row, the way the till prints an order. Every
 * round must give exactly the same bitmap for each ticket: a cut-short or
 * blank ticket fails the check. Run in CI (Printing (Windows) workflow):
 *
 *   esbuild scripts/render-check/main.ts --bundle --platform=node \
 *     --external:electron --outfile=out/render-check/main.js
 *   electron out/render-check
 */
import { app, nativeImage } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeTicket, packBits } from '../../src/main/printing/escpos';
import { renderTicket } from '../../src/main/printing/renderer';

const dir = process.env.RENDER_CHECK_DIR ?? join(process.cwd(), 'scripts', 'render-check');
const outDir = process.env.RENDER_CHECK_OUT ?? join(process.cwd(), 'out', 'render-check');
const rounds = Number(process.env.RENDER_CHECK_ROUNDS ?? 25);
const tickets = ['cashier', 'pizza-line', 'kitchen'];

app.on('window-all-closed', () => undefined);

async function render(name: string): Promise<Buffer> {
  const bitmap = await renderTicket(
    readFileSync(join(dir, `${name}.html`), 'utf8'),
    80,
    new AbortController().signal,
  );
  return encodeTicket(packBits(bitmap), 1);
}

void app.whenReady().then(async () => {
  mkdirSync(outDir, { recursive: true });
  const failures: string[] = [];
  try {
    // Reference: each ticket alone.
    const reference = new Map<string, Buffer>();
    for (const name of tickets) {
      const bitmap = await renderTicket(
        readFileSync(join(dir, `${name}.html`), 'utf8'),
        80,
        new AbortController().signal,
      );
      writeFileSync(
        join(outDir, `${name}.png`),
        nativeImage
          .createFromBitmap(bitmap.pixels, { width: bitmap.width, height: bitmap.height })
          .toPNG(),
      );
      reference.set(name, encodeTicket(packBits(bitmap), 1));
      console.log(`${name}: ${bitmap.width}x${bitmap.height} dots`);
    }
    for (let round = 0; round < rounds; round += 1) {
      const results = await Promise.allSettled(tickets.map(render));
      results.forEach((result, index) => {
        const name = tickets[index]!;
        if (result.status === 'rejected')
          failures.push(`round ${round} ${name}: ${String(result.reason)}`);
        else if (!result.value.equals(reference.get(name)!))
          failures.push(`round ${round} ${name}: different bitmap`);
      });
    }
  } catch (error) {
    failures.push(String(error));
  }
  console.log(`${rounds} rounds of ${tickets.length} tickets at once: ${failures.length} failures`);
  for (const failure of failures) console.log(`  ${failure}`);
  app.exit(failures.length === 0 ? 0 : 1);
});
