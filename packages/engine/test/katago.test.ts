import { describe, expect, it } from 'vitest';
import { KatagoClient } from '../src/katago.ts';

describe('KataGo process lifecycle', () => {
  it('rejects a missing executable as a normal startup error', async () => {
    const client = new KatagoClient({
      exe: 'this-katago-executable-does-not-exist.exe',
      config: 'missing.cfg',
      model: 'missing.bin.gz',
      quiet: true,
    });
    await expect(client.start()).rejects.toThrow(/failed to start KataGo|ENOENT/i);
    expect(client.isRunning).toBe(false);
    await client.shutdown();
  });
});
