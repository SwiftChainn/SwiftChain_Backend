import { connectDatabase, disconnectDatabase } from '../config/database';
import { getDryRunPoller } from '../services/eventPoller';

function parseArg(flag: string): number | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return undefined;
  const val = Number(process.argv[idx + 1]);
  if (!Number.isInteger(val) || val < 0) {
    throw new Error(`Invalid integer for ${flag}: ${process.argv[idx + 1]}`);
  }
  return val;
}

async function main(): Promise<void> {
  const fromLedger = parseArg('--from');
  const toLedger = parseArg('--to');
  const maxPreview = parseArg('--limit') ?? 50;

  await connectDatabase();
  try {
    const poller = getDryRunPoller();
    if (!poller) {
      console.error('Indexer poller is not configured (ESCROW_CONTRACT_ID missing).');
      process.exitCode = 1;
      return;
    }

    const preview = await poller.dryRunPoll({ fromLedger, toLedger, maxPreview });
    console.log(
      `Indexer Dry-Run: ledgers ${preview.fromLedger}..${preview.toLedger} | fetched=${preview.fetched} matched=${preview.matched} truncated=${preview.truncated}`,
    );
    if (preview.events.length === 0) {
      console.log('No matching events found.');
      return;
    }
    console.table(preview.events);
  } finally {
    await disconnectDatabase();
  }
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
