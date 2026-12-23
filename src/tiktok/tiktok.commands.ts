import { Injectable } from '@nestjs/common';
import { AttachmentBuilder, PermissionFlagsBits } from 'discord.js';
import { Context, Options, StringOption, Subcommand, createCommandGroupDecorator } from 'necord';
import type { SlashCommandContext } from 'necord';

import { renderRecapCard } from './tiktok-cards';
import { TikTokService } from './tiktok.service';

class LiveDto {
  @StringOption({ name: 'title', description: 'What the stream is about', required: false, max_length: 150 })
  title?: string;

  @StringOption({ name: 'username', description: 'TikTok username, if it is not the one from the dashboard', required: false, max_length: 60 })
  username?: string;
}

const TikTokGroup = createCommandGroupDecorator({
  name: 'tiktok',
  description: 'TikTok: go live and weekly numbers',
  defaultMemberPermissions: PermissionFlagsBits.ManageGuild,
});

@TikTokGroup()
@Injectable()
export class TikTokCommands {
  constructor(private readonly tt: TikTokService) {}

  @Subcommand({ name: 'live', description: 'Tell the server that you are live on TikTok' })
  async live(@Context() [i]: SlashCommandContext, @Options() dto: LiveDto) {
    if (!i.guild) return i.reply({ content: 'Server only.', ephemeral: true });
    await i.deferReply({ ephemeral: true });
    try {
      const row = await this.tt.startLive(i.guild, i.user.id, dto);
      return await i.editReply(
        `🔴 Posted in <#${row.channelId}>. When you finish, use \`/tiktok end\`. If you forget, the post closes by itself <t:${Math.floor(row.endsAt.getTime() / 1000)}:R>.`,
      );
    } catch (e) {
      return i.editReply(`❌ ${(e as Error).message}`);
    }
  }

  @Subcommand({ name: 'end', description: 'Close the "live on TikTok" post' })
  async end(@Context() [i]: SlashCommandContext) {
    if (!i.guild) return i.reply({ content: 'Server only.', ephemeral: true });
    await i.deferReply({ ephemeral: true });
    const rows = await this.tt.activeLives(i.guild.id);
    if (!rows.length) return i.editReply('Nothing is marked as live right now.');
    // With several creators live, everyone closes their own post first.
    const mine = rows.filter((r) => r.startedBy === i.user.id);
    for (const r of mine.length ? mine : rows) await this.tt.endLive(r);
    return i.editReply('⚫ Done, the post now says the stream is over.');
  }

  @Subcommand({ name: 'week', description: 'The last 7 days on TikTok in one card' })
  async week(@Context() [i]: SlashCommandContext) {
    if (!i.guild) return i.reply({ content: 'Server only.', ephemeral: true });
    await i.deferReply();
    const [link] = await this.tt.guildLinks(i.guild.id);
    const acc = link ? await this.tt.accounts.findOne({ where: { openId: link.openId } }) : null;
    if (!acc) return i.editReply('No TikTok account is connected yet. Connect one in the dashboard: Stream → TikTok.');
    try {
      const png = await renderRecapCard(await this.tt.recapData(acc), await this.tt.style(i.guild.id));
      return await i.editReply({ files: [new AttachmentBuilder(png, { name: 'tiktok-week.png' })] });
    } catch {
      return i.editReply('TikTok did not answer. Try again in a few minutes.');
    }
  }
}
