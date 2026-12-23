import { BadRequestException } from '@nestjs/common';
import { CC_PRESETS } from '../custom-commands/custom-commands.presets';
import { FREE_LIMITS } from '../premium/plan-limits';

/** Rules of our moderation automod a template may turn on. */
export const TPL_AUTOMOD = ['words', 'links', 'invites', 'spam', 'dupes', 'mentions', 'caps', 'emoji', 'zalgo', 'newacc'] as const;
export const TPL_CC_PACKS = ['streamer', 'vtuber', 'gaming', 'shop'] as const;
export const TPL_GOAL_TYPES = ['members', 'boosts', 'messages', 'voice', 'xp'] as const;

export interface TplModeration {
  enabled: boolean;
  logChannelName: string | null;
  reportsChannelName: string | null;
  modRoleNames: string[];
  adminRoleNames: string[];
  automod: (typeof TPL_AUTOMOD)[number][];
}
export interface TplTicketCategory {
  emoji: string;
  name: string;
  description: string;
  welcome: string;
  questions: string[];
}
export interface TplTickets {
  enabled: boolean;
  panelChannelName: string | null;
  logChannelName: string | null;
  panelTitle: string;
  panelText: string;
  panelColor: string;
  panelStyle: 'buttons' | 'menu';
  mode: 'thread' | 'channel';
  staffRoleNames: string[];
  categories: TplTicketCategory[];
  autoClose: boolean;
}
export interface TplGiveaways {
  enabled: boolean;
  logChannelName: string | null;
  managerRoleNames: string[];
  channelName: string | null;
  pingRoleName: string | null;
  /** A ready (switched-off) "giveaway during every stream" template. */
  streamTemplate: boolean;
  streamPrize: string;
}
export interface TplCommand {
  name: string;
  description: string;
  text: string;
  title: string;
  color: string;
  cooldownUser: number;
}
export interface TplAutoresponse {
  trigger: string;
  mode: 'contains' | 'word' | 'exact' | 'starts';
  response: string;
  react: string;
}
export interface TplCustomCommands {
  enabled: boolean;
  prefix: string;
  packs: (typeof TPL_CC_PACKS)[number][];
  commands: TplCommand[];
  autoresponses: TplAutoresponse[];
}
export interface TplGoal {
  enabled: boolean;
  type: (typeof TPL_GOAL_TYPES)[number];
  name: string;
  target: number;
  channelName: string | null;
  rewardMultiplier: number;
  rewardDays: number;
}
export interface TemplateModules {
  moderation?: TplModeration;
  tickets?: TplTickets;
  giveaways?: TplGiveaways;
  customCommands?: TplCustomCommands;
  goal?: TplGoal;
}

const str = (v: unknown, max: number, d = '') => (typeof v === 'string' ? v.slice(0, max) : d);
const name = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 100) : null);
const names = (v: unknown, max = 10) => (Array.isArray(v) ? [...new Set(v.map((x) => name(x)).filter((x): x is string => !!x))].slice(0, max) : []);
const int = (v: unknown, min: number, max: number, d: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};
const color = (v: unknown, d: string) => (/^#[0-9a-f]{6}$/i.test(String(v)) ? String(v) : d);
const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const CMD = /^[a-z0-9_-]{1,32}$/;

/** Cleans the modules block coming from the template editor or a template file. */
export function cleanModules(input: unknown): TemplateModules | null {
  const m = obj(input);
  if (!m) return null;
  const out: TemplateModules = {};
  const mod = obj(m.moderation);
  if (mod)
    out.moderation = {
      enabled: !!mod.enabled,
      logChannelName: name(mod.logChannelName),
      reportsChannelName: name(mod.reportsChannelName),
      modRoleNames: names(mod.modRoleNames),
      adminRoleNames: names(mod.adminRoleNames),
      automod: Array.isArray(mod.automod) ? (TPL_AUTOMOD.filter((k) => (mod.automod as unknown[]).includes(k)) as TplModeration['automod']) : [],
    };
  const tk = obj(m.tickets);
  if (tk) {
    const cats = (Array.isArray(tk.categories) ? tk.categories : [])
      .map(obj)
      .filter((c): c is Record<string, unknown> => !!c && !!name(c.name))
      .slice(0, 25)
      .map((c) => ({
        emoji: str(c.emoji, 64, '🎫').trim() || '🎫',
        name: str(c.name, 80).trim(),
        description: str(c.description, 100),
        welcome: str(c.welcome, 1500),
        questions: Array.isArray(c.questions) ? c.questions.map((q) => str(q, 45).trim()).filter(Boolean).slice(0, 5) : [],
      }));
    out.tickets = {
      enabled: !!tk.enabled,
      panelChannelName: name(tk.panelChannelName),
      logChannelName: name(tk.logChannelName),
      panelTitle: str(tk.panelTitle, 256, '🎫 Need help?') || '🎫 Need help?',
      panelText: str(tk.panelText, 2000, 'Pick a topic below — a private chat with our team opens only for you.'),
      panelColor: color(tk.panelColor, '#b4a6ff'),
      panelStyle: tk.panelStyle === 'menu' ? 'menu' : 'buttons',
      mode: tk.mode === 'channel' ? 'channel' : 'thread',
      staffRoleNames: names(tk.staffRoleNames),
      categories: cats,
      autoClose: tk.autoClose !== false,
    };
    if (out.tickets.enabled && !out.tickets.categories.length) throw new BadRequestException('Tickets: add at least one topic.');
    if (out.tickets.enabled && !out.tickets.panelChannelName) throw new BadRequestException('Tickets: pick the channel for the panel.');
  }
  const gw = obj(m.giveaways);
  if (gw)
    out.giveaways = {
      enabled: !!gw.enabled,
      logChannelName: name(gw.logChannelName),
      managerRoleNames: names(gw.managerRoleNames),
      channelName: name(gw.channelName),
      pingRoleName: name(gw.pingRoleName),
      streamTemplate: !!gw.streamTemplate,
      streamPrize: str(gw.streamPrize, 200, 'Stream giveaway').trim() || 'Stream giveaway',
    };
  const cc = obj(m.customCommands);
  if (cc) {
    const commands: TplCommand[] = [];
    for (const raw of Array.isArray(cc.commands) ? cc.commands : []) {
      const c = obj(raw);
      const n = str(c?.name, 40).trim().toLowerCase();
      if (!c || !CMD.test(n) || commands.some((x) => x.name === n)) continue;
      const text = str(c.text, 2000);
      if (!text.trim() && !str(c.title, 256).trim()) continue;
      commands.push({ name: n, description: str(c.description, 100), text, title: str(c.title, 256), color: color(c.color, '#b4a6ff'), cooldownUser: int(c.cooldownUser, 0, 86_400, 0) });
    }
    out.customCommands = {
      enabled: !!cc.enabled,
      prefix: (() => {
        const p = str(cc.prefix, 3).trim();
        return p && !/[\s@#`*_~|<>]/.test(p) ? p : '!';
      })(),
      packs: Array.isArray(cc.packs) ? (TPL_CC_PACKS.filter((k) => (cc.packs as unknown[]).includes(k)) as TplCustomCommands['packs']) : [],
      commands: commands.slice(0, 50),
      autoresponses: (Array.isArray(cc.autoresponses) ? cc.autoresponses : [])
        .map(obj)
        .filter((a): a is Record<string, unknown> => !!a && !!str(a.trigger, 100).trim() && (!!str(a.response, 1000).trim() || !!str(a.react, 64).trim()))
        .slice(0, 20)
        .map((a) => ({
          trigger: str(a.trigger, 100).trim(),
          mode: (['contains', 'word', 'exact', 'starts'] as const).includes(a.mode as 'word') ? (a.mode as TplAutoresponse['mode']) : 'contains',
          response: str(a.response, 1000),
          react: str(a.react, 64).trim(),
        })),
    };
  }
  const g = obj(m.goal);
  if (g)
    out.goal = {
      enabled: !!g.enabled,
      type: (TPL_GOAL_TYPES as readonly string[]).includes(g.type as string) ? (g.type as TplGoal['type']) : 'members',
      name: str(g.name, 40).trim() || 'First 100 members',
      target: int(g.target, 1, 10_000_000, 100),
      channelName: name(g.channelName),
      rewardMultiplier: int(g.rewardMultiplier, 1, 3, 1),
      rewardDays: int(g.rewardDays, 0, 14, 0),
    };
  return Object.keys(out).length ? out : null;
}

/**
 * Template settings that need Premium. Templates must stay free-only so nothing
 * stops working after the 30-day gift (Mike, 22.12.2026). Shown as warnings.
 */
export function premiumInModules(m: TemplateModules | null): string[] {
  if (!m) return [];
  const out: string[] = [];
  const tk = m.tickets;
  if (tk?.enabled) {
    if (tk.autoClose) out.push('Tickets: auto-close is Premium — turn it off');
    if (tk.categories.length > FREE_LIMITS.ticketTopics) out.push(`Tickets: ${tk.categories.length} topics, the free plan has ${FREE_LIMITS.ticketTopics}`);
    for (const c of tk.categories) {
      if (c.questions.length > FREE_LIMITS.ticketQuestions) out.push(`Tickets: "${c.name}" has ${c.questions.length} questions, the free plan asks ${FREE_LIMITS.ticketQuestions}`);
    }
  }
  if (m.giveaways?.enabled && m.giveaways.streamTemplate) out.push('Giveaways: a giveaway on every stream is Premium — turn it off');
  const cc = m.customCommands;
  if (cc?.enabled) {
    const total = cc.commands.length + cc.packs.reduce((n, k) => n + (CC_PRESETS[k]?.length ?? 0), 0);
    if (total > FREE_LIMITS.customCommands) out.push(`Custom commands: up to ${total} commands, the free plan has ${FREE_LIMITS.customCommands}`);
    if (cc.autoresponses.length > FREE_LIMITS.autoresponses) out.push(`Custom commands: ${cc.autoresponses.length} autoresponses, the free plan has ${FREE_LIMITS.autoresponses}`);
  }
  if (m.goal?.enabled && m.goal.rewardMultiplier > 1 && m.goal.rewardDays > 0) out.push('First goal: rewards are Premium — set the reward to none');
  return out;
}

/** Every channel / role name the modules point to (for the template check). */
export function moduleRefs(m: TemplateModules | null): { channels: { module: string; name: string }[]; roles: { module: string; name: string }[] } {
  const channels: { module: string; name: string }[] = [];
  const roles: { module: string; name: string }[] = [];
  if (!m) return { channels, roles };
  const ch = (module: string, n: string | null | undefined) => n && channels.push({ module, name: n });
  const ro = (module: string, list: (string | null | undefined)[]) => list.forEach((n) => n && roles.push({ module, name: n }));
  if (m.moderation?.enabled) {
    ch('moderation', m.moderation.logChannelName);
    ch('moderation', m.moderation.reportsChannelName);
    ro('moderation', [...m.moderation.modRoleNames, ...m.moderation.adminRoleNames]);
  }
  if (m.tickets?.enabled) {
    ch('tickets', m.tickets.panelChannelName);
    ch('tickets', m.tickets.logChannelName);
    ro('tickets', m.tickets.staffRoleNames);
  }
  if (m.giveaways?.enabled) {
    ch('giveaways', m.giveaways.logChannelName);
    ch('giveaways', m.giveaways.channelName);
    ro('giveaways', [...m.giveaways.managerRoleNames, m.giveaways.pingRoleName]);
  }
  if (m.goal?.enabled) ch('goal', m.goal.channelName);
  return { channels, roles };
}
