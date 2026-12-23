import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { AttachmentBuilder, Client, type Guild, type GuildMember, type TextChannel } from 'discord.js';
import { MoreThan, Repository } from 'typeorm';

import { DEFAULT_CARD_STYLE } from '../cards/card-style';
import { UserXp } from '../leveling/entities/user-xp.entity';
import { XpEventLog } from '../leveling/entities/xp-event-log.entity';
import { LevelingService } from '../leveling/leveling.service';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { BotPersonalizationService } from '../personalization/bot-personalization.service';
import { PremiumService } from '../premium/premium.service';
import { TikTokAccount, TikTokLink } from '../tiktok/entities/tiktok.entities';
import { FREE_LIMITS } from '../premium/plan-limits';
import { GOAL_TYPES, Goal, type GoalType } from './entities/goal.entity';
import {
  type GoalHistoryItem,
  type GoalView,
  renderGoalAnnounce,
  renderGoalBoard,
  renderGoalCard,
  renderGoalHistory,
  shortNum,
} from './goal-cards';

export const MAX_ACTIVE_GOALS = 5;
const MAX_TARGET = 1_000_000_000;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const UNITS: Record<GoalType, string> = {
  members: 'members',
  boosts: 'boosts',
  messages: 'messages',
  voice: 'hours',
  xp: 'XP',
  manual: '',
  tiktok: 'TikTok followers',
};
/** Types whose target is the absolute counter value (not "since the goal started"). */
const ABSOLUTE: GoalType[] = ['members', 'boosts', 'tiktok'];

export interface GuildCounters {
  members: number;
  boosts: number;
  messages: number;
  voice: number;
  xp: number;
  /** Followers of the server's connected TikTok (first one); 0 = none connected. */
  tiktok: number;
}

export interface GoalInput {
  type?: unknown;
  name?: unknown;
  target?: unknown;
  countFrom?: unknown;
  deadlineDays?: unknown;
  rewardMultiplier?: unknown;
  rewardDays?: unknown;
  closerRoleId?: unknown;
  channelId?: unknown;
  announceMilestones?: unknown;
  announceReached?: unknown;
  boardEnabled?: unknown;
  onTicket?: unknown;
  afterReach?: unknown;
  manualValue?: unknown;
  rewardNote?: unknown;
  topRoleId?: unknown;
  topCount?: unknown;
  xpGift?: unknown;
  /** Preview only: draw an existing goal with its real progress. */
  id?: unknown;
}

function int(v: unknown, min: number, max: number, fallback: number): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
const snowflake = (v: unknown): string | null => (typeof v === 'string' && /^\d{5,32}$/.test(v) ? v : null);
const dayMonth = (d: Date): string => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
const fullDate = (d: Date): string => `${dayMonth(d)} ${d.getUTCFullYear()}`;
const days = (n: number): string => `${n} ${n === 1 ? 'day' : 'days'}`;

export function goalValue(goal: Goal, c: GuildCounters): number {
  const raw = goal.type === 'manual' ? Number(goal.manualValue) : c[goal.type];
  return Math.max(0, Math.floor(raw - Number(goal.baseline)));
}

/** Text of the REWARD tile: the owner's own words first, then the boost, then the XP gift. */
export function rewardText(goal: Pick<Goal, 'rewardMultiplier' | 'rewardDays'> & Partial<Pick<Goal, 'rewardNote' | 'xpGift'>>): string {
  if (goal.rewardNote?.trim()) return goal.rewardNote.trim();
  if (goal.rewardMultiplier > 1 && goal.rewardDays > 0) return `${goal.rewardMultiplier}× XP · ${days(goal.rewardDays)}`;
  if ((goal.xpGift ?? 0) > 0) return `+${goal.xpGift} XP each`;
  return '—';
}

/** Goal types counted together by everyone (no single "closer"): these can reward their top contributors. */
export const ACTIVITY: GoalType[] = ['messages', 'voice', 'xp'];
const MAX_GIFT = 100_000;
const MAX_GIFT_MEMBERS = 5_000;

export function goalView(goal: Goal, c: GuildCounters, now = Date.now()): GoalView {
  let deadlineText = 'no deadline';
  if (goal.deadlineAt) {
    const left = Math.ceil((goal.deadlineAt.getTime() - now) / 86_400_000);
    deadlineText = left > 0 ? `${days(left)} left` : 'ended';
  }
  return {
    name: goal.name,
    unit: UNITS[goal.type],
    value: goalValue(goal, c),
    target: Number(goal.target),
    scaleFrom: 0,
    deadlineText,
    rewardText: rewardText(goal),
    startedText: fullDate(goal.createdAt ?? new Date(now)),
  };
}

@Injectable()
export class GoalsEngine implements OnModuleInit {
  private readonly logger = new Logger(GoalsEngine.name);
  /** Who closed a goal just now — lets the welcome ticket of that member turn gold. */
  private readonly recentReach = new Map<string, { memberId: string; target: number; next: number | null; label: string; at: number }>();
  private ticking = false;

  constructor(
    @InjectRepository(Goal) private readonly goalRepo: Repository<Goal>,
    @InjectRepository(UserXp) private readonly xpRepo: Repository<UserXp>,
    @InjectRepository(XpEventLog) private readonly eventRepo: Repository<XpEventLog>,
    @InjectRepository(TikTokLink) private readonly tiktokLinks: Repository<TikTokLink>,
    @Inject(Client) private readonly client: Client,
    private readonly leveling: LevelingService,
    private readonly premium: PremiumService,
    private readonly personalization: BotPersonalizationService,
  ) {}

  /** XP boosts live in memory inside leveling — put the still-running ones back after a restart. */
  async onModuleInit(): Promise<void> {
    try {
      const rows = await this.goalRepo.find({ where: { rewardUntil: MoreThan(new Date()) } });
      for (const g of rows) {
        if (g.rewardUntil && g.rewardMultiplier > 1) this.leveling.setXpBoost(g.guildId, g.rewardMultiplier, g.rewardUntil);
      }
    } catch (e) {
      this.logger.warn(`Could not restore XP boosts: ${(e as Error).message}`);
    }
  }

  // ── Reads ──

  async counters(guild: Guild): Promise<GuildCounters> {
    const row = await this.xpRepo
      .createQueryBuilder('x')
      .select('COALESCE(SUM(x.messages_count), 0)', 'm')
      .addSelect('COALESCE(SUM(x.voice_minutes), 0)', 'v')
      .addSelect('COALESCE(SUM(x.total_xp), 0)', 'x')
      .where('x.server_id = :id', { id: guild.id })
      .getRawOne<{ m: string; v: string; x: string }>();
    return {
      members: guild.memberCount ?? 0,
      boosts: guild.premiumSubscriptionCount ?? 0,
      messages: Number(row?.m ?? 0) || 0,
      voice: Math.floor((Number(row?.v ?? 0) || 0) / 60),
      xp: Number(row?.x ?? 0) || 0,
      tiktok: await this.tiktokFollowers(guild.id),
    };
  }

  private async tiktokFollowers(guildId: string): Promise<number> {
    try {
      const row = await this.tiktokLinks
        .createQueryBuilder('l')
        .innerJoin(TikTokAccount, 'a', 'a.open_id = l.open_id')
        .select('a.followers', 'f')
        .where('l.guild_id = :g', { g: guildId })
        .orderBy('l.created_at', 'ASC')
        .limit(1)
        .getRawOne<{ f: string }>();
      return Number(row?.f ?? 0) || 0;
    } catch {
      return 0; // never let TikTok break the other goals
    }
  }

  active(guildId: string): Promise<Goal[]> {
    return this.goalRepo.find({ where: { guildId, status: 'active' }, order: { createdAt: 'ASC' } });
  }

  /**
   * Goals that actually run right now. Free plan: only the oldest active goal
   * runs, without rewards, milestones or the pinned board (Free/Premium split
   * 22.12.2026). The rest stay stored and resume when Premium is back.
   */
  async running(guildId: string, premium?: boolean): Promise<Goal[]> {
    const all = await this.active(guildId);
    const isPremium = premium ?? (await this.premium.isPremium(guildId));
    return isPremium ? all : all.slice(0, FREE_LIMITS.goals);
  }

  /** Free plan: drop reward/board/milestone fields from an edit so they are never promised. */
  static stripPremiumInput(input: GoalInput): GoalInput {
    const out = { ...input };
    for (const k of ['rewardMultiplier', 'rewardDays', 'closerRoleId', 'rewardNote', 'topRoleId', 'topCount', 'xpGift', 'boardEnabled', 'announceMilestones'] as const) {
      delete (out as Record<string, unknown>)[k];
    }
    return out;
  }

  history(guildId: string, limit = 20): Promise<Goal[]> {
    return this.goalRepo.find({ where: { guildId, status: 'reached' }, order: { reachedAt: 'DESC' }, take: limit });
  }

  async style(guildId: string): Promise<RankCardStyle> {
    const s = await this.leveling.peekSettings(guildId).catch(() => null);
    return (s ?? DEFAULT_CARD_STYLE) as RankCardStyle;
  }

  // ── Writes (dashboard) ──

  private clean(input: GoalInput, base: Partial<Goal>): Partial<Goal> {
    const out: Partial<Goal> = {};
    if (input.name !== undefined) out.name = String(input.name ?? '').trim().slice(0, 40) || base.name || 'Server goal';
    if (input.target !== undefined) out.target = String(int(input.target, 1, MAX_TARGET, 100));
    if (input.deadlineDays !== undefined) {
      const d = int(input.deadlineDays, 0, 3650, 0);
      out.deadlineAt = d > 0 ? new Date(Date.now() + d * 86_400_000) : null;
    }
    if (input.rewardMultiplier !== undefined) out.rewardMultiplier = int(input.rewardMultiplier, 1, 3, 1);
    if (input.rewardDays !== undefined) out.rewardDays = int(input.rewardDays, 0, 30, 0);
    if (input.closerRoleId !== undefined) out.closerRoleId = snowflake(input.closerRoleId);
    if (input.channelId !== undefined) out.channelId = snowflake(input.channelId);
    if (input.announceMilestones !== undefined) out.announceMilestones = input.announceMilestones === true;
    if (input.announceReached !== undefined) out.announceReached = input.announceReached === true;
    if (input.boardEnabled !== undefined) out.boardEnabled = input.boardEnabled === true;
    if (input.onTicket !== undefined) out.onTicket = input.onTicket === true;
    if (input.afterReach !== undefined) out.afterReach = input.afterReach === 'finish' ? 'finish' : 'repeat';
    if (input.manualValue !== undefined) out.manualValue = String(int(input.manualValue, 0, MAX_TARGET, 0));
    if (input.rewardNote !== undefined) out.rewardNote = (typeof input.rewardNote === 'string' ? input.rewardNote : '').replace(/\s+/g, ' ').trim().slice(0, 60) || null;
    if (input.topRoleId !== undefined) out.topRoleId = snowflake(input.topRoleId);
    if (input.topCount !== undefined) out.topCount = int(input.topCount, 1, 10, 3);
    if (input.xpGift !== undefined) out.xpGift = int(input.xpGift, 0, MAX_GIFT, 0);
    return out;
  }

  async create(guild: Guild, input: GoalInput): Promise<Goal> {
    const type: GoalType = (GOAL_TYPES as readonly string[]).includes(input.type as string) ? (input.type as GoalType) : 'members';
    const c = await this.counters(guild);
    const patch = this.clean({ name: '', target: 100, ...input }, {});
    const target = Number(patch.target);
    const fromZero = input.countFrom === 'zero';
    const raw = type === 'manual' ? 0 : c[type];
    const baseline = ABSOLUTE.includes(type) || type === 'manual' || fromZero ? 0 : raw;
    const startValue = Math.max(0, raw - baseline);
    if (!ACTIVITY.includes(type)) patch.topRoleId = null;
    const goal = this.goalRepo.create({
      ...patch,
      guildId: guild.id,
      type,
      baseline: String(baseline),
      step: String(Math.max(1, ABSOLUTE.includes(type) ? target - startValue : target)),
      manualValue: type === 'manual' ? (patch.manualValue ?? '0') : '0',
      status: 'active',
      // No "50%" announcement for a goal that starts beyond that point.
      announced50: startValue * 2 >= target,
      announced90: startValue * 10 >= target * 9,
    });
    const saved = await this.goalRepo.save(goal);
    if (saved.onTicket) await this.makeOnlyTicketGoal(saved);
    return saved;
  }

  async update(guildId: string, id: string, input: GoalInput): Promise<Goal | null> {
    const goal = await this.goalRepo.findOne({ where: { id, guildId, status: 'active' } });
    if (!goal) return null;
    const patch = this.clean(input, goal);
    if (!ACTIVITY.includes(goal.type)) delete patch.topRoleId;
    if (patch.target !== undefined && !ABSOLUTE.includes(goal.type)) patch.step = patch.target;
    Object.assign(goal, patch);
    const saved = await this.goalRepo.save(goal);
    if (saved.onTicket) await this.makeOnlyTicketGoal(saved);
    return saved;
  }

  private async makeOnlyTicketGoal(goal: Goal): Promise<void> {
    await this.goalRepo
      .createQueryBuilder()
      .update(Goal)
      .set({ onTicket: false })
      .where('guild_id = :g AND id <> :id AND on_ticket = true', { g: goal.guildId, id: goal.id })
      .execute();
  }

  async remove(guildId: string, id: string): Promise<boolean> {
    const res = await this.goalRepo.delete({ id, guildId });
    return Boolean(res.affected);
  }

  /** Manual goals: add to (or subtract from) the counter. */
  async addManual(guild: Guild, goal: Goal, delta: number, by?: GuildMember | null): Promise<Goal> {
    const next = Math.min(MAX_TARGET, Math.max(0, Number(goal.manualValue) + Math.trunc(delta)));
    await this.goalRepo.update({ id: goal.id }, { manualValue: String(next) });
    goal.manualValue = String(next);
    await this.checkGuild(guild, by ?? null).catch(() => null);
    return goal;
  }

  // ── Progress engine ──

  private readonly queues = new Map<string, Promise<void>>();

  /**
   * One pass over a guild's goals: milestones, reached goals, live board.
   * Passes for the same guild run one after another, so a join and the timer
   * never interleave (the database claims below still guard a second process).
   */
  checkGuild(guild: Guild, closer: GuildMember | null): Promise<void> {
    const prev = this.queues.get(guild.id) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.checkGuildNow(guild, closer));
    const tail = run.catch(() => undefined).finally(() => {
      if (this.queues.get(guild.id) === tail) this.queues.delete(guild.id);
    });
    this.queues.set(guild.id, tail);
    return run;
  }

  private async checkGuildNow(guild: Guild, closer: GuildMember | null): Promise<void> {
    const premium = await this.premium.isPremium(guild.id);
    const goals = await this.running(guild.id, premium);
    if (!goals.length) return;
    const c = await this.counters(guild);
    for (const goal of goals) {
      try {
        const value = goalValue(goal, c);
        const target = Number(goal.target);
        if (target <= 0) continue;
        if (value >= target) {
          await this.reach(guild, goal, c, ABSOLUTE.includes(goal.type) || goal.type === 'manual' ? closer : null, premium);
        } else if (premium && goal.announceMilestones && goal.channelId) {
          const pct = (value / target) * 100;
          if (pct >= 90 && !goal.announced90) await this.milestone(guild, goal, c, 'near');
          else if (pct >= 50 && !goal.announced50) await this.milestone(guild, goal, c, 'half');
        }
      } catch (e) {
        this.logger.warn(`Goal ${goal.id} check failed: ${(e as Error).message}`);
      }
    }
    if (premium) {
      await this.updateBoard(guild, c).catch((e: Error) => this.logger.warn(`Goal board for ${guild.id}: ${e.message}`));
    }
  }

  private async milestone(guild: Guild, goal: Goal, c: GuildCounters, kind: 'half' | 'near'): Promise<void> {
    const set = kind === 'near' ? { announced50: true, announced90: true } : { announced50: true };
    const col = kind === 'near' ? 'announced_90' : 'announced_50';
    const res = await this.goalRepo
      .createQueryBuilder()
      .update(Goal)
      .set(set)
      .where(`id = :id AND status = 'active' AND ${col} = false`, { id: goal.id })
      .execute();
    if (!res.affected) return; // another pass already announced it
    Object.assign(goal, set);
    const png = await renderGoalAnnounce(goalView(goal, c), kind, await this.style(guild.id));
    await this.post(guild, goal.channelId, png, `goal-${kind}.png`);
  }

  private async reach(guild: Guild, goal: Goal, c: GuildCounters, closer: GuildMember | null, premium: boolean): Promise<void> {
    const now = new Date();
    const res = await this.goalRepo
      .createQueryBuilder()
      .update(Goal)
      .set({
        status: 'reached',
        reachedAt: now,
        closedById: closer?.id ?? null,
        closedByName: closer?.user.username?.slice(0, 64) ?? null,
        boardMessageId: null,
        boardEnabled: false,
        onTicket: false,
      })
      .where(`id = :id AND status = 'active'`, { id: goal.id })
      .execute();
    if (!res.affected) return; // reached by a parallel pass
    const target = Number(goal.target);

    // Reward (Premium only; a free goal just closes and announces)
    if (premium && goal.rewardMultiplier > 1 && goal.rewardDays > 0) {
      const until = new Date(now.getTime() + goal.rewardDays * 86_400_000);
      await this.goalRepo.update({ id: goal.id }, { rewardUntil: until });
      this.leveling.setXpBoost(guild.id, goal.rewardMultiplier, until);
    }
    if (premium && closer && goal.closerRoleId) {
      await closer.roles.add(goal.closerRoleId).catch((e: Error) =>
        this.logger.warn(`Goal closer role in ${guild.id}: ${e.message}`),
      );
    }
    const top = !premium
      ? []
      : await this.rewardTop(guild, goal, now).catch((e: Error) => {
          this.logger.warn(`Goal top role in ${guild.id}: ${e.message}`);
          return [] as string[];
        });
    if (premium && goal.xpGift > 0) {
      // Runs in the background: a big server must not hold up the announcement.
      void this.giveXp(guild.id, goal, now).catch((e: Error) => this.logger.warn(`Goal XP gift in ${guild.id}: ${e.message}`));
    }

    // Next lap
    let next: Goal | null = null;
    if (goal.afterReach === 'repeat') {
      const step = Math.max(1, Number(goal.step) || target);
      const absolute = ABSOLUTE.includes(goal.type);
      const nextTarget = Math.min(MAX_TARGET, absolute ? target + step : step);
      // An absolute goal's next lap may start past 50% — do not announce that as news.
      const startValue = absolute ? c[goal.type as 'members' | 'boosts' | 'tiktok'] : 0;
      next = await this.goalRepo.save(
        this.goalRepo.create({
          announced50: startValue * 2 >= nextTarget,
          announced90: startValue * 10 >= nextTarget * 9,
          guildId: goal.guildId,
          type: goal.type,
          // "Road to 250" → "Road to 290": keep the number in the name in step with the target.
          name: goal.name.split(String(target)).join(String(nextTarget)).slice(0, 40),
          target: String(nextTarget),
          baseline: String(absolute || goal.type === 'manual' ? 0 : c[goal.type as Exclude<GoalType, 'manual'>]),
          step: String(step),
          manualValue: '0',
          deadlineAt: null,
          rewardMultiplier: goal.rewardMultiplier,
          rewardDays: goal.rewardDays,
          closerRoleId: goal.closerRoleId,
          rewardNote: goal.rewardNote,
          topRoleId: goal.topRoleId,
          topCount: goal.topCount,
          xpGift: goal.xpGift,
          channelId: goal.channelId,
          announceMilestones: goal.announceMilestones,
          announceReached: goal.announceReached,
          boardEnabled: goal.boardEnabled,
          boardMessageId: goal.boardMessageId,
          onTicket: goal.onTicket,
          afterReach: 'repeat',
          status: 'active',
        }),
      );
    }

    if (closer) {
      this.recentReach.set(guild.id, {
        memberId: closer.id,
        target,
        next: next ? Number(next.target) : null,
        label: goal.name,
        at: Date.now(),
      });
    }

    if (goal.announceReached && goal.channelId) {
      const took = Math.max(1, Math.round((now.getTime() - goal.createdAt.getTime()) / 86_400_000));
      const view = { ...goalView(goal, c), value: target };
      const png = await renderGoalAnnounce(view, 'win', await this.style(guild.id), {
        closedBy: closer?.user.username ?? null,
        closerAvatarUrl: closer?.user.displayAvatarURL({ extension: 'png', size: 256 }) ?? null,
        nextTarget: next ? Number(next.target) : null,
        tookText: days(took),
      });
      const topLine = top.length ? `\n🏆 Top contributors: ${top.join(', ')}` : '';
      await this.post(guild, goal.channelId, png, 'goal-reached.png', `🎉${topLine}`);
    }
  }

  /** Members active while the goal ran, most active first (by what the goal counts). */
  private async contributors(guildId: string, goal: Goal, until: Date, limit: number): Promise<string[]> {
    const what =
      goal.type === 'messages'
        ? `COUNT(*) FILTER (WHERE event_type = 'chat')`
        : goal.type === 'voice'
          ? `COUNT(*) FILTER (WHERE event_type = 'voice')`
          : `COALESCE(SUM(xp_amount) FILTER (WHERE event_type IN ('chat', 'voice', 'watch') AND xp_amount > 0), 0)`;
    const rows: { id: string; score: string }[] = await this.eventRepo.query(
      `SELECT discord_id AS id, ${what} AS score
         FROM xp_events_log
        WHERE server_id = $1 AND created_at >= $2 AND created_at <= $3
        GROUP BY discord_id
        ORDER BY score DESC
        LIMIT $4`,
      [guildId, goal.createdAt, until, limit],
    );
    return rows.filter((r) => Number(r.score) > 0).map((r) => r.id);
  }

  /** Gives the top role to the N most active members of an activity goal; returns their names. */
  private async rewardTop(guild: Guild, goal: Goal, until: Date): Promise<string[]> {
    if (!goal.topRoleId || !ACTIVITY.includes(goal.type)) return [];
    const ids = await this.contributors(guild.id, goal, until, Math.min(10, Math.max(1, goal.topCount || 3)));
    const names: string[] = [];
    for (const id of ids) {
      const m = await guild.members.fetch(id).catch(() => null);
      if (!m || m.user.bot) continue;
      await m.roles.add(goal.topRoleId).catch((e: Error) => this.logger.warn(`Goal top role for ${id} in ${guild.id}: ${e.message}`));
      names.push(m.displayName.slice(0, 32));
    }
    return names;
  }

  /** Quiet XP gift to everyone active while the goal ran: no level-up messages, no boost on top. */
  private async giveXp(guildId: string, goal: Goal, until: Date): Promise<void> {
    const amount = Math.min(MAX_GIFT, Math.max(0, goal.xpGift));
    if (!amount) return;
    const rows: { id: string }[] = await this.eventRepo.query(
      `SELECT DISTINCT discord_id AS id
         FROM xp_events_log
        WHERE server_id = $1 AND event_type IN ('chat', 'voice', 'watch') AND created_at >= $2 AND created_at <= $3
        LIMIT $4`,
      [guildId, goal.createdAt, until, MAX_GIFT_MEMBERS],
    );
    for (const r of rows) {
      await this.leveling.awardXp(guildId, r.id, amount, 'goal_gift').catch((e: Error) => this.logger.warn(`Goal gift for ${r.id}: ${e.message}`));
    }
    this.logger.log(`Goal "${goal.name}" in ${guildId}: gave ${amount} XP to ${rows.length} members`);
  }

  private async post(guild: Guild, channelId: string | null, png: Buffer, name: string, content?: string): Promise<void> {
    if (!channelId) return;
    const channel = guild.channels.cache.get(channelId);
    if (!channel?.isTextBased()) return;
    await this.personalization
      .sendBotMessage(guild, channel as TextChannel, { content, files: [new AttachmentBuilder(png, { name })] })
      .catch((e: Error) => this.logger.warn(`Goal announcement in ${guild.id}: ${e.message}`));
  }

  /** Pinned "live goals" message: created once, then edited only when a number changed. */
  private async updateBoard(guild: Guild, c: GuildCounters): Promise<void> {
    const goals = await this.active(guild.id);
    const main = goals.find((g) => g.boardEnabled && g.channelId);
    if (!main) return;
    const views = goals.map((g) => goalView(g, c));
    const state = JSON.stringify(views.map((v) => [v.name, v.value, v.target, v.deadlineText])).slice(0, 200);
    if (main.boardMessageId && main.boardState === state) return;
    const channel = guild.channels.cache.get(main.channelId!);
    if (!channel?.isTextBased()) return;
    const mainView = views[goals.indexOf(main)];
    const png = await renderGoalBoard(mainView, views.filter((v) => v !== mainView), guild.name, await this.style(guild.id));
    const file = new AttachmentBuilder(png, { name: 'goals.png' });
    let messageId = main.boardMessageId;
    if (messageId) {
      const msg = await (channel as TextChannel).messages.fetch(messageId).catch(() => null);
      const ok = msg ? await msg.edit({ files: [file], attachments: [] }).then(() => true).catch(() => false) : false;
      if (!ok) messageId = null;
    }
    if (!messageId) {
      const sent = await (channel as TextChannel).send({ files: [file] });
      messageId = sent.id;
      await sent.pin().catch(() => null); // needs "Manage Messages"; the board still works unpinned
    }
    await this.goalRepo.update({ id: main.id }, { boardMessageId: messageId, boardState: state });
  }

  @Cron('*/2 * * * *', { name: 'goals.tick' })
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const rows = await this.goalRepo
        .createQueryBuilder('g')
        .select('DISTINCT g.guild_id', 'id')
        .where(`g.status = 'active'`)
        .getRawMany<{ id: string }>();
      for (const { id } of rows) {
        const guild = this.client.guilds.cache.get(id);
        if (!guild) continue;
        await this.checkGuild(guild, null).catch((e: Error) => this.logger.warn(`Goals tick ${id}: ${e.message}`));
      }
    } catch (e) {
      this.logger.warn(`Goals tick failed: ${(e as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  /** Called for every join: lets "members" goals be closed by the member who actually arrived. */
  async onMemberJoin(member: GuildMember): Promise<void> {
    await this.checkGuild(member.guild, member);
  }

  /**
   * Goal to print on a member's welcome ticket (Premium servers with a goal
   * marked "on ticket"); null → the ticket falls back to the free ticket goal.
   */
  async ticketInfo(member: GuildMember): Promise<{
    label: string;
    current: number;
    target: number;
    fresh: boolean;
    nextTarget: number | null;
  } | null> {
    const guild = member.guild;
    await this.checkGuild(guild, member).catch(() => null);
    const r = this.recentReach.get(guild.id);
    if (r && r.memberId === member.id && Date.now() - r.at < 60_000) {
      this.recentReach.delete(guild.id);
      return { label: r.label, current: r.target, target: r.target, fresh: true, nextTarget: r.next };
    }
    const goal = (await this.running(guild.id)).find((g) => g.onTicket);
    if (!goal) return null;
    const c = await this.counters(guild);
    return { label: goal.name, current: goalValue(goal, c), target: Number(goal.target), fresh: false, nextTarget: null };
  }

  // ── Cards for commands / dashboard ──

  async card(guild: Guild, goal: Goal): Promise<Buffer> {
    return renderGoalCard(goalView(goal, await this.counters(guild)), await this.style(guild.id));
  }

  async previewCard(guild: Guild, input: GoalInput): Promise<Buffer> {
    const type: GoalType = (GOAL_TYPES as readonly string[]).includes(input.type as string) ? (input.type as GoalType) : 'members';
    const c = await this.counters(guild);
    const p = this.clean({ name: '', target: 100, deadlineDays: 0, rewardMultiplier: 1, rewardDays: 0, ...input }, {});
    const raw = type === 'manual' ? Number(p.manualValue ?? 0) : c[type];
    const saved =
      typeof input.id === 'string' && /^[0-9a-f-]{36}$/i.test(input.id)
        ? await this.goalRepo.findOne({ where: { id: input.id, guildId: guild.id } })
        : null;
    const relative = !ABSOLUTE.includes(type) && type !== 'manual' && input.countFrom !== 'zero';
    // An existing goal keeps its real starting point, so the preview shows its real progress.
    const baseline = saved && saved.type === type ? saved.baseline : relative ? String(raw) : '0';
    const fake = { ...p, type, baseline, manualValue: String(raw), createdAt: saved?.createdAt ?? new Date() } as Goal;
    return renderGoalCard(goalView(fake, c), await this.style(guild.id));
  }

  async historyCard(guild: Guild): Promise<Buffer> {
    const done = await this.history(guild.id, 5);
    const total = await this.goalRepo.count({ where: { guildId: guild.id, status: 'reached' } });
    const items: GoalHistoryItem[] = done.reverse().map((g) => ({
      name: g.name,
      medal: shortNum(Number(g.target)),
      dateText: dayMonth(g.reachedAt ?? g.updatedAt),
      tookText: days(Math.max(1, Math.round(((g.reachedAt ?? g.updatedAt).getTime() - g.createdAt.getTime()) / 86_400_000))),
      closedBy: g.closedByName,
    }));
    const [next] = await this.active(guild.id);
    let footer = '';
    if (next) {
      const v = goalView(next, await this.counters(guild));
      footer = `next: ${v.name} · ${Math.min(100, Math.floor((v.value / Math.max(1, v.target)) * 100))}% done`;
    }
    return renderGoalHistory(items, total, guild.name, footer, await this.style(guild.id));
  }
}
