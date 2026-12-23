import { Injectable } from '@nestjs/common';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, type GuildBasedChannel, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { Button, ChannelOption, ComponentParam, Context, Options, StringOption, Subcommand, createCommandGroupDecorator } from 'necord';
import type { ButtonContext, SlashCommandContext } from 'necord';
import { In } from 'typeorm';

import { compact } from '../tiktok/tiktok.util';
import { YT_BELL, YouTubeService } from './youtube.service';

const eph = { flags: MessageFlags.Ephemeral } as const;

class AddDto {
  @StringOption({ name: 'channel', description: 'Link or @handle, for example @name', required: true, max_length: 200 })
  channel: string;

  @ChannelOption({
    name: 'post_to',
    description: 'Discord channel for this creator (default: the one from the dashboard)',
    required: false,
    channel_types: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
  })
  post_to?: GuildBasedChannel;
}
class RemoveDto {
  @StringOption({ name: 'channel', description: 'Name or @handle from /youtube list', required: true, max_length: 200 })
  channel: string;
}

const YouTubeGroup = createCommandGroupDecorator({
  name: 'youtube',
  description: 'YouTube videos and streams',
  defaultMemberPermissions: PermissionFlagsBits.ManageGuild,
});

@YouTubeGroup()
@Injectable()
export class YouTubeCommands {
  constructor(private readonly yt: YouTubeService) {}

  @Subcommand({ name: 'add', description: 'Follow a YouTube channel' })
  async add(@Context() [i]: SlashCommandContext, @Options() dto: AddDto) {
    if (!i.guild) return i.reply({ content: 'Server only.', ...eph });
    await i.deferReply(eph);
    try {
      const { channel } = await this.yt.add(i.guild.id, dto.channel, dto.post_to?.id ?? null);
      const to = dto.post_to?.id ?? (await this.yt.settings(i.guild.id)).channelId;
      return await i.editReply(
        `✅ Following **${channel.title}**. ${to ? `New videos and streams go to <#${to}>.` : 'Now pick a Discord channel in the dashboard: Stream → YouTube.'}`,
      );
    } catch (e) {
      return i.editReply(`❌ ${(e as Error).message}`);
    }
  }

  @Subcommand({ name: 'remove', description: 'Stop following a YouTube channel' })
  async remove(@Context() [i]: SlashCommandContext, @Options() dto: RemoveDto) {
    if (!i.guild) return i.reply({ content: 'Server only.', ...eph });
    await i.deferReply(eph);
    const want = dto.channel.trim().toLowerCase().replace(/^@/, '');
    const hit = (await this.rows(i.guild.id)).find((r) => r.title.toLowerCase() === want || r.handle.toLowerCase() === `@${want}`);
    if (!hit) return i.editReply(`❌ **${dto.channel.slice(0, 80)}** is not on the list. See /youtube list.`);
    await this.yt.remove(i.guild.id, hit.linkId);
    return i.editReply(`🗑 Stopped following **${hit.title}**.`);
  }

  @Subcommand({ name: 'list', description: 'YouTube channels this server follows' })
  async list(@Context() [i]: SlashCommandContext) {
    if (!i.guild) return i.reply({ content: 'Server only.', ...eph });
    await i.deferReply(eph);
    const rows = await this.rows(i.guild.id);
    if (!rows.length) return i.editReply('No YouTube channels yet. Add one with `/youtube add`.');
    return i.editReply(
      rows
        .map((r) => `• **${r.title}** ${r.handle}${r.subs === null ? '' : ` · ${compact(r.subs)} subscribers`}${r.to ? ` → <#${r.to}>` : ''}`)
        .join('\n')
        .slice(0, 1900),
    );
  }

  private async rows(guildId: string) {
    const links = await this.yt.guildLinks(guildId);
    const chans = links.length ? await this.yt.channels.find({ where: { channelId: In(links.map((l) => l.channelId)) } }) : [];
    return links.flatMap((l) => {
      const c = chans.find((x) => x.channelId === l.channelId);
      return c ? [{ linkId: l.id, title: c.title, handle: c.handle, subs: c.subscribers === null ? null : Number(c.subscribers), to: l.discordChannelId }] : [];
    });
  }

  /** 🔔 under a scheduled stream. */
  @Button(`${YT_BELL}/:id`)
  async bell(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    if (!i.inCachedGuild() || !/^[0-9a-f-]{36}$/i.test(id)) return;
    await i.deferUpdate();
    const r = await this.yt.toggleBell(id, i.guildId, i.user.id);
    if (!r) return i.followUp({ content: 'This stream has already started or was cancelled.', ...eph });
    // The interaction can edit the message whichever name the bot posts under.
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      this.yt.bellButton(id, r.count),
      new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(r.url).setLabel('Open on YouTube'),
    );
    await i.editReply({ components: [row] }).catch(() => null);
    return i.followUp({
      content: r.on
        ? `🔔 Done! I will mention you here when it starts${r.startsAt ? ` (<t:${Math.floor(r.startsAt.getTime() / 1000)}:R>)` : ''}. Press again to cancel.`
        : '🔕 Reminder removed.',
      ...eph,
    });
  }
}
