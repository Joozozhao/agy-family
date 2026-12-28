// Bounded activity signals shared by the CLI, Worker and self-hosted server.
const triggers = new Set(['manual', 'watch', 'stop', 'slash', 'join', 'retry']);
export const syncTrigger = value => triggers.has(value) ? value : null;
export const signalTime = (value, through) =>
  Number.isSafeInteger(value) && value > 0 && value <= through ? value : null;
