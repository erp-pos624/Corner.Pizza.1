/**
 * Switch the extra toppings back on (the official-menu sync used to switch
 * every topping off because the official file lists none).
 *
 *   pnpm --filter @posshope/server data:enable-toppings                 # dry run: lists them
 *   pnpm --filter @posshope/server data:enable-toppings --apply --confirm <db-host>
 *
 * Only `isAvailable` changes; names and prices stay exactly as saved, and can
 * be edited afterwards in Menu → Toppings. Uses DIRECT_URL when set.
 */
import { PrismaClient } from '@prisma/client';

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const apply = process.argv.includes('--apply');
const url = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
if (!url) {
  console.error('Set DIRECT_URL (preferred) or DATABASE_URL for the target database.');
  process.exit(1);
}
const host = new URL(url).hostname;
const local = ['localhost', '127.0.0.1', '::1'].includes(host);
console.log(`Target database host: ${host}${local ? ' (local)' : ''}`);
console.log(`Mode: ${apply ? 'APPLY' : 'dry run (read-only)'}\n`);

if (apply && !local && argValue('--confirm') !== host) {
  console.error(`Add --confirm ${host} to change toppings on this remote database.`);
  process.exit(1);
}

// The server package compiles scripts as CommonJS, so no top-level await.
async function main(): Promise<void> {
  const prisma = new PrismaClient({ datasourceUrl: url });
  try {
    const off = await prisma.topping.findMany({
      where: { isAvailable: false },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, price: true },
    });
    if (off.length === 0) {
      console.log('Every topping is already on. Nothing to do.');
      return;
    }
    console.log(`${off.length} topping(s) switched off:`);
    for (const row of off) console.log(`  - ${row.name}  ${Number(row.price).toFixed(2)}`);
    if (!apply) {
      console.log('\nDry run only. Re-run with --apply to switch them on.');
      return;
    }
    const result = await prisma.topping.updateMany({
      where: { id: { in: off.map((row) => row.id) } },
      data: { isAvailable: true },
    });
    console.log(`\nSwitched on ${result.count} topping(s).`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

void main();
