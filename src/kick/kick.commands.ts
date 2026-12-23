import { Injectable } from '@nestjs/common';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, type GuildBasedChannel, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { Button, ChannelOption, ComponentParam, Context, Options, StringOption, Subcommand, createCommandGroupDecorator } from 'necord';
import type { ButtonContext, SlashCommandContext } from 'necord';
import { In } from 'typeorm';

import { compact, defuse } from '../tiktok/tiktok.util';
import { KICK_BELL, KickService } from './kick.service';
import { parseKick } from './kick.util';

const eph = { flags: MessageFlags.Ephemeral } as const;

class AddDto {
  @StringOption({ name: 'streamer', description: 'Kick link or name, for example kick.com/name', required: true, max_length: 200 })
  streamer: string;

  @ChannelOption({
    name: 'post_to',
    description: 'Discord channel for this streamer (default: the one from the dashboard)',
    required: false,
    channel_types: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
  })
  post_to?: GuildBasedChannel;
}
class RemoveDto {
  @StringOption({ name: 'streamer', description: 'Name from /kick-live list', required: true, max_length: 200 })
  streamer: string;
}

/** Not "/kick": that one removes a member from the server. */
const KickGroup = createCommandGroupDecorator({
  name: 'kick-live',
  description: 'Kick.com stream announcements',
  defaultMemberPermissions: PermissionFlagsBits.ManageGuild,
});

@KickGroup()
@Injectable()
export class KickCommands {
  constructor(private readonly kick: KickService) {}

  @Subcommand({ name: 'add', description: 'Announce the streams of a Kick channel' })
  async add(@Context() [i]: SlashCommandContext, @Options() dto: AddDto) {
    if (!i.guild) return i.reply({ content: 'Server only.', ...eph });
    await i.deferReply(eph);
    try {
      const { channel, live } = await this.kick.add(i.guild.id, dto.streamer, dto.post_to?.id ?? null);
      const to = dto.post_to?.id ?? (await this.kick.settings(i.guild.id)).channelId;
      return await i.editReply(
        `✅ Following **${defuse(channel.name)}**. ${to ? `Streams go to <#${to}>${live ? ', starting with the next one' : ''}.` : 'Now pick a Discord channel in the dashboard: Stream → Kick.'}`,
      );
    } catch (e) {
      return i.editReply(`❌ ${(e as Error).message}`);
    }
  }

  @Subcommand({ name: 'remove', description: 'Stop announcing a Kick channel' })
  async remove(@Context() [i]: SlashCommandContext, @Options() dto: RemoveDto) {
    if (!i.guild) return i.reply({ content: 'Server only.', ...eph });
    await i.deferReply(eph);
    const want = dto.streamer.trim().toLowerCase();
    const slug = parseKick(want);
    const hit = (await this.rows(i.guild.id)).find((r) => r.slug === slug || r.name.toLowerCase() === want);
    if (!hit) return i.editReply(`❌ **${defuse(dto.streamer.slice(0, 80))}** is not on the list. See /kick-live list.`);
    await this.kick.remove(i.guild.id, hit.linkId);
    return i.editReply(`🗑 Stopped following **${defuse(hit.name)}**.`);
  }

  @Subcommand({ name: 'list', description: 'Kick streamers of this server and who is live now' })
  async list(@Context() [i]: SlashCommandContext) {
    if (!i.guild) return i.reply({ content: 'Server only.', ...eph });
    await i.deferReply(eph);
    const rows = await this.rows(i.guild.id);
    if (!rows.length) return i.editReply('No Kick streamers yet. Add one with `/kick-live add`.');
    return i.editReply(
      rows
        .sort((a, b) => Number(Boolean(b.live)) - Number(Boolean(a.live)))
        .map(
          (r) =>
            `${r.live ? '🟢' : '⚫'} **${defuse(r.name)}**${r.live ? ` · ${compact(r.live.viewers)} watching${r.live.category ? ` · ${defuse(r.live.category)}` : ''} · <https://kick.com/${r.slug}>` : ''}${r.to ? ` → <#${r.to}>` : ''}`,
        )
        .join('\n')
        .slice(0, 1900),
    );
  }

  private async rows(guildId: string) {
    const links = await this.kick.guildLinks(guildId);
    const ids = links.map((l) => l.userId);
    const chans = ids.length ? await this.kick.channels.find({ where: { userId: In(ids) } }) : [];
    const live = ids.length ? (await this.kick.streams.find({ where: { userId: In(ids) } })).filter((v) => !v.endedAt) : [];
    return links.flatMap((l) => {
      const c = chans.find((x) => x.userId === l.userId);
      return c ? [{ linkId: l.id, slug: c.slug, name: c.name || c.slug, live: live.find((v) => v.userId === l.userId) ?? null, to: l.discordChannelId }] : [];
    });
  }

  /** 🔔 under a stream: works while it is live and after it ended. */
  @Button(`${KICK_BELL}/:id`)
  async bell(@Context() [i]: ButtonContext, @ComponentParam('id') id: string) {
    if (!i.inCachedGuild() || !/^\d{1,20}$/.test(id)) return;
    await i.deferUpdate();
    const r = await this.kick.toggleBell(i.guildId, id, i.user.id);
    if (!r) return i.followUp({ content: 'This server does not follow this streamer any more.', ...eph });
    const old = i.message.components[0]?.toJSON() as { components?: { url?: string; label?: string }[] } | undefined;
    const link = old?.components?.find((x) => x.url);
    const row = new ActionRowBuilder<ButtonBuilder>();
    if (link?.url)
      row.addComponents(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setURL(link.url)
          .setLabel(link.label ?? 'Watch on Kick'),
      );
    row.addComponents(this.kick.bellButton(id, r.count));
    await i.editReply({ components: [row] }).catch(() => null);
    return i.followUp({
      content: r.on
        ? `🔔 Done! I will mention you every time **${defuse(r.name)}** goes live on Kick. Press again to stop.`
        : `🔕 No more pings about **${defuse(r.name)}**.`,
      ...eph,
    });
  }
}
