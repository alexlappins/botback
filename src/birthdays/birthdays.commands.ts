import { Injectable, Logger } from '@nestjs/common';
import { ActionRowBuilder, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import { Button, Context, IntegerOption, Modal, Options, Subcommand, createCommandGroupDecorator } from 'necord';
import type { ButtonContext, ModalContext, SlashCommandContext } from 'necord';

import { MONTHS, dateText, parseMonth } from './birthday-dates';
import { BD, BirthdaysService } from './birthdays.service';

const eph = { flags: MessageFlags.Ephemeral } as const;

class BirthdayDto {
  @IntegerOption({ name: 'day', description: 'Day of the month', required: true, min_value: 1, max_value: 31 })
  day: number;
  @IntegerOption({ name: 'month', description: 'Month', required: true, choices: MONTHS.map((name, i) => ({ name, value: i + 1 })) })
  month: number;
}

const BirthdayGroup = createCommandGroupDecorator({ name: 'birthday', description: 'Birthdays', dmPermission: false });

@BirthdayGroup()
@Injectable()
export class BirthdaysCommands {
  private readonly logger = new Logger(BirthdaysCommands.name);
  constructor(private readonly birthdays: BirthdaysService) {}

  private async store(guildId: string, userId: string, day: number, month: number): Promise<string> {
    return this.birthdays.setDate(guildId, userId, day, month).catch((e: Error) => {
      this.logger.warn(`set birthday: ${e.message}`);
      return 'Something went wrong, try again in a moment.';
    });
  }

  @Subcommand({ name: 'set', description: 'Tell the server your birthday (no year)' })
  async set(@Context() [i]: SlashCommandContext, @Options() d: BirthdayDto) {
    if (!i.inCachedGuild()) return;
    return i.reply({ content: await this.store(i.guildId, i.user.id, d.day, d.month), ...eph });
  }

  @Subcommand({ name: 'remove', description: 'Delete your birthday' })
  async remove(@Context() [i]: SlashCommandContext) {
    if (!i.inCachedGuild()) return;
    await i.deferReply(eph);
    return i.editReply((await this.birthdays.removeDate(i.guildId, i.user.id)) ? 'Your birthday is deleted.' : 'There is no birthday saved for you here.');
  }

  @Subcommand({ name: 'next', description: 'Upcoming birthdays' })
  async next(@Context() [i]: SlashCommandContext) {
    if (!i.inCachedGuild()) return;
    if (!(await this.birthdays.settings(i.guildId)).enabled) return i.reply({ content: 'Birthdays are turned off on this server.', ...eph });
    const rows = await this.birthdays.upcoming(i.guildId, 10);
    const lines = rows.map((r) => `**${dateText(r.day, r.month)}** · <@${r.userId}>${r.days === 0 ? ' · today 🎂' : ''}`);
    return i.reply({ content: lines.join('\n') || 'Nobody has added a birthday yet. Be the first: `/birthday set`', allowedMentions: { parse: [] }, ...eph });
  }

  @Button(`${BD}/add`)
  async onAdd(@Context() [i]: ButtonContext) {
    const field = (id: string, label: string, hint: string, max: number) =>
      new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId(id).setLabel(label).setPlaceholder(hint).setStyle(TextInputStyle.Short).setMinLength(1).setMaxLength(max).setRequired(true));
    return i.showModal(new ModalBuilder().setCustomId(`${BD}/save`).setTitle('My birthday').addComponents(field('day', 'Day', '24', 2), field('month', 'Month (number or name)', '12', 9)));
  }

  @Modal(`${BD}/save`)
  async onSave(@Context() [i]: ModalContext) {
    if (!i.inCachedGuild()) return;
    const day = Number(i.fields.getTextInputValue('day').trim());
    const month = parseMonth(i.fields.getTextInputValue('month'));
    return i.reply({ content: month ? await this.store(i.guildId, i.user.id, day, month) : 'Write the month as a number from 1 to 12 or in English, like December.', ...eph });
  }
}
