import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Guild, GuildMember, PartialGuildMember, User } from 'discord.js';
import { Repository } from 'typeorm';

import { DEFAULT_CARD_STYLE } from '../cards/card-style';
import { LevelingService } from '../leveling/leveling.service';
import { GoalsEngine } from '../goals/goals-engine.service';
import type { RankCardStyle } from '../leveling/rank-card-renderer.service';
import { GuildMemberSeen } from './entities/guild-member-seen.entity';
import { ServerGoal, type ServerGoalType, type WelcomeCardStyle } from './entities/server-goal.entity';
import {
  DEFAULT_AVATAR_CONFIG,
  DEFAULT_BG_FILL,
  DEFAULT_TEXT_CONFIG,
  DEFAULT_USERNAME_CONFIG,
} from './image-config.types';
import type { RenderInput } from './image-renderer.service';
import { animateTicket } from '../cards/ticket-animation';
import {
  type TicketData,
  type TicketGoal,
  type TicketState,
  renderTicket,
  ticketAnimSpec,
} from './ticket-renderer';

export interface GoalSettings {
  enabled: boolean;
  type: ServerGoalType;
  target: number;
  title: string | null;
  autoStep: number;
  jubileeStep: number;
  welcomeCardStyle: WelcomeCardStyle;
  animated: boolean;
}

export const GOAL_DEFAULTS: GoalSettings = {
  enabled: false,
  type: 'members',
  target: 0,
  title: null,
  autoStep: 0,
  jubileeStep: 100,
  welcomeCardStyle: 'auto',
  animated: false,
};

const MAX_TARGET = 100_000_000;

/** Pure: which ticket a joining member gets. `fresh` = this join is the one that reached the goal. */
export function resolveTicketState(args: {
  goal: GoalSettings;
  current: number;
  memberCount: number;
  returning: boolean;
  fresh: boolean;
}): { state: TicketState; showGoal: boolean } {
  const { goal, current, memberCount } = args;
  const active = goal.enabled && goal.target > 0;
  if (active && args.fresh) return { state: 'gold', showGoal: true };
  // A goal that was already celebrated and has no next step is not drawn any more.
  const showGoal = active && current < goal.target;
  if (goal.jubileeStep > 0 && memberCount > 0 && memberCount % goal.jubileeStep === 0) {
    return { state: 'lucky', showGoal };
  }
  if (args.returning) return { state: 'back', showGoal };
  if (showGoal && goal.target - current === 1) return { state: 'last_step', showGoal };
  return { state: 'normal', showGoal };
}

export function goalLabel(goal: GoalSettings): string {
  const custom = goal.title?.trim();
  if (custom) return custom;
  const n = goal.target.toLocaleString('en-US').replace(/,/g, ' ');
  return goal.type === 'boosts' ? `road to ${n} boosts` : `road to ${n}`;
}

/** True when a Premium owner has designed their own welcome image (so we leave it alone). */
export function isCustomWelcomeImage(v: RenderInput): boolean {
  if (v.backgroundImageUrl) return true;
  if (v.backgroundFill && v.backgroundFill.toLowerCase() !== DEFAULT_BG_FILL.toLowerCase()) return true;
  const differs = (a: object | null, b: object, skip: string[] = []): boolean => {
    if (!a) return false;
    return Object.keys(b).some(
      (k) => !skip.includes(k) && k in a && JSON.stringify((a as never)[k]) !== JSON.stringify((b as never)[k]),
    );
  };
  if (differs(v.avatarConfig, DEFAULT_AVATAR_CONFIG)) return true;
  if (differs(v.usernameConfig, DEFAULT_USERNAME_CONFIG)) return true;
  if (differs(v.imageTextConfig, DEFAULT_TEXT_CONFIG)) return true;
  return false;
}

@Injectable()
export class GoalsService {
  private readonly logger = new Logger(GoalsService.name);

  constructor(
    @InjectRepository(ServerGoal)
    private readonly goalRepo: Repository<ServerGoal>,
    @InjectRepository(GuildMemberSeen)
    private readonly seenRepo: Repository<GuildMemberSeen>,
    private readonly leveling: LevelingService,
    private readonly engine: GoalsEngine,
  ) {}

  /** Stored settings or defaults — never creates a row. */
  async get(guildId: string): Promise<GoalSettings> {
    const row = await this.goalRepo.findOne({ where: { guildId } });
    if (!row) return { ...GOAL_DEFAULTS };
    return {
      enabled: row.enabled,
      type: row.type === 'boosts' ? 'boosts' : 'members',
      target: row.target,
      title: row.title,
      autoStep: row.autoStep,
      jubileeStep: row.jubileeStep,
      welcomeCardStyle: normStyle(row.welcomeCardStyle),
      animated: row.animated === true,
    };
  }

  async save(guildId: string, patch: Partial<Record<keyof GoalSettings, unknown>>): Promise<GoalSettings> {
    const cur = await this.get(guildId);
    const next = sanitizeGoal({ ...cur, ...patch } as Record<string, unknown>);
    await this.goalRepo.upsert({ guildId, ...next }, ['guildId']);
    return this.get(guildId);
  }

  currentValue(goal: GoalSettings, guild: Guild): number {
    return goal.type === 'boosts' ? (guild.premiumSubscriptionCount ?? 0) : guild.memberCount;
  }

  /**
   * Marks the goal as reached exactly once (atomic), moving the target up when
   * auto-step is set. Returns the reached target and the next one, or null
   * when this join did not reach anything new.
   */
  private async claimReached(
    guildId: string,
    goal: GoalSettings,
    current: number,
  ): Promise<{ reached: number; next: number | null } | null> {
    if (!goal.enabled || goal.target <= 0 || current < goal.target) return null;
    const res = await this.goalRepo
      .createQueryBuilder()
      .update(ServerGoal)
      .set({ lastReachedTarget: goal.target, lastReachedAt: () => 'now()' })
      .where('guild_id = :guildId AND last_reached_target < :target AND target = :target', {
        guildId,
        target: goal.target,
      })
      .execute();
    if (!res.affected) return null;
    let next: number | null = null;
    if (goal.autoStep > 0) {
      next = goal.target;
      while (next <= current && next < MAX_TARGET) next += goal.autoStep;
      await this.goalRepo.update({ guildId }, { target: Math.min(next, MAX_TARGET) });
    }
    return { reached: goal.target, next };
  }

  /** Bumps the join counter of a returning member and reports their history. */
  private async noteReturn(guildId: string, userId: string): Promise<{ joinCount: number; firstJoined: Date | null }> {
    try {
      await this.seenRepo.increment({ guildId, userId }, 'joinCount', 1);
      const row = await this.seenRepo.findOne({ where: { guildId, userId } });
      return { joinCount: Math.max(2, row?.joinCount ?? 2), firstJoined: row?.firstSeenAt ?? null };
    } catch {
      return { joinCount: 2, firstJoined: null };
    }
  }

  private async cardStyle(guildId: string): Promise<RankCardStyle> {
    const s = await this.leveling.peekSettings(guildId).catch(() => null);
    return (s ?? DEFAULT_CARD_STYLE) as RankCardStyle;
  }

  private async firstRank(guildId: string): Promise<{ name: string; color: string | null } | null> {
    const tiers = await this.leveling.peekTiers(guildId).catch(() => []);
    return tiers.length ? { name: tiers[0].name, color: tiers[0].color } : null;
  }

  /** Ticket for a member who just joined. Throws on failure — caller falls back to the old image. */
  async renderWelcomeTicket(
    member: GuildMember,
    opts: { returning: boolean; watermark: boolean },
  ): Promise<Buffer> {
    const guild = member.guild;
    let goal = await this.get(guild.id);
    let current = this.currentValue(goal, guild);
    let claimed: { reached: number; next: number | null } | null = null;
    // A Premium goal marked "on ticket" replaces the free ticket goal.
    const premiumGoal = await this.engine.ticketInfo(member).catch(() => null);
    if (premiumGoal) {
      goal = { ...goal, enabled: true, type: 'members', target: premiumGoal.target, title: premiumGoal.label };
      current = premiumGoal.current;
      if (premiumGoal.fresh) claimed = { reached: premiumGoal.target, next: premiumGoal.nextTarget };
    } else {
      claimed = await this.claimReached(guild.id, goal, current).catch(() => null);
    }
    const { state, showGoal } = resolveTicketState({
      goal,
      current,
      memberCount: guild.memberCount,
      returning: opts.returning,
      fresh: Boolean(claimed),
    });
    const back = opts.returning ? await this.noteReturn(guild.id, member.user.id) : null;

    let ticketGoal: TicketGoal | null = null;
    if (claimed) {
      ticketGoal = { label: goalLabel(goal), current, target: claimed.reached, nextTarget: claimed.next };
    } else if (showGoal) {
      ticketGoal = { label: goalLabel(goal), current, target: goal.target };
    }

    const data: TicketData = {
      state,
      username: member.user.username,
      avatarUrl: member.user.displayAvatarURL({ extension: 'png', size: 256 }),
      serverName: guild.name,
      memberNumber: guild.memberCount,
      date: new Date(),
      goal: ticketGoal,
      firstRank: await this.firstRank(guild.id),
      joinCount: back?.joinCount,
      firstJoined: back?.firstJoined ?? null,
      watermark: opts.watermark,
    };
    const style = await this.cardStyle(guild.id);
    const png = await renderTicket(data, style);
    if (!goal.animated) return png;
    // Animated on request; the still image is the answer to any problem.
    const spec = ticketAnimSpec(data, style);
    if (!spec) return png;
    const gif = await animateTicket(png, spec).catch(() => null);
    if (!gif) this.logger.debug(`Animated ticket skipped for ${guild.id}, sending the still image`);
    return gif ?? png;
  }

  /** Used ("torn") ticket for a member who left. Throws on failure. */
  async renderGoodbyeTicket(member: GuildMember | PartialGuildMember, user: User): Promise<Buffer> {
    const guild = member.guild;
    const joined = member.joinedTimestamp ?? null;
    const xp = await this.leveling.peekXp(guild.id, user.id).catch(() => null);
    const data: TicketData = {
      state: 'bye',
      username: user.username,
      avatarUrl: user.displayAvatarURL({ extension: 'png', size: 256 }),
      serverName: guild.name,
      memberNumber: guild.memberCount,
      date: new Date(),
      goal: null,
      firstRank: null,
      firstJoined: joined ? new Date(joined) : null,
      daysOnBoard: joined ? Math.max(0, Math.floor((Date.now() - joined) / 86_400_000)) : null,
      level: xp?.level ?? null,
    };
    return renderTicket(data, await this.cardStyle(guild.id));
  }

  /** Dashboard preview: any state with sample data and the (unsaved) form values. */
  async renderPreview(
    guildId: string,
    form: GoalSettings,
    sample: { state: TicketState; serverName: string; memberCount: number; boosts: number; username: string; avatarUrl: string | null },
  ): Promise<Buffer> {
    const active = form.enabled && form.target > 0;
    let current = form.type === 'boosts' ? sample.boosts : sample.memberCount;
    let memberNumber = sample.memberCount;
    if (active && sample.state === 'gold') current = form.target;
    if (active && sample.state === 'last_step') current = form.target - 1;
    if (form.type === 'members' && active && (sample.state === 'gold' || sample.state === 'last_step')) {
      memberNumber = current;
    }
    if (sample.state === 'lucky' && form.jubileeStep > 0) {
      memberNumber = Math.max(form.jubileeStep, Math.round(memberNumber / form.jubileeStep) * form.jubileeStep);
      if (form.type === 'members') current = memberNumber;
    }
    const showGoal = active && sample.state !== 'bye' && (sample.state === 'gold' || current < form.target);
    const data: TicketData = {
      state: !active && (sample.state === 'gold' || sample.state === 'last_step') ? 'normal' : sample.state,
      username: sample.username,
      avatarUrl: sample.avatarUrl,
      serverName: sample.serverName,
      memberNumber,
      date: new Date(),
      goal: showGoal
        ? {
            label: goalLabel(form),
            current,
            target: form.target,
            nextTarget: form.autoStep > 0 ? form.target + form.autoStep : null,
          }
        : null,
      firstRank: await this.firstRank(guildId),
      joinCount: 2,
      firstJoined: new Date(Date.now() - 286 * 86_400_000),
      daysOnBoard: 214,
      level: 12,
    };
    const style = await this.cardStyle(guildId);
    const png = await renderTicket(data, style);
    if (!form.animated) return png;
    const spec = ticketAnimSpec(data, style);
    return (spec && (await animateTicket(png, spec).catch(() => null))) || png;
  }
}

function normStyle(v: unknown): WelcomeCardStyle {
  return v === 'ticket' || v === 'classic' ? v : 'auto';
}

function int(v: unknown, min: number, max: number, fallback: number): number {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function sanitizeGoal(raw: Record<string, unknown>): GoalSettings {
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 40) : '';
  return {
    enabled: raw.enabled === true,
    type: raw.type === 'boosts' ? 'boosts' : 'members',
    target: int(raw.target, 0, MAX_TARGET, 0),
    title: title || null,
    autoStep: int(raw.autoStep, 0, MAX_TARGET, 0),
    jubileeStep: int(raw.jubileeStep, 0, MAX_TARGET, 100),
    welcomeCardStyle: normStyle(raw.welcomeCardStyle),
    animated: raw.animated === true,
  };
}
