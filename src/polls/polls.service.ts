import { BadRequestException, HttpException, Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Cron, Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  escapeMarkdown,
  type Guild,
  type GuildMember,
  type GuildTextBasedChannel,
  PermissionFlagsBits,
} from 'discord.js';
import { LessThanOrEqual, Repository } from 'typeorm';

import { DEFAULT_CARD_STYLE } from '../cards/card-style';
import { SecurityBridge } from '../common/security-bridge.service';
import { AvatarCacheService } from '../leveling/avatar-cache.service';
import { LevelingService } from '../leveling/leveling.service';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { limitsFor, premiumRequired } from '../premium/plan-limits';
import { PremiumService } from '../premium/premium.service';
import { Poll, type PollDraft, PollSettings, PollVote } from './entities/poll.entities';
import { type PollCardData, renderPollCard } from './poll-card';

export const PL = 'poll';
export const MIN_MINUTES = 5;
export const MAX_MINUTES = 30 * 1440;
export const MAX_OPTIONS = 10;
/** The card is redrawn at most this often per poll. */
const REDRAW_MS = 5_000;
/** A stream that drops and comes back is still the same stream. */
const STREAM_AGAIN_MS = 3 * 3_600_000;
const STREAM_MAX_MIN = 12 * 60;
const KEEP_VOTES_DAYS = 30;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SNOWFLAKE = /^\d{17,20}$/;

export interface PollTally {
  votes: number[];
  voters: number;
}

const line = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max).trim() : '');
export const idOrNull = (v: unknown): string | null => (typeof v === 'string' && SNOWFLAKE.test(v) ? v : null);

/** Clean input from anywhere; throws a sentence a person can act on. */
export function cleanPoll(b: Record<string, unknown>): PollDraft {
  const question = line(b.question, 200);
  if (!question) throw new BadRequestException('Write the question.');
  const options: string[] = [];
  for (const o of Array.isArray(b.options) ? b.options : []) {
    const s = line(o, 80);
    if (s && !options.some((x) => x.toLowerCase() === s.toLowerCase())) options.push(s);
  }
  if (options.length < 2) throw new BadRequestException('A poll needs at least two different answers.');
  if (options.length > MAX_OPTIONS) throw new BadRequestException(`A poll can have up to ${MAX_OPTIONS} answers.`);
  const min = Math.round(Number(b.durationMin));
  return {
    question,
    options,
    durationMin: Number.isFinite(min) ? Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, min)) : 60,
    channelId: idOrNull(b.channelId),
    pingRoleId: idOrNull(b.pingRoleId),
    anonymous: b.anonymous === true,
    multiple: b.multiple === true,
    secret: b.secret === true,
  };
}

/** The next picks after a button press; an empty list means the vote was taken back. */
export function nextPicks(current: number[], option: number, multiple: boolean): number[] {
  if (current.includes(option)) return current.filter((x) => x !== option);
  return multiple ? [...current, option].sort((a, b) => a - b) : [option];
}

const stamp = (d: Date): string => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
const unix = (d: Date): number => Math.floor(d.getTime() / 1000);

@Injectable()
export class PollsService implements OnModuleInit {
  private readonly logger = new Logger(PollsService.name);
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** One edit of a poll's message at a time, so a late redraw can't undo the final one. */
  private readonly queue = new Map<string, Promise<void>>();

  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly bridge: SecurityBridge,
    private readonly leveling: LevelingService,
    private readonly avatars: AvatarCacheService,
    readonly premium: PremiumService,
    @InjectRepository(PollSettings) private readonly settingsRepo: Repository<PollSettings>,
    @InjectRepository(Poll) readonly polls: Repository<Poll>,
    @InjectRepository(PollVote) readonly votes: Repository<PollVote>,
  ) {}

  onModuleInit(): void {
    this.bridge.streamListeners.push({
      online: (g, sub) => this.streamOnline(g, sub),
      offline: (g, sub) => this.streamOffline(g, sub),
    });
  }

  // ── settings ─────────────────────────────────────────────

  async settings(guildId: string): Promise<PollSettings> {
    return (
      (await this.settingsRepo.findOne({ where: { guildId } })) ??
      this.settingsRepo.create({ guildId, managerRoleIds: [], weights: [], streamEnabled: false, streamDraft: null, lastStreamAt: null })
    );
  }

  async saveSettings(guild: Guild, b: Record<string, unknown>): Promise<void> {
    const s = await this.settings(guild.id);
    const premium = await this.premium.isPremium(guild.id);
    const role = (v: unknown): string | null => {
      const id = idOrNull(v);
      return id && id !== guild.id && guild.roles.cache.has(id) ? id : null;
    };
    if (Array.isArray(b.managerRoleIds)) s.managerRoleIds = [...new Set(b.managerRoleIds.map(role).filter((x): x is string => !!x))].slice(0, 25);
    if (Array.isArray(b.weights)) {
      const seen = new Set<string>();
      const next: PollSettings['weights'] = [];
      for (const w of b.weights as { roleId?: unknown; weight?: unknown }[]) {
        const id = role(w?.roleId);
        const n = Math.round(Number(w?.weight));
        if (!id || seen.has(id) || !Number.isFinite(n)) continue;
        seen.add(id);
        next.push({ roleId: id, weight: Math.min(5, Math.max(2, n)) });
      }
      if (next.length && !premium) throw new HttpException(premiumRequired('Votes that count more are part of Premium.'), 403);
      s.weights = next.slice(0, 10);
    }
    if (b.streamDraft !== undefined && b.streamDraft !== null) s.streamDraft = cleanPoll(b.streamDraft as Record<string, unknown>);
    if (typeof b.streamEnabled === 'boolean') {
      if (b.streamEnabled && !premium) throw new HttpException(premiumRequired('A poll on every stream is part of Premium.'), 403);
      if (b.streamEnabled && !s.streamDraft?.channelId) throw new BadRequestException('Pick a channel for the stream poll.');
      s.streamEnabled = b.streamEnabled;
    }
    await this.settingsRepo.save(s);
  }

  async isManager(m: GuildMember): Promise<boolean> {
    if (m.permissions.has(PermissionFlagsBits.ManageGuild)) return true;
    const s = await this.settings(m.guild.id);
    return s.managerRoleIds.some((r) => m.roles.cache.has(r));
  }

  // ── start ────────────────────────────────────────────────

  private channel(guild: Guild, id: string | null): GuildTextBasedChannel {
    const ch = id ? guild.channels.cache.get(id) : null;
    if (!ch?.isTextBased() || ch.isThread()) throw new BadRequestException('Pick a text channel for the poll.');
    const me = guild.members.me;
    const p = me ? ch.permissionsFor(me) : null;
    if (!p?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) throw new BadRequestException(`I can't write in #${ch.name}. Allow Level UP to view the channel and send messages there.`);
    if (!p.has(PermissionFlagsBits.AttachFiles)) throw new BadRequestException(`I can't send pictures in #${ch.name}. Allow Level UP to attach files there.`);
    return ch;
  }

  async create(guild: Guild, d: PollDraft, streamSubId: string | null = null): Promise<Poll> {
    const ch = this.channel(guild, d.channelId);
    const limit = limitsFor(await this.premium.isPremium(guild.id)).pollsActive;
    if ((await this.polls.count({ where: { guildId: guild.id, status: 'live' } })) >= limit)
      throw new HttpException(premiumRequired(`The free plan runs ${limit} polls at a time. End one first, or get Premium for more.`), 403);

    const draft = {
      guildId: guild.id,
      channelId: ch.id,
      question: d.question,
      options: d.options,
      anonymous: d.anonymous,
      multiple: d.multiple,
      secret: d.secret,
      endsAt: new Date(Date.now() + d.durationMin * 60_000),
      streamSubId,
    };
    let poll: Poll | null = null;
    for (let i = 0; i < 5 && !poll; i++) {
      const last = await this.polls.maximum('number', { guildId: guild.id });
      poll = await this.polls.save(this.polls.create({ ...draft, number: Number(last ?? 0) + 1 })).catch((e: Error) => {
        if (e.message.includes('duplicate')) return null;
        throw e;
      });
    }
    if (!poll) throw new BadRequestException('Could not start the poll, try again.');
    try {
      const view = await this.view(poll);
      const role = d.pingRoleId && guild.roles.cache.has(d.pingRoleId) ? d.pingRoleId : null;
      const msg = await ch.send({ ...view, content: `${role ? `<@&${role}> ` : ''}${view.content}`, allowedMentions: { roles: role ? [role] : [], parse: [] } });
      poll.messageId = msg.id;
      await this.polls.update({ id: poll.id }, { messageId: msg.id });
    } catch (e) {
      await this.polls.delete({ id: poll.id });
      this.logger.warn(`poll in ${guild.id}: ${(e as Error).message}`);
      throw new BadRequestException(`I couldn't post the poll in #${ch.name}. Check my permissions there and try again.`);
    }
    return poll;
  }

  // ── drawing ──────────────────────────────────────────────

  async tally(poll: Pick<Poll, 'id' | 'options' | 'results'>): Promise<PollTally> {
    if (poll.results) return poll.results;
    const rows = (await this.polls.query(`SELECT o AS option, sum(weight)::int AS n FROM poll_votes, unnest(picks) AS o WHERE poll_id = $1 GROUP BY o`, [poll.id])) as { option: number; n: number }[];
    return {
      votes: poll.options.map((_, i) => Number(rows.find((r) => Number(r.option) === i)?.n ?? 0)),
      voters: await this.votes.count({ where: { pollId: poll.id } }),
    };
  }

  /** The first four people of each answer. */
  private async faces(poll: Poll): Promise<Map<number, { name: string; avatar: string | null }[]>> {
    const out = new Map<number, { name: string; avatar: string | null }[]>();
    if (poll.anonymous || (poll.secret && poll.status === 'live')) return out;
    const rows = (await this.polls.query(
      `SELECT option, name, avatar FROM (
         SELECT o AS option, name, avatar, id, row_number() OVER (PARTITION BY o ORDER BY id) AS place
           FROM poll_votes, unnest(picks) AS o WHERE poll_id = $1 AND name IS NOT NULL) x
        WHERE place <= 4 ORDER BY option, place`,
      [poll.id],
    )) as { option: number; name: string; avatar: string | null }[];
    for (const r of rows) out.set(Number(r.option), [...(out.get(Number(r.option)) ?? []), { name: r.name, avatar: r.avatar }]);
    return out;
  }

  async style(guildId: string): Promise<RankCardStyle> {
    return ((await this.leveling.peekSettings(guildId).catch(() => null)) ?? DEFAULT_CARD_STYLE) as RankCardStyle;
  }

  private async card(poll: Poll, tally: PollTally): Promise<Buffer> {
    const closed = poll.status === 'ended';
    const faces = await this.faces(poll);
    const data: PollCardData = {
      question: poll.question,
      options: poll.options.map((label, i) => ({ label, votes: tally.votes[i] ?? 0, faces: faces.get(i) })),
      voters: tally.voters,
      footer: this.footer(poll, closed),
      closed,
      secret: poll.secret && !closed,
    };
    return renderPollCard(data, await this.style(poll.guildId), (url) => this.avatars.get(url));
  }

  private footer(p: Pick<Poll, 'endsAt' | 'endedAt' | 'secret' | 'anonymous' | 'multiple'>, closed: boolean): string {
    if (closed) return `Poll closed · ${stamp(p.endedAt ?? new Date())}`;
    return [`Ends ${stamp(p.endsAt)}`, p.multiple && 'several answers', p.anonymous && 'anonymous', p.secret && 'results at the end'].filter(Boolean).join(' · ');
  }

  private async view(poll: Poll) {
    const tally = await this.tally(poll);
    const png = await this.card(poll, tally);
    const rows: ActionRowBuilder<ButtonBuilder>[] = [];
    if (poll.status === 'live') {
      poll.options.forEach((label, i) => {
        if (i % 5 === 0) rows.push(new ActionRowBuilder<ButtonBuilder>());
        rows[rows.length - 1].addComponents(new ButtonBuilder().setCustomId(`${PL}/v/${poll.id}/${i}`).setLabel(label).setStyle(ButtonStyle.Secondary));
      });
    }
    const q = `📊 **${escapeMarkdown(poll.question)}**`;
    return {
      content: poll.status === 'live' ? `${q}\nPress a button to vote · ends <t:${unix(poll.endsAt)}:R>` : `${q}\n${this.outcome(poll, tally)}`,
      files: [new AttachmentBuilder(png, { name: 'poll.png', description: `${poll.question}: ${poll.options.join(', ')}`.slice(0, 1000) })],
      components: rows,
    };
  }

  outcome(poll: Pick<Poll, 'options'>, t: PollTally): string {
    const best = Math.max(0, ...t.votes);
    if (!best) return 'The poll is over. Nobody voted.';
    const top = poll.options.filter((_, i) => t.votes[i] === best).map((o) => `**${escapeMarkdown(o)}**`);
    const n = `${best} ${best === 1 ? 'vote' : 'votes'}`;
    return top.length === 1 ? `The poll is over: ${top[0]} wins with ${n}.` : `The poll is over. It's a tie: ${top.join(', ')} (${n} each).`;
  }

  /** Redraw the message from the database. */
  redraw(id: string): Promise<void> {
    const next = (this.queue.get(id) ?? Promise.resolve()).then(() => this.edit(id)).catch((e: Error) => this.logger.warn(`poll ${id}: ${e.message}`));
    this.queue.set(id, next);
    void next.finally(() => {
      if (this.queue.get(id) === next) this.queue.delete(id);
    });
    return next;
  }

  private async edit(id: string): Promise<void> {
    const poll = await this.polls.findOne({ where: { id } });
    if (!poll?.messageId) return;
    const ch = this.client.guilds.cache.get(poll.guildId)?.channels.cache.get(poll.channelId);
    if (!ch?.isTextBased()) return;
    await ch.messages.edit(poll.messageId, { ...(await this.view(poll)), attachments: [], allowedMentions: { parse: [] } });
  }

  private later(id: string): void {
    if (this.timers.has(id)) return;
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        void this.redraw(id);
      }, REDRAW_MS),
    );
  }

  // ── voting ───────────────────────────────────────────────

  async vote(member: GuildMember, id: string, option: number): Promise<string> {
    const poll = await this.polls.findOne({ where: { id, guildId: member.guild.id } });
    if (!poll) return 'This poll no longer exists.';
    if (poll.status !== 'live' || poll.endsAt.getTime() <= Date.now()) return 'This poll is over.';
    if (!Number.isInteger(option) || !poll.options[option]) return 'This answer no longer exists.';

    const mine = await this.votes.findOne({ where: { pollId: id, userId: member.id } });
    const picks = nextPicks(mine?.picks ?? [], option, poll.multiple);
    if (!picks.length) {
      await this.votes.delete({ pollId: id, userId: member.id });
      this.later(id);
      return 'You took your vote back.';
    }
    const weight = await this.weight(member);
    const shown = poll.anonymous ? { name: null, avatar: null } : { name: member.displayName.slice(0, 100), avatar: member.displayAvatarURL({ extension: 'png', size: 64 }).slice(0, 300) };
    await this.votes.upsert({ pollId: id, userId: member.id, picks, weight, ...shown }, ['pollId', 'userId']);
    this.later(id);
    const list = picks.map((i) => `**${escapeMarkdown(poll.options[i])}**`).join(', ');
    return `✅ Your vote: ${list}.${weight > 1 ? ` It counts as ${weight}.` : ''}\n${poll.multiple ? 'You can pick more answers. ' : 'Press another button to change it. '}Press the same button to take it back.`;
  }

  private async weight(member: GuildMember): Promise<number> {
    const { weights } = await this.settings(member.guild.id);
    if (!weights.length || !(await this.premium.isPremium(member.guild.id))) return 1;
    return Math.max(1, ...weights.filter((w) => member.roles.cache.has(w.roleId)).map((w) => w.weight));
  }

  // ── end ──────────────────────────────────────────────────

  /** False when somebody else has just ended it. */
  async end(poll: Poll): Promise<boolean> {
    const done = await this.polls.update({ id: poll.id, status: 'live' }, { status: 'ended', endedAt: new Date() });
    if (!done.affected) return false;
    const t = this.timers.get(poll.id);
    if (t) clearTimeout(t);
    this.timers.delete(poll.id);
    const results = await this.tally({ ...poll, results: null });
    await this.polls.update({ id: poll.id }, { results });
    await this.redraw(poll.id);
    const ch = this.client.guilds.cache.get(poll.guildId)?.channels.cache.get(poll.channelId);
    if (ch?.isTextBased() && poll.messageId) {
      await ch
        .send({ content: `📊 ${this.outcome(poll, results)}`, allowedMentions: { parse: [] }, reply: { messageReference: poll.messageId, failIfNotExists: true } })
        .catch((e: Error) => this.logger.debug(`poll result ${poll.id}: ${e.message}`));
    }
    return true;
  }

  async remove(poll: Poll): Promise<void> {
    const t = this.timers.get(poll.id);
    if (t) clearTimeout(t);
    this.timers.delete(poll.id);
    await this.votes.delete({ pollId: poll.id });
    await this.polls.delete({ id: poll.id });
    const ch = this.client.guilds.cache.get(poll.guildId)?.channels.cache.get(poll.channelId);
    if (ch?.isTextBased() && poll.messageId) await ch.messages.delete(poll.messageId).catch(() => null);
  }

  @Interval(20_000)
  async sweep(): Promise<void> {
    if (!this.client.isReady()) return;
    const due = await this.polls.find({ where: { status: 'live', endsAt: LessThanOrEqual(new Date()) }, order: { endsAt: 'ASC' }, take: 20 }).catch(() => [] as Poll[]);
    for (const p of due) await this.end(p).catch((e: Error) => this.logger.warn(`end poll ${p.id}: ${e.message}`));
  }

  /** Who voted for what is not kept for longer than needed; totals stay in `results`. */
  @Cron('20 5 * * *', { name: 'polls.votes' })
  async forgetVotes(): Promise<void> {
    await this.polls
      .query(`DELETE FROM poll_votes WHERE poll_id IN (SELECT id FROM polls WHERE status = 'ended' AND results IS NOT NULL AND ended_at < now() - make_interval(days => $1))`, [KEEP_VOTES_DAYS])
      .catch((e: Error) => this.logger.warn(`old votes: ${e.message}`));
  }

  // ── streams (Premium) ────────────────────────────────────

  async streamOnline(guildId: string, subId: string): Promise<void> {
    const s = await this.settings(guildId);
    if (!s.streamEnabled || !s.streamDraft) return;
    if (s.lastStreamAt && Date.now() - s.lastStreamAt.getTime() < STREAM_AGAIN_MS) return;
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild || !(await this.premium.isPremium(guildId))) return;
    await this.settingsRepo.update({ guildId }, { lastStreamAt: new Date() });
    await this.create(guild, { ...s.streamDraft, durationMin: STREAM_MAX_MIN }, subId).catch((e: Error) => this.logger.warn(`stream poll in ${guildId}: ${e.message}`));
  }

  async streamOffline(guildId: string, subId: string): Promise<void> {
    for (const p of await this.polls.find({ where: { guildId, status: 'live', streamSubId: subId } })) await this.end(p);
  }

  // ── dashboard ────────────────────────────────────────────

  /** What a draft will look like, with made-up votes. */
  async preview(guildId: string, d: PollDraft): Promise<Buffer> {
    const sample = [31, 18, 12, 7, 5, 4, 3, 2, 2, 1];
    const names = ['Luna', 'Kai', 'Mori', 'Ren'];
    return renderPollCard(
      {
        question: d.question,
        options: d.options.map((label, i) => ({ label, votes: sample[i], faces: d.anonymous ? [] : names.slice(0, Math.max(0, 4 - i)).map((name) => ({ name, avatar: null })) })),
        voters: sample.slice(0, d.options.length).reduce((a, b) => a + b, 0),
        footer: this.footer({ ...d, endsAt: new Date(Date.now() + d.durationMin * 60_000), endedAt: null }, false),
        closed: false,
        secret: d.secret,
      },
      await this.style(guildId),
    );
  }
}
