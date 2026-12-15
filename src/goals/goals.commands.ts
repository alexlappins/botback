import { Injectable, Logger } from '@nestjs/common';
import { AttachmentBuilder, PermissionFlagsBits } from 'discord.js';
import { Context, IntegerOption, On, Options, SlashCommand, StringOption } from 'necord';
import type { ContextOf, SlashCommandContext } from 'necord';

import { PremiumService } from '../premium/premium.service';
import { GoalsEngine } from './goals-engine.service';

class GoalDto {
  @StringOption({
    name: 'view',
    description: 'What to show',
    required: false,
    choices: [
      { name: 'Progress', value: 'progress' },
      { name: 'History', value: 'history' },
    ],
  })
  view?: string;

  @IntegerOption({ name: 'number', description: 'Which goal (1 = first)', required: false, min_value: 1, max_value: 5 })
  number?: number;
}

class GoalAddDto {
  @IntegerOption({ name: 'amount', description: 'How much to add (negative to subtract)', required: true, min_value: -1_000_000_000, max_value: 1_000_000_000 })
  amount: number;

  @IntegerOption({ name: 'number', description: 'Which manual goal, if there are several (1 = first)', required: false, min_value: 1, max_value: 5 })
  number?: number;
}

const PREMIUM_ONLY = 'Server goals are a Premium feature of Level UP.';

@Injectable()
export class GoalsCommands {
  private readonly logger = new Logger(GoalsCommands.name);

  constructor(
    private readonly engine: GoalsEngine,
    private readonly premium: PremiumService,
  ) {}

  @SlashCommand({ name: 'goal', description: 'Server goal progress' })
  async onGoal(@Context() [interaction]: SlashCommandContext, @Options() dto: GoalDto) {
    if (!interaction.guildId || !interaction.guild) {
      return interaction.reply({ content: 'Server only.', ephemeral: true });
    }
    if (!(await this.premium.isPremium(interaction.guildId))) {
      return interaction.reply({ content: PREMIUM_ONLY, ephemeral: true });
    }
    await interaction.deferReply();
    try {
      if (dto.view === 'history') {
        const png = await this.engine.historyCard(interaction.guild);
        return await interaction.editReply({ files: [new AttachmentBuilder(png, { name: 'goal-history.png' })] });
      }
      const goals = await this.engine.active(interaction.guildId);
      if (!goals.length) {
        return await interaction.editReply('This server has no active goal yet. An admin can add one in the dashboard.');
      }
      const goal = goals[Math.min(goals.length, dto.number ?? 1) - 1];
      const png = await this.engine.card(interaction.guild, goal);
      return await interaction.editReply({ files: [new AttachmentBuilder(png, { name: 'goal.png' })] });
    } catch (e) {
      this.logger.warn(`/goal failed in ${interaction.guildId}: ${(e as Error).message}`);
      return interaction.editReply('Could not draw the goal card right now.').catch(() => null);
    }
  }

  @SlashCommand({
    name: 'goaladd',
    description: 'Add to a manual server goal',
    defaultMemberPermissions: PermissionFlagsBits.ManageGuild,
  })
  async onGoalAdd(@Context() [interaction]: SlashCommandContext, @Options() dto: GoalAddDto) {
    if (!interaction.guildId || !interaction.guild) {
      return interaction.reply({ content: 'Server only.', ephemeral: true });
    }
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({ content: 'You need the Manage Server permission.', ephemeral: true });
    }
    if (!(await this.premium.isPremium(interaction.guildId))) {
      return interaction.reply({ content: PREMIUM_ONLY, ephemeral: true });
    }
    await interaction.deferReply({ ephemeral: true });
    try {
      const manual = (await this.engine.active(interaction.guildId)).filter((g) => g.type === 'manual');
      if (!manual.length) return await interaction.editReply('There is no manual goal on this server.');
      const goal = manual[Math.min(manual.length, dto.number ?? 1) - 1];
      const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
      const updated = await this.engine.addManual(interaction.guild, goal, dto.amount, member);
      return await interaction.editReply(`**${goal.name}**: ${updated.manualValue} / ${goal.target}`);
    } catch (e) {
      this.logger.warn(`/goaladd failed in ${interaction.guildId}: ${(e as Error).message}`);
      return interaction.editReply('Could not update the goal right now.').catch(() => null);
    }
  }

  /** "Members" goals are closed by the member who actually joined. Never blocks or breaks the join flow. */
  @On('guildMemberAdd')
  async onMemberAdd(@Context() [member]: ContextOf<'guildMemberAdd'>): Promise<void> {
    await this.engine.onMemberJoin(member).catch((e: Error) => this.logger.warn(`Goal join check: ${e.message}`));
  }
}
