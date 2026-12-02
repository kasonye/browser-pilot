import { DaemonServer } from './server.js';

const server = new DaemonServer();

server.start().catch((err) => {
  console.error('[browser-pilot daemon] Failed to start:', err);
  process.exit(1);
});

const shutdown = () => {
  void server.stop().finally(() => process.exit(0));
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
