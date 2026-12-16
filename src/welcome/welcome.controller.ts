import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Client, TextChannel, ButtonStyle, AttachmentBuilder } from 'discord.js';
import type { Guild } from 'discord.js';

import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import { GuildsService } from '../dashboard/guilds.service';

import { WelcomeService } from './welcome.service';
import type {
  WelcomeFormDto,
  GoodbyeFormDto,
  VariantImageFields,
} from './welcome.service';
import { resolveVariables, SUPPORTED_VARIABLES } from './variable-resolver';
import { ImageRendererService } from './image-renderer.service';
import { PremiumService } from '../premium/premium.service';
import type { ImageTextBlock } from './image-config.types';
import { GoalsService, isCustomWelcomeImage } from './goals.service';
import { isGif } from '../cards/ticket-animation';

interface PreviewImageBody extends VariantImageFields {
  sampleText?: string;
}

@Controller('api/guilds/:guildId')
@UseGuards(SessionGuard, CustomerGuard)
export class WelcomeController {
  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly welcome: WelcomeService,
    private readonly renderer: ImageRendererService,
    private readonly guilds: GuildsService,
    private readonly premium: PremiumService,
    private readonly goals: GoalsService,
  ) {}

  /**
   * The picture a test message carries: the same choice a real join makes
   * (ticket or the owner's own image), drawn through the side-effect-free
   * preview path so a test never claims a goal or counts a return.
   * Null = let the caller fall back to the classic image.
   */
  private async testTicket(
    guild: Guild,
    variant: Parameters<typeof isCustomWelcomeImage>[0],
    who: { username: string; avatarUrl: string | null },
    state: 'normal' | 'back' | 'bye',
  ): Promise<Buffer | null> {
    try {
      const goal = await this.goals.get(guild.id);
      const premium = state === 'bye' ? true : await this.premium.isPremium(guild.id);
      const ticket =
        goal.welcomeCardStyle === 'ticket' ||
        (goal.welcomeCardStyle !== 'classic' && (!premium || !isCustomWelcomeImage(variant)));
      if (!ticket) return null;
      return await this.goals.renderPreview(guild.id, goal, {
        state,
        serverName: guild.name,
        memberCount: Math.max(1, guild.memberCount ?? 1),
        boosts: guild.premiumSubscriptionCount ?? 0,
        username: who.username,
        avatarUrl: who.avatarUrl,
      });
    } catch {
      return null;
    }
  }

  private async ensureAccess(guildId: string, req: Request): Promise<void> {
    const user = (req as Request & { user: SessionUser }).user;
    const list = await this.guilds.getUserGuilds(user.accessToken, user.refreshToken);
    if (!list.some((g) => g.id === guildId)) {
      throw new UnauthorizedException('No access to this guild');
    }
  }

  // ── Welcome ────────────────────────────────────────────

  @Get('welcome')
  async getWelcome(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.ensureAccess(guildId, req);
    const cfg = await this.welcome.getWelcome(guildId);
    return { ...cfg, variables: SUPPORTED_VARIABLES };
  }

  @Put('welcome')
  async updateWelcome(
    @Param('guildId') guildId: string,
    @Body() body: WelcomeFormDto,
    @Req() req: Request,
  ) {
    await this.ensureAccess(guildId, req);
    // Premium gates (TZ v2.1 §3/§4). Existing stored variants are untouched —
    // we only refuse NEW premium-shaped saves from free guilds:
    //   * >1 new-member variant (free = single variant)
    //   * any returning-member variants / enabling the returning pool
    if (!(await this.premium.isPremium(guildId))) {
      if (body.variants !== undefined) {
        const newMember = body.variants.filter((v) => v.role !== 'returning_member');
        const returning = body.variants.filter((v) => v.role === 'returning_member');
        if (newMember.length > 1) {
          throw new BadRequestException({
            message: 'Multiple welcome variants are a Premium feature.',
            reason: 'premium_required',
          });
        }
        if (returning.length > 0) {
          throw new BadRequestException({
            message: 'Returning-member messages are a Premium feature.',
            reason: 'premium_required',
          });
        }
      }
      if (body.returningMemberEnabled === true) {
        throw new BadRequestException({
          message: 'Returning-member messages are a Premium feature.',
          reason: 'premium_required',
        });
      }
    }
    return this.welcome.updateWelcome(guildId, body);
  }

  @Post('welcome/test')
  async testWelcome(
    @Param('guildId') guildId: string,
    @Body() body: { variantId?: string; returning?: boolean },
    @Req() req: Request,
  ) {
    await this.ensureAccess(guildId, req);
    const user = (req as Request & { user: SessionUser }).user;
    const cfg = await this.welcome.getWelcome(guildId);

    const guild =
      this.client.guilds.cache.get(guildId) ??
      (await this.client.guilds.fetch(guildId).catch(() => null));
    if (!guild) throw new NotFoundException('Guild not found');

    const member =
      guild.members.cache.get(user.id) ??
      (await guild.members.fetch(user.id).catch(() => null));
    if (!member) {
      throw new BadRequestException('You must be a member of the guild to test');
    }

    let variant = body?.variantId
      ? cfg.templates.find((t) => t.id === body.variantId)
      : null;
    if (!variant) {
      variant = this.welcome.pickWelcomeVariant(cfg, { returning: !!body?.returning }) ?? null;
    }
    if (!variant) throw new BadRequestException('No welcome variants configured');

    const resolved = resolveVariables(variant.text, {
      user: member.user,
      member,
      guild,
    });
    const components = buildLinkButtons(variant.buttonsConfig);
    const files: AttachmentBuilder[] = [];
    if (variant.imageEnabled) {
      const buf =
        (await this.testTicket(
          guild,
          variant,
          { username: member.user.username, avatarUrl: member.user.displayAvatarURL({ extension: 'png', size: 256 }) },
          variant.role === 'returning_member' ? 'back' : 'normal',
        )) ??
        (await this.renderer.render(variant, {
          user: member.user,
          member,
          guild,
        }));
      if (buf) files.push(new AttachmentBuilder(buf, { name: isGif(buf) ? 'welcome.gif' : 'welcome.png' }));
    }
    if (variant.attachmentUrl) {
      const ext = /\.(gif|png|jpe?g|webp)$/i.exec(variant.attachmentUrl.split('?')[0])?.[1]?.toLowerCase() ?? 'png';
      files.push(new AttachmentBuilder(variant.attachmentUrl, { name: `welcome.${ext}` }));
    }
    const messageContent = pickContentByMode(variant.imageSendMode, resolved, files.length > 0);

    if (cfg.sendMode === 'dm') {
      try {
        await member.send({
          content: messageContent || undefined,
          components: components as never,
          files,
        });
      } catch (e) {
        throw new BadRequestException(
          `Failed to send DM: ${(e as Error).message}. The user may have DMs disabled.`,
        );
      }
    } else {
      if (!cfg.channelId) throw new BadRequestException('Welcome channel not selected');
      const channel = guild.channels.cache.get(cfg.channelId);
      if (!channel?.isTextBased()) {
        throw new BadRequestException('Configured channel is not a text channel');
      }
      await (channel as TextChannel).send({
        content: messageContent || undefined,
        components: components as never,
        files,
      });
    }
    return { ok: true, sent: resolved, withImage: files.length > 0 };
  }

  @Post('welcome/preview-image')
  @Header('Content-Type', 'image/png')
  @Header('Cache-Control', 'no-store')
  async previewWelcomeImage(
    @Param('guildId') guildId: string,
    @Body() body: PreviewImageBody,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.ensureAccess(guildId, req);
    await this.renderPreviewInto(guildId, body, req, res);
  }

  // ── Goodbye ────────────────────────────────────────────

  @Get('goodbye')
  async getGoodbye(@Param('guildId') guildId: string, @Req() req: Request) {
    await this.ensureAccess(guildId, req);
    const cfg = await this.welcome.getGoodbye(guildId);
    return { ...cfg, variables: SUPPORTED_VARIABLES };
  }

  @Put('goodbye')
  async updateGoodbye(
    @Param('guildId') guildId: string,
    @Body() body: GoodbyeFormDto,
    @Req() req: Request,
  ) {
    await this.ensureAccess(guildId, req);
    // Goodbye is premium-only (TZ v2.1 §4). Existing config is preserved;
    // free guilds just can't edit/enable it. Runtime firing is gated in the
    // listener, so an expired sub silently stops sending without data loss.
    if (!(await this.premium.isPremium(guildId))) {
      throw new BadRequestException({
        message: 'Goodbye messages are a Premium feature.',
        reason: 'premium_required',
      });
    }
    return this.welcome.updateGoodbye(guildId, body);
  }

  @Post('goodbye/test')
  async testGoodbye(
    @Param('guildId') guildId: string,
    @Body() body: { variantId?: string },
    @Req() req: Request,
  ) {
    await this.ensureAccess(guildId, req);
    const user = (req as Request & { user: SessionUser }).user;
    const cfg = await this.welcome.getGoodbye(guildId);

    const guild =
      this.client.guilds.cache.get(guildId) ??
      (await this.client.guilds.fetch(guildId).catch(() => null));
    if (!guild) throw new NotFoundException('Guild not found');
    if (!cfg.channelId) throw new BadRequestException('Goodbye channel not selected');
    const channel = guild.channels.cache.get(cfg.channelId);
    if (!channel?.isTextBased()) {
      throw new BadRequestException('Configured channel is not a text channel');
    }

    const member =
      guild.members.cache.get(user.id) ??
      (await guild.members.fetch(user.id).catch(() => null));
    const userObj = member?.user ?? (await this.client.users.fetch(user.id));

    let variant = body?.variantId
      ? cfg.templates.find((t) => t.id === body.variantId)
      : null;
    if (!variant) variant = this.welcome.pickGoodbyeVariant(cfg) ?? null;
    if (!variant) throw new BadRequestException('No goodbye variants configured');

    const resolved = resolveVariables(variant.text, { user: userObj, member, guild });
    const files: AttachmentBuilder[] = [];
    if (variant.imageEnabled) {
      const buf =
        (await this.testTicket(
          guild,
          variant,
          { username: userObj.username, avatarUrl: userObj.displayAvatarURL({ extension: 'png', size: 256 }) },
          'bye',
        )) ?? (await this.renderer.render(variant, { user: userObj, member, guild }));
      if (buf) files.push(new AttachmentBuilder(buf, { name: 'goodbye.png' }));
    }
    if (variant.attachmentUrl) {
      const ext = /\.(gif|png|jpe?g|webp)$/i.exec(variant.attachmentUrl.split('?')[0])?.[1]?.toLowerCase() ?? 'png';
      files.push(new AttachmentBuilder(variant.attachmentUrl, { name: `welcome.${ext}` }));
    }
    const messageContent = pickContentByMode(variant.imageSendMode, resolved, files.length > 0);

    await (channel as TextChannel).send({ content: messageContent || undefined, files });
    return { ok: true, sent: resolved, withImage: files.length > 0 };
  }

  @Post('goodbye/preview-image')
  @Header('Content-Type', 'image/png')
  @Header('Cache-Control', 'no-store')
  async previewGoodbyeImage(
    @Param('guildId') guildId: string,
    @Body() body: PreviewImageBody,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.ensureAccess(guildId, req);
    await this.renderPreviewInto(guildId, body, req, res);
  }

  // ── Shared preview renderer ────────────────────────────

  private async renderPreviewInto(
    guildId: string,
    body: PreviewImageBody,
    req: Request,
    res: Response,
  ): Promise<void> {
    const user = (req as Request & { user: SessionUser }).user;
    const guild =
      this.client.guilds.cache.get(guildId) ??
      (await this.client.guilds.fetch(guildId).catch(() => null));
    if (!guild) throw new NotFoundException('Guild not found');

    const member =
      guild.members.cache.get(user.id) ??
      (await guild.members.fetch(user.id).catch(() => null));

    const buf = await this.renderer.render(
      {
        backgroundImageUrl: body.backgroundImageUrl ?? null,
        backgroundFill: body.backgroundFill ?? null,
        avatarConfig: body.avatarConfig ?? null,
        usernameConfig: body.usernameConfig ?? null,
        imageTextConfig: applySampleTextOverride(body.imageTextConfig ?? null, body.sampleText),
      },
      {
        user: member?.user ?? (await this.client.users.fetch(user.id)),
        member,
        guild,
      },
    );
    if (!buf) throw new BadRequestException('Failed to render preview');
    res.end(buf);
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

function applySampleTextOverride(
  text: ImageTextBlock | null,
  sample?: string,
): ImageTextBlock | null {
  if (!text || !sample) return text;
  return { ...text, text: sample };
}
