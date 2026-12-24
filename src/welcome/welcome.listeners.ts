import { reportDelivery } from '../common/delivery-events';
import { SecurityBridge } from '../common/security-bridge.service';
import { Injectable, Logger } from '@nestjs/common';
import { Context, On } from 'necord';
import type { ContextOf } from 'necord';
import { AttachmentBuilder, ButtonStyle, TextChannel } from 'discord.js';

import { WelcomeService } from './welcome.service';
import { ImageRendererService } from './image-renderer.service';
import { BotPersonalizationService } from '../personalization/bot-personalization.service';
import { PremiumService } from '../premium/premium.service';
import { resolveVariables } from './variable-resolver';
import type { WelcomeTemplate } from './entities/welcome-template.entity';
import type { GoodbyeTemplate } from './entities/goodbye-template.entity';
import { GoalsService, isCustomWelcomeImage } from './goals.service';
import { isGif } from '../cards/ticket-animation';

@Injectable()
export class WelcomeListeners {
  private readonly logger = new Logger(WelcomeListeners.name);

  constructor(
    private readonly welcome: WelcomeService,
    private readonly renderer: ImageRendererService,
    private readonly premium: PremiumService,
    private readonly personalization: BotPersonalizationService,
    private readonly securityBridge: SecurityBridge,
    private readonly goals: GoalsService,
  ) {}

  /**
   * Ticket or the old configurable image? Free servers always had the stock
   * image, so they get the ticket; a Premium owner's own design is kept.
   */
  private async useTicket(guildId: string, variant: Parameters<typeof isCustomWelcomeImage>[0], premium: boolean): Promise<boolean> {
    const style = await this.goals
      .get(guildId)
      .then((g) => g.welcomeCardStyle)
      .catch(() => 'auto' as const);
    if (style === 'ticket') return true;
    if (style === 'classic') return false;
    return !premium || !isCustomWelcomeImage(variant);
  }

  @On('guildMemberAdd')
  async onMemberAdd(
    @Context() [member]: ContextOf<'guildMemberAdd'>,
  ): Promise<void> {
    try {
      // Security §2.2/§6.4: kicked-by-age-filter and quarantined members get no welcome.
      const verdict = await this.securityBridge.gateJoin(member).catch(() => 'allow' as const);
      if (verdict !== 'allow') return;

      const cfg = await this.welcome.getWelcome(member.guild.id);
      // Always record sighting even if welcome is disabled — so flipping the
      // feature on later still correctly identifies returns.
      const returning = await this.welcome.markSeenAndCheckReturning(
        member.guild.id,
        member.user.id,
      );

      if (!cfg.enabled) return;
      // Premium gate (TZ v2.1 §3/§4): free → single active variant, no
      // returning-member pool. Configs stay stored; gating happens at pick time.
      const premium = await this.premium.isPremium(member.guild.id);
      const variant = this.welcome.pickWelcomeVariant(cfg, { returning, premium });
      if (!variant) return;

      const resolved = resolveVariables(variant.text, {
        user: member.user,
        member,
        guild: member.guild,
      });
      const components = buildLinkButtons(variant.buttonsConfig);
      const files: AttachmentBuilder[] = [];
      if (variant.imageEnabled) {
        // premium=false → stock template + watermark (TZ v2.1 §5); custom
        // settings stay stored and re-apply automatically on renewal.
        let buf: Buffer | null = null;
        if (await this.useTicket(member.guild.id, variant, premium)) {
          // Any ticket failure falls back to the old image below.
          buf = await this.goals
            .renderWelcomeTicket(member, { returning, watermark: !premium })
            .catch((e: Error) => {
              this.logger.warn(`Welcome ticket failed, using classic image: ${e.message}`);
              return null;
            });
        }
        if (!buf) {
          buf = await this.renderer.render(
            variant,
            { user: member.user, member, guild: member.guild },
            { premium },
          );
        }
        if (buf) files.push(new AttachmentBuilder(buf, { name: isGif(buf) ? 'welcome.gif' : 'welcome.png' }));
      }
      const plain = attachmentFor(variant.attachmentUrl);
      if (plain) files.push(plain);
      const messageContent = pickContentByMode(variant.imageSendMode, resolved, files.length > 0);
      if (!messageContent && !files.length && !components.length) return;

      if (cfg.sendMode === 'dm') {
        await member
          .send({
            content: messageContent || undefined,
            components: components as never,
            files,
          })
          .catch((e) =>
            this.logger.warn(
              `Welcome DM to ${member.user.tag} failed: ${(e as Error).message}`,
            ),
          );
      } else {
        if (!cfg.channelId) return;
        const channel = member.guild.channels.cache.get(cfg.channelId);
        if (!channel?.isTextBased()) return;
        // Routed through personalization: custom identity on premium (TZ §8.2),
        // plain bot send otherwise/on any webhook failure.
        await this.personalization
          .sendBotMessage(member.guild, channel as TextChannel, {
            content: messageContent || undefined,
            components: components as never,
            files,
          })
          .catch((e) => {
            reportDelivery(member.guild.id, 'welcome', channel.id, e);
            this.logger.warn(
              `Welcome message in #${(channel as TextChannel).name} failed: ${(e as Error).message}`,
            );
          });
      }
    } catch (e) {
      this.logger.error(`guildMemberAdd handler crashed`, e as Error);
    }
  }

  @On('guildMemberRemove')
  async onMemberRemove(
    @Context() [member]: ContextOf<'guildMemberRemove'>,
  ): Promise<void> {
    try {
      const cfg = await this.welcome.getGoodbye(member.guild.id);
      if (!cfg.enabled || !cfg.channelId) return;
      // Goodbye is premium-only (TZ v2.1 §4). Config persists; it just stops
      // firing on free and resumes when the subscription is back.
      if (!(await this.premium.isPremium(member.guild.id))) return;

      const variant = this.welcome.pickGoodbyeVariant(cfg);
      if (!variant) return;

      const channel = member.guild.channels.cache.get(cfg.channelId);
      if (!channel?.isTextBased()) return;

      const resolved = resolveVariables(variant.text, {
        user: member.user,
        member: member.partial ? null : member,
        guild: member.guild,
      });
      const files: AttachmentBuilder[] = [];
      if (variant.imageEnabled) {
        let buf: Buffer | null = null;
        if (await this.useTicket(member.guild.id, variant, true)) {
          buf = await this.goals.renderGoodbyeTicket(member, member.user).catch((e: Error) => {
            this.logger.warn(`Goodbye ticket failed, using classic image: ${e.message}`);
            return null;
          });
        }
        if (!buf) {
          buf = await this.renderer.render(variant, {
            user: member.user,
            member: member.partial ? null : member,
            guild: member.guild,
          });
        }
        if (buf) files.push(new AttachmentBuilder(buf, { name: 'goodbye.png' }));
      }
      const plainGoodbye = attachmentFor(variant.attachmentUrl);
      if (plainGoodbye) files.push(plainGoodbye);
      const messageContent = pickContentByMode(variant.imageSendMode, resolved, files.length > 0);
      if (!messageContent && !files.length) return;
      await this.personalization
        .sendBotMessage(member.guild, channel as TextChannel, {
          content: messageContent || undefined,
          files,
        })
        .catch((e) => {
          reportDelivery(member.guild.id, 'goodbye', channel.id, e);
          this.logger.warn(
            `Goodbye message in #${(channel as TextChannel).name} failed: ${(e as Error).message}`,
          );
        });
    } catch (e) {
      this.logger.error(`guildMemberRemove handler crashed`, e as Error);
    }
  }
}

function buildLinkButtons(
  buttons: { label: string; url: string; emoji?: string | null }[] | null,
): unknown[] {
  if (!buttons || !buttons.length) return [];
  return [
    {
      type: 1,
      components: buttons.slice(0, 3).map((b) => ({
        type: 2,
        style: ButtonStyle.Link,
        label: b.label,
        url: b.url,
        ...(b.emoji ? { emoji: parseEmoji(b.emoji) } : {}),
      })),
    },
  ];
}

function parseEmoji(raw: string): { id?: string; name?: string; animated?: boolean } {
  const m = /^<(a?):([^:]+):(\d+)>$/.exec(raw.trim());
  if (m) return { animated: m[1] === 'a', name: m[2], id: m[3] };
  return { name: raw.trim() };
}

function pickContentByMode(
  mode: 'with_text' | 'before_text' | 'image_only' | undefined,
  text: string,
  hasImage: boolean,
): string {
  if (!hasImage) return text;
  if (mode === 'image_only') return '';
  return text;
}

export type { WelcomeTemplate, GoodbyeTemplate };

/**
 * Plain welcome image (ТЗ №2): attached as a file, keeping the original
 * extension so a GIF stays animated. Inside embed.image Discord would freeze it.
 */
function attachmentFor(url: string | null | undefined): AttachmentBuilder | null {
  if (!url) return null;
  const ext = /\.(gif|png|jpe?g|webp)$/i.exec(url.split('?')[0])?.[1]?.toLowerCase() ?? 'png';
  return new AttachmentBuilder(url, { name: `welcome.${ext}` });
}
