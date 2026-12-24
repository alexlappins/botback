import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ChannelType, MessageFlags, type TextChannel } from 'discord.js';
import { BooleanOption, Button, ChannelOption, ComponentParam, Context, IntegerOption, Options, StringOption, Subcommand, createCommandGroupDecorator } from 'necord';
import type { ButtonContext, SlashCommandContext } from 'necord';

import { MAX_MINUTES, MIN_MINUTES, PL, PollsService, cleanPoll } from './polls.service';

const eph = { flags: MessageFlags.Ephemeral } as const;

/** "30m" | "2h" | "3d" | "1w" → minutes, null when it is not a duration we take. */
export function pollMinutes(v: string): number | null {
  const m = /^(\d{1,5})\s*(m|min|h|d|w)$/.exec(v.trim().toLowerCase());
  if (!m) return null;
  const n = Number(m[1]) * { m: 1, min: 1, h: 60, d: 1440, w: 10_080 }[m[2] as 'm' | 'min' | 'h' | 'd' | 'w'];
  return n >= MIN_MINUTES && n <= MAX_MINUTES ? n : null;
}

class PollStartDto {
  @StringOption({ name: 'question', description: 'What do you want to ask?', required: true, max_length: 200 })
  question: string;
  @StringOption({ name: 'answer1', description: 'First answer', required: true, max_length: 80 })
  answer1: string;
  @StringOption({ name: 'answer2', description: 'Second answer', required: true, max_length: 80 })
  answer2: string;
  @StringOption({ name: 'answer3', description: 'One more answer', required: false, max_length: 80 })
  answer3?: string;
  @StringOption({ name: 'answer4', description: 'One more answer', required: false, max_length: 80 })
  answer4?: string;
  @StringOption({ name: 'answer5', description: 'One more answer', required: false, max_length: 80 })
  answer5?: string;
  @StringOption({ name: 'answer6', description: 'One more answer', required: false, max_length: 80 })
  answer6?: string;
  @StringOption({ name: 'answer7', description: 'One more answer', required: false, max_length: 80 })
  answer7?: string;
  @StringOption({ name: 'answer8', description: 'One more answer', required: false, max_length: 80 })
  answer8?: string;
  @StringOption({ name: 'answer9', description: 'One more answer', required: false, max_length: 80 })
  answer9?: string;
  @StringOption({ name: 'answer10', description: 'One more answer', required: false, max_length: 80 })
  answer10?: string;
  @StringOption({ name: 'duration', description: 'How long: 30m, 2h, 3d, 1w (default 1h)', required: false, max_length: 8 })
  duration?: string;
  @BooleanOption({ name: 'anonymous', description: "Don't show who voted", required: false })
  anonymous?: boolean;
  @BooleanOption({ name: 'multiple', description: 'Let people pick several answers', required: false })
  multiple?: boolean;
  @BooleanOption({ name: 'hide_results', description: 'Show the numbers only at the end', required: false })
  hideResults?: boolean;
  @ChannelOption({ name: 'channel', description: 'Where to post (default: here)', required: false, channel_types: [ChannelType.GuildText, ChannelType.GuildAnnouncement] })
  channel?: TextChannel;
}
class PollNumberDto {
  @IntegerOption({ name: 'number', description: 'Poll number from /poll list', required: true, min_value: 1 })
  number: number;
}

const PollGroup = createCommandGroupDecorator({ name: 'poll', description: 'Polls', dmPermission: false });

@PollGroup()
@Injectable()
export class PollsCommands {
  private readonly logger = new Logger(PollsCommands.name);
  constructor(private readonly polls: PollsService) {}

  @Button(`${PL}/v/:id/:n`)
  async onVote(@Context() [i]: ButtonContext, @ComponentParam('id') id: string, @ComponentParam('n') n: string) {
    if (!i.inCachedGuild()) return;
    await i.deferReply(eph);
    const text = await this.polls.vote(i.member, id, Number(n)).catch((e: Error) => {
      this.logger.warn(`vote ${id}: ${e.message}`);
      return 'Something went wrong, try again in a moment.';
    });
    return i.editReply({ content: text, allowedMentions: { parse: [] } });
  }

  /** Replies and returns null when this person may not run polls. */
  private async manager(i: SlashCommandContext[0]) {
    if (!i.inCachedGuild()) return null;
    if (await this.polls.isManager(i.member)) return i;
    await i.reply({ content: 'Only people who can manage this server, or a role picked in the dashboard, can do this.', ...eph });
    return null;
  }

  @Subcommand({ name: 'start', description: 'Start a poll' })
  async start(@Context() [i]: SlashCommandContext, @Options() d: PollStartDto) {
    const ok = await this.manager(i);
    if (!ok) return;
    const minutes = d.duration ? pollMinutes(d.duration) : 60;
    if (!minutes) return ok.reply({ content: 'Write the duration like 30m, 2h, 3d or 1w: from 5 minutes to 30 days.', ...eph });
    await ok.deferReply(eph);
    try {
      const poll = await this.polls.create(
        ok.guild,
        cleanPoll({
          question: d.question,
          options: [d.answer1, d.answer2, d.answer3, d.answer4, d.answer5, d.answer6, d.answer7, d.answer8, d.answer9, d.answer10],
          durationMin: minutes,
          channelId: d.channel?.id ?? ok.channelId,
          anonymous: d.anonymous,
          multiple: d.multiple,
          secret: d.hideResults,
        }),
      );
      return ok.editReply(`📊 Poll **#${poll.number}** is live in <#${poll.channelId}>. End it early: \`/poll end ${poll.number}\`.`);
    } catch (e) {
      if (!(e instanceof HttpException)) this.logger.warn(`/poll start: ${(e as Error).message}`);
      return ok.editReply(`❌ ${e instanceof HttpException ? e.message : 'Something went wrong, try again.'}`);
    }
  }

  @Subcommand({ name: 'end', description: 'End a poll now' })
  async end(@Context() [i]: SlashCommandContext, @Options() d: PollNumberDto) {
    const ok = await this.manager(i);
    if (!ok) return;
    await ok.deferReply(eph);
    const poll = await this.polls.polls.findOne({ where: { guildId: ok.guildId, number: d.number } });
    if (!poll) return ok.editReply(`Poll #${d.number} was not found.`);
    return ok.editReply((await this.polls.end(poll)) ? `📊 Poll #${poll.number} ended.` : `Poll #${poll.number} is already over.`);
  }

  @Subcommand({ name: 'list', description: 'Running polls' })
  async list(@Context() [i]: SlashCommandContext) {
    if (!i.inCachedGuild()) return;
    const live = await this.polls.polls.find({ where: { guildId: i.guildId, status: 'live' }, order: { number: 'DESC' }, take: 15 });
    const lines = live.map((p) => `**#${p.number}** ${p.question} · ends <t:${Math.floor(p.endsAt.getTime() / 1000)}:R> · https://discord.com/channels/${p.guildId}/${p.channelId}/${p.messageId}`);
    return i.reply({ content: (lines.join('\n') || 'No running polls.').slice(0, 1990), allowedMentions: { parse: [] }, ...eph });
  }
}
