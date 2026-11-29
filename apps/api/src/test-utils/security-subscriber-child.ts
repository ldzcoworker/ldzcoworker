// Test child: a minimal process that only subscribes to the distributed
// security channel and prints received events. Used to prove cross-process
// revocation delivery without starting a full API instance.

import {
  configureSecurityChannel,
  startSecurityChannel,
} from '../realtime/security-channel.js';

configureSecurityChannel({
  apply: (event) => {
    process.stdout.write(`EVENT ${event.eventId} ${event.type}\n`);
  },
  revalidate: () => {
    process.stdout.write('REVALIDATE\n');
  },
});

const stop = startSecurityChannel();
process.stdout.write('READY\n');

const shutdown = async () => {
  await stop();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

// Keep the process alive while the subscriber runs.
setInterval(() => undefined, 1_000);
