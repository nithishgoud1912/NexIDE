export function createSerialWrites(): (
  key: string,
  write: () => Promise<void>,
) => Promise<void>;
