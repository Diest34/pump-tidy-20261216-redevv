// Entrypoint: agent-fun/replay/v2 over stdin/stdout, one JSON line each way.
// The harness sends `hello`, then a `batch` per slot; this process answers
// every batch with exactly one reply line echoing the batch seq, then reads
// `done` and exits. Stdout carries replies only. The strategy itself lives
// in strategy.ts and is fully deterministic: no clock, no environment, no
// randomness, no network.

import { TidyBot, type Batch, type Hello } from './strategy.ts';

const bot = new TidyBot();
let buffer = '';
let sawHello = false;
let sawDone = false;

function handleLine(line: string): void {
  if (!line.trim()) return;
  const msg = JSON.parse(line) as { type?: string; seq?: number };
  if (msg.type === 'hello') {
    sawHello = true;
    bot.onHello(msg as Hello);
    return;
  }
  if (msg.type === 'batch') {
    const batch = msg as Batch;
    const orders = sawHello ? bot.onBatch(batch) : [];
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
    return;
  }
  if (msg.type === 'done') {
    sawDone = true;
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(line);
    idx = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  if (buffer.trim()) handleLine(buffer);
  if (!sawHello || !sawDone) {
    console.error(`protocol: hello=${sawHello} done=${sawDone}`);
    process.exitCode = 1;
  }
});
