// The browser test controls when the paused thread prints and when it scrolls.
import fs from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

process.stdout.write('Stream ready\r\n');
while (!fs.existsSync('release')) await wait(25);
process.stdout.write('Background marker\r\n');
while (!fs.existsSync('scroll')) await wait(25);
for (let i = 1; i <= 90; i++) {
  process.stdout.write('Sample ' + i + '\r\n');
  await wait(20);
}
process.stdin.resume();
