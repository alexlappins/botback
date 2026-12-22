import { DEFAULT_ACTION, DEFAULT_COND, type CcAction, type CcButton, type CcCond, type CcResponse, type CcWhere } from './entities/custom-command.entities';

export interface CcPresetCommand {
  name: string;
  aliases?: string[];
  description: string;
  slash?: boolean;
  prefix?: boolean;
  responses: Partial<CcResponse>[];
  buttons?: CcButton[];
  where?: CcWhere;
  action?: Partial<CcAction>;
  cond?: Partial<CcCond>;
  cooldownUser?: number;
}

export const resp = (text: string, extra: Partial<CcResponse> = {}): CcResponse => ({ type: 'text', text, title: '', color: '#b4a6ff', imageUrl: null, ...extra });

/** Ready-made packs. Texts are what the bot writes in Discord (English); owners edit them after adding. */
export const CC_PRESETS: Record<string, CcPresetCommand[]> = {
  streamer: [
    {
      name: 'socials',
      aliases: ['links'],
      description: 'All my links',
      responses: [{ type: 'embed', title: '✨ Find me everywhere', text: '🟣 Twitch — {twitch}\n▶️ YouTube — add your link\n🎵 TikTok — add your link' }],
    },
    {
      name: 'uptime',
      description: 'How long the stream has been live',
      responses: [{ text: '🔴 {streamer} is live for **{uptime}** — playing **{stream.game}**. Come hang out: {twitch}' }],
      where: 'reply',
      cond: { live: 'live', otherText: '😴 {streamer} is offline right now. Check the schedule!' },
      cooldownUser: 10,
    },
    {
      name: 'lurk',
      aliases: ['afk'],
      description: 'Go into lurk mode',
      slash: false,
      responses: [{ text: '🫥 {user} is now lurking. Enjoy the stream!' }, { text: '👀 {user} slipped into the shadows… lurk #{count}' }, { text: '🌙 {user} is lurking — thanks for the support!' }],
      action: { deleteTrigger: true },
      cooldownUser: 60,
    },
    { name: 'schedule', description: 'When the next stream is', responses: [{ text: '📅 The stream schedule is pinned in the announcements channel. See you there, {user}!' }] },
    { name: 'specs', aliases: ['setup'], description: 'My stream setup', responses: [{ type: 'embed', title: '🖥 My setup', text: 'CPU — …\nGPU — …\nMic — …\nCamera — …' }] },
    { name: 'clip', description: 'How to clip the stream', responses: [{ text: '🎬 Saw something great? Press **Clip** on Twitch and drop the link here!' }] },
  ],
  vtuber: [
    { name: 'lore', description: 'Who am I?', responses: [{ type: 'embed', title: '🌙 The lore', text: 'Write your character story here.' }] },
    { name: 'model', description: 'Who made my model', responses: [{ text: '🎨 Art by … · Rigging by … — show them some love!' }] },
    { name: 'debut', description: 'When I debuted', responses: [{ text: '🎉 I debuted on … — thank you for being here, {user}!' }] },
    { name: 'hug', description: 'Hug someone', responses: [{ text: '🤗 {user} hugs {target}! That is hug **#{count}** on {server}.' }], action: { react: '💜' }, cooldownUser: 20 },
    { name: 'pat', description: 'Headpat someone', responses: [{ text: '🫳 {user} gives {target} a headpat. Pat **#{count}**!' }], cooldownUser: 20 },
    { name: 'oshi', description: 'Tell the world who your oshi is', responses: [{ text: '💖 {user}\'s oshi is {args}!' }], cooldownUser: 30 },
  ],
  gaming: [
    { name: 'lfg', description: 'Toggle the Looking-for-group ping', prefix: false, responses: [{ text: '🎮 Done! Your LFG ping role was switched.' }], where: 'only', cooldownUser: 5 },
    { name: 'rules', description: 'Server rules', responses: [{ type: 'embed', title: '📜 Rules', text: '1. Be kind.\n2. No spam.\n3. Have fun.' }] },
    { name: 'ip', description: 'Game server address', responses: [{ text: '🌐 Server address: `play.example.com`' }] },
    { name: 'roles', description: 'Where to pick roles', responses: [{ text: '🎭 Pick your roles in the roles channel!' }] },
    { name: 'coinflip', description: 'Flip a coin', responses: [{ text: '🪙 {random:Heads|Tails}!' }], cooldownUser: 5 },
  ],
  shop: [
    { name: 'shop', description: 'My shop', responses: [{ text: '🛍 Shop: add your link' }] },
    { name: 'commission', aliases: ['comms'], description: 'How to order a commission', responses: [{ type: 'embed', title: '🎨 Commissions', text: 'Status: open\nPrices: …\nHow to order: open a ticket!' }] },
    { name: 'tos', description: 'Terms of service', responses: [{ text: '📄 Terms of service: add your link' }] },
    { name: 'queue', description: 'Commission queue', responses: [{ text: '📋 Current queue: …' }] },
  ],
};

export function presetToRow(p: CcPresetCommand) {
  return {
    name: p.name,
    aliases: p.aliases ?? [],
    description: p.description,
    enabled: true,
    slash: p.slash ?? true,
    prefix: p.prefix ?? true,
    responses: p.responses.map((r) => resp(r.text ?? '', r)),
    buttons: p.buttons ?? [],
    where: p.where ?? 'channel',
    action: { ...DEFAULT_ACTION, ...(p.action ?? {}) },
    cond: { ...DEFAULT_COND, ...(p.cond ?? {}) },
    cooldownUser: p.cooldownUser ?? 0,
    cooldownServer: 0,
  };
}
