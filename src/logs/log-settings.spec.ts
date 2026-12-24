import { LogSettingsService } from './log-settings.service';

it('parallel first writes keep every preset', async () => {
  let stored: any = null;
  const tick = () => new Promise((r) => setTimeout(r, 2));
  const repo: any = {
    findOne: async () => (await tick(), stored),
    create: (x: any) => ({ ...x }),
    save: async (x: any) => {
      await tick();
      if (stored && stored !== x) throw new Error('duplicate key');
      return (stored = x);
    },
  };
  const s = new LogSettingsService(repo, {} as never);
  await Promise.all([
    s.update('1', { presets: { joinLeave: { enabled: true, channelId: 'm' } } } as never),
    s.update('1', { presets: { messages: { enabled: true, channelId: 'x' } } } as never),
    s.update('1', { presets: { voice: { enabled: true, channelId: 'v' } } } as never),
  ]);
  const w = s.toWire(stored).presets as any;
  expect([w.joinLeave?.channelId, w.messages?.channelId, w.voice?.channelId]).toEqual(['m', 'x', 'v']);
});
