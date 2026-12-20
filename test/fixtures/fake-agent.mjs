// A stand-in agent CLI for the end-to-end test. Interactive: echoes each line it gets.
// One-shot (-p <prompt>): prints a title, as the thread-naming run expects.
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const p = args.indexOf('-p');
if (p >= 0) {
  const prompt = args.slice(p + 1).join(' ');
  console.log(/short title/.test(prompt) && /login bug/.test(prompt) ? 'Title: Fix the login bug.' : `bad prompt: ${prompt.slice(0, 200)}`);
  process.exit(0);
}
const session = args.indexOf('--session-id');
const resume = args.indexOf('--resume');
if (resume >= 0) console.log('RESUMED ' + args[resume + 1]);
process.stdout.write('FAKE READY\r\n> ');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let line = '';
process.stdin.on('data', (d) => {
  for (const ch of d.toString().replace(/\x1b\[20[01]~/g, '')) {
    if (ch === '\r' || ch === '\n') {
      if (line === '/test-exit') process.exit(0);
      if (session >= 0 && args.includes('--profile') && line) {
        const dir = path.join(args[args.indexOf('--profile') + 1], 'projects', 'mock');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, args[session + 1] + '.jsonl'), JSON.stringify({
          timestamp: new Date().toISOString(), type: 'assistant', message: { stop_reason: 'end_turn', content: [] },
        }));
      }
      const review = args.includes('--reviewer') && line.match(/"End review ([a-f0-9]{8})"/);
      if (review) {
        process.stdout.write(`\r\nReview ${review[1]}\r\nFirst finding.\r\n\r\nSecond finding.\r\n\r\nLast paragraph.\r\nEnd review ${review[1]}\r\n> `);
      } else if (line) process.stdout.write(`\r\nyou said: ${line}\r\n> `);
      line = '';
    } else if (ch === '\x1b' || ch === '\x15') line = '';
    else if (ch === '\x03') process.exit(0);
    else { line += ch; process.stdout.write(ch); }
  }
});
