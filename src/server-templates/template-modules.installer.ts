import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ChannelType, type Guild } from 'discord.js';

import { CustomCommandsService } from '../custom-commands/custom-commands.service';
import { CC_PRESETS, presetToRow, resp } from '../custom-commands/custom-commands.presets';
import { DEFAULT_ACTION, DEFAULT_COND } from '../custom-commands/entities/custom-command.entities';
import { DEFAULT_REQ } from '../giveaways/entities/giveaway.entities';
import { GiveawaysService } from '../giveaways/giveaways.service';
import { GoalsEngine, MAX_ACTIVE_GOALS } from '../goals/goals-engine.service';
import { AUTOMOD_DEFAULTS, WORD_PRESETS } from '../moderation/moderation.defaults';
import { ModerationService } from '../moderation/moderation.service';
import type { AutomodRule, AutomodRuleKey } from '../moderation/entities/moderation.entities';
import { TicketsService } from '../tickets/tickets.service';
import type { TemplateModules } from './template-modules';

export interface ModulesReport {
  /** One line per module that was set up. */
  installed: { module: string; text: string }[];
  /** Modules left as they were because the server already had them. */
  kept: string[];
  warnings: string[];
}

/**
 * Sets up our bot modules on the buyer's server after the template is installed.
 * Every module runs on its own: one failing never stops the others.
 * A module the server already uses is never overwritten (custom commands only add what is missing).
 */
@Injectable()
export class TemplateModulesInstaller {
  private readonly logger = new Logger(TemplateModulesInstaller.name);

  constructor(private readonly moduleRef: ModuleRef) {}

  /** Resolved lazily: these modules don't need to import the template module (and the other way round). */
  private get<T>(cls: new (...args: never[]) => T): T | null {
    try {
      return this.moduleRef.get(cls, { strict: false });
    } catch {
      return null;
    }
  }

  async install(guild: Guild, modules: TemplateModules | null | undefined): Promise<ModulesReport> {
    const report: ModulesReport = { installed: [], kept: [], warnings: [] };
    if (!modules) return report;
    await guild.channels.fetch().catch(() => null);
    await guild.roles.fetch().catch(() => null);
    const channelId = (name: string | null | undefined): string | null => {
      if (!name) return null;
      return guild.channels.cache.find((c) => c.type === ChannelType.GuildText && c.name === name)?.id ?? null;
    };
    const roleIds = (list: (string | null | undefined)[], module: string): string[] => {
      const out: string[] = [];
      for (const n of list) {
        if (!n) continue;
        const r = guild.roles.cache.find((x) => x.name === n && !x.managed);
        if (r) out.push(r.id);
        else report.warnings.push(`${module}: role "${n}" not found on the server`);
      }
      return [...new Set(out)];
    };
    const needChannel = (name: string | null | undefined, module: string): string | null => {
      const id = channelId(name);
      if (name && !id) report.warnings.push(`${module}: channel "${name}" not found on the server`);
      return id;
    };
    const step = async (module: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (e) {
        report.warnings.push(`${module} failed: ${(e as Error).message}`);
        this.logger.warn(`template modules ${guild.id} ${module}: ${(e as Error).message}`);
      }
    };

    // ── moderation ──
    const m = modules.moderation;
    if (m?.enabled)
      await step('Moderation', async () => {
        const svc = this.get(ModerationService);
        if (!svc) throw new Error('module not available');
        const cur = await svc.getSettings(guild.id);
        if (cur.enabled) return void report.kept.push('Moderation');
        const automod: Partial<Record<AutomodRuleKey, AutomodRule>> = {};
        for (const [k, def] of Object.entries(AUTOMOD_DEFAULTS) as [AutomodRuleKey, AutomodRule][]) {
          const on = m.automod.includes(k);
          automod[k] = { ...def, on, opts: k === 'words' && on ? { ...def.opts, words: WORD_PRESETS.en } : def.opts };
        }
        const modRoles = roleIds(m.modRoleNames, 'Moderation');
        const adminRoles = roleIds(m.adminRoleNames, 'Moderation');
        const reports = needChannel(m.reportsChannelName, 'Moderation');
        await svc.updateSettings(guild.id, {
          enabled: true,
          logChannelId: needChannel(m.logChannelName, 'Moderation'),
          modRoleIds: modRoles,
          adminRoleIds: adminRoles,
          automod,
          exemptRoleIds: [...new Set([...modRoles, ...adminRoles])],
          reportsEnabled: !!reports,
          reportsChannelId: reports,
          appealsEnabled: !!reports,
          appealsChannelId: reports,
        });
        report.installed.push({ module: 'moderation', text: `Moderation on · ${m.automod.length} automod rules` });
      });

    // ── tickets ──
    const t = modules.tickets;
    if (t?.enabled)
      await step('Tickets', async () => {
        const svc = this.get(TicketsService);
        if (!svc) throw new Error('module not available');
        const cur = await svc.getSettings(guild.id);
        const have = await svc.categories(guild.id);
        if (cur.enabled || have.length) return void report.kept.push('Tickets');
        const panel = needChannel(t.panelChannelName, 'Tickets');
        if (!panel) throw new Error('the panel channel is missing, so tickets were not set up');
        const staff = roleIds(t.staffRoleNames, 'Tickets');
        await svc.updateSettings(guild.id, {
          enabled: true,
          logChannelId: needChannel(t.logChannelName, 'Tickets'),
          panelTitle: t.panelTitle,
          panelText: t.panelText,
          panelColor: t.panelColor,
          panelStyle: t.panelStyle,
          autoClose: t.autoClose,
        });
        await svc.catRepo.save(
          t.categories.map((c, position) =>
            svc.catRepo.create({
              guildId: guild.id,
              position,
              emoji: c.emoji,
              name: c.name,
              description: c.description,
              staffRoleIds: staff,
              mode: t.mode,
              parentId: null,
              threadChannelId: t.mode === 'thread' ? panel : null,
              naming: 'ticket-{number}',
              welcome: c.welcome || 'Hi {user}! Thanks for reaching out — describe what you need and the team will reply soon.',
              questions: c.questions,
              isApplication: false,
              approveRoleId: null,
            }),
          ),
        );
        const pub = await svc.publishPanel(guild, panel);
        if (!pub.ok) report.warnings.push(`Tickets: the panel was not posted (${pub.error ?? 'unknown error'}) — post it from the Tickets page.`);
        report.installed.push({ module: 'tickets', text: `Tickets on · ${t.categories.length} topics${pub.ok ? ' · panel posted' : ''}` });
      });

    // ── giveaways ──
    const g = modules.giveaways;
    if (g?.enabled)
      await step('Giveaways', async () => {
        const svc = this.get(GiveawaysService);
        if (!svc) throw new Error('module not available');
        const cur = await svc.getSettings(guild.id);
        if (cur.enabled) return void report.kept.push('Giveaways');
        await svc.updateSettings(guild.id, {
          enabled: true,
          logChannelId: needChannel(g.logChannelName, 'Giveaways'),
          managerRoleIds: roleIds(g.managerRoleNames, 'Giveaways'),
        });
        let extra = '';
        if (g.streamTemplate) {
          const ch = needChannel(g.channelName, 'Giveaways');
          const [ping] = roleIds([g.pingRoleName], 'Giveaways');
          await svc.tplRepo.save(
            svc.tplRepo.create({
              guildId: guild.id,
              name: 'Stream giveaway',
              trigger: 'stream',
              weekday: 0,
              time: '18:00',
              tz: 'UTC',
              goalName: null,
              active: false, // the owner switches it on
              lastRunAt: new Date(),
              draft: {
                prize: g.streamPrize,
                description: '',
                imageUrl: null,
                color: cur.defaultColor || '#ffda78',
                winnerCount: 1,
                durationMin: 720,
                channelId: ch,
                pingRoleId: ping ?? null,
                req: { ...DEFAULT_REQ },
                bonus: [],
                levelBonus: false,
                claim: false,
                claimHours: 24,
                codes: [],
                endWithStream: true,
              },
            }),
          );
          extra = ' · stream giveaway template (off)';
        }
        report.installed.push({ module: 'giveaways', text: `Giveaways on${extra}` });
      });

    // ── custom commands (adds what is missing, never replaces) ──
    const c = modules.customCommands;
    if (c?.enabled)
      await step('Custom commands', async () => {
        const svc = this.get(CustomCommandsService);
        if (!svc) throw new Error('module not available');
        const cur = await svc.getSettings(guild.id);
        if (!cur.enabled) await svc.updateSettings(guild.id, { enabled: true, prefix: c.prefix });
        const existing = await svc.cmdRepo.find({ where: { guildId: guild.id } });
        const taken = new Set(existing.flatMap((x) => [x.name, ...x.aliases]));
        const reserved = svc.reservedNames();
        let slash = existing.filter((x) => x.slash).length;
        const rows = [
          ...c.packs.flatMap((k) => (CC_PRESETS[k] ?? []).map(presetToRow)),
          ...c.commands.map((x) => ({
            name: x.name,
            aliases: [] as string[],
            description: x.description,
            enabled: true,
            slash: true,
            prefix: true,
            responses: [resp(x.text, { type: x.title ? 'embed' : 'text', title: x.title, color: x.color })],
            buttons: [],
            where: 'channel' as const,
            action: { ...DEFAULT_ACTION },
            cond: { ...DEFAULT_COND },
            cooldownUser: x.cooldownUser,
            cooldownServer: 0,
          })),
        ];
        let added = 0;
        const skipped: string[] = [];
        for (const row of rows) {
          if (taken.has(row.name) || reserved.has(row.name) || existing.length + added >= 250) {
            skipped.push(row.name);
            continue;
          }
          if (row.slash && slash >= 100) row.slash = false;
          if (!row.slash && !row.prefix) row.prefix = true;
          row.aliases = row.aliases.filter((a) => !taken.has(a) && !reserved.has(a));
          await svc.cmdRepo.save(svc.cmdRepo.create({ ...row, guildId: guild.id }));
          for (const n of [row.name, ...row.aliases]) taken.add(n);
          if (row.slash) slash += 1;
          added += 1;
        }
        const ars = await svc.arRepo.find({ where: { guildId: guild.id } });
        let arAdded = 0;
        for (const a of c.autoresponses) {
          if (ars.some((x) => x.trigger.toLowerCase() === a.trigger.toLowerCase()) || ars.length + arAdded >= 100) continue;
          await svc.arRepo.save(svc.arRepo.create({ ...a, guildId: guild.id, channelIds: [], cooldown: 60, ignoreStaff: true, enabled: true }));
          arAdded += 1;
        }
        svc.invalidate(guild.id);
        const sync = await svc.syncGuild(guild.id);
        if (!sync.ok) report.warnings.push(`Custom commands: ${sync.error}`);
        if (skipped.length) report.warnings.push(`Custom commands skipped (name already used): ${skipped.join(', ')}`);
        report.installed.push({ module: 'customCommands', text: `Custom commands · ${added} commands · ${arAdded} autoresponses` });
      });

    // ── first goal ──
    const goal = modules.goal;
    if (goal?.enabled)
      await step('Goal', async () => {
        const engine = this.get(GoalsEngine);
        if (!engine) throw new Error('module not available');
        const active = await engine.active(guild.id);
        if (active.some((x) => x.name === goal.name)) return void report.kept.push('Goal');
        if (active.length >= MAX_ACTIVE_GOALS) return void report.kept.push('Goal');
        await engine.create(guild, {
          type: goal.type,
          name: goal.name,
          target: goal.target,
          channelId: needChannel(goal.channelName, 'Goal'),
          rewardMultiplier: goal.rewardMultiplier,
          rewardDays: goal.rewardDays,
          // Templates stay free-only (Mike, 22.12.2026): the board and 50%/90% announcements are Premium.
          boardEnabled: false,
          announceMilestones: false,
          announceReached: true,
          afterReach: 'finish',
        });
        report.installed.push({ module: 'goal', text: `Goal "${goal.name}" · ${goal.target}` });
      });

    return report;
  }
}
