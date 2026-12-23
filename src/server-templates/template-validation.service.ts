import { Injectable } from '@nestjs/common';

import type { ServerTemplate } from './entities/server-template.entity';
import { moduleRefs, premiumInModules } from './template-modules';

export interface ValidationIssue {
  severity: 'error' | 'warning';
  /** Where to jump in the editor: category / channel / role / message / welcome. */
  target: string;
  targetId: string | null;
  targetName: string | null;
  message: string;
}

/** Placeholders the renderer understands; anything else is a typo. */
const KNOWN_VARIABLES = new Set([
  'user', 'username', 'mention', 'server', 'guild', 'membercount', 'member_count',
  'level', 'oldlevel', 'newlevel', 'tier', 'rules', 'owner', 'date', 'count',
]);

const VARIABLE_RE = /\{([a-z_]+)\}/gi;
const IMAGE_URL_RE = /^https?:\/\//i;

/**
 * Pre-publish checks (ТЗ этап 4). Errors block publishing, warnings do not —
 * an empty category is fatal for the buyer's server, an unused role is merely
 * sloppy, and treating them the same trains people to ignore the list.
 */
@Injectable()
export class TemplateValidationService {
  validate(template: ServerTemplate): { ok: boolean; issues: ValidationIssue[] } {
    const issues: ValidationIssue[] = [];
    const channels = template.channels ?? [];
    const categories = template.categories ?? [];
    const roles = template.roles ?? [];
    const messages = template.messages ?? [];

    const channelNames = new Set(channels.map((c) => c.name));
    const roleNames = new Set(roles.map((r) => r.name));

    // Categories with nothing in them ship as empty boxes on the buyer's server.
    for (const category of categories) {
      const count = channels.filter((c) => c.categoryName === category.name).length;
      if (count === 0) {
        issues.push({
          severity: 'error',
          target: 'category',
          targetId: category.id,
          targetName: category.name,
          message: 'Category has no channels',
        });
      }
    }

    // A channel pointing at a category that does not exist ends up at the root.
    const categoryNames = new Set(categories.map((c) => c.name));
    for (const channel of channels) {
      if (channel.categoryName && !categoryNames.has(channel.categoryName)) {
        issues.push({
          severity: 'error',
          target: 'channel',
          targetId: channel.id,
          targetName: channel.name,
          message: `Category "${channel.categoryName}" does not exist in this template`,
        });
      }
      for (const overwrite of channel.permissionOverwrites ?? []) {
        if (!roleNames.has(overwrite.roleName) && overwrite.roleName !== '@everyone') {
          issues.push({
            severity: 'error',
            target: 'channel',
            targetId: channel.id,
            targetName: channel.name,
            message: `Permission overwrite references unknown role "${overwrite.roleName}"`,
          });
        }
      }
    }

    for (const role of roles) {
      if (!role.permissions || role.permissions === '0') {
        issues.push({
          severity: 'warning',
          target: 'role',
          targetId: role.id,
          targetName: role.name,
          message: 'Role has no permissions',
        });
      }
    }

    // Messages must land in a channel this template actually creates.
    for (const message of messages) {
      if (!channelNames.has(message.channelName)) {
        issues.push({
          severity: 'error',
          target: 'message',
          targetId: message.id,
          targetName: message.channelName,
          message: `Message targets channel "${message.channelName}" which is not in the template`,
        });
      }
      issues.push(...this.checkVariables(message.content ?? '', 'message', message.id, message.channelName));
      issues.push(
        ...this.checkVariables(
          JSON.stringify(message.embedJson ?? ''),
          'message',
          message.id,
          message.channelName,
        ),
      );
    }

    for (const variant of template.welcomeVariants ?? []) {
      issues.push(...this.checkVariables(variant.text ?? '', 'welcome', variant.id, 'Welcome'));
      if (variant.imageEnabled && variant.backgroundImageUrl && !IMAGE_URL_RE.test(variant.backgroundImageUrl)) {
        issues.push({
          severity: 'error',
          target: 'welcome',
          targetId: variant.id,
          targetName: 'Welcome',
          message: 'Welcome image URL is not a valid http(s) address',
        });
      }
    }

    for (const emoji of template.emojis ?? []) {
      if (!IMAGE_URL_RE.test(emoji.imageUrl ?? '')) {
        issues.push({
          severity: 'error',
          target: 'emoji',
          targetId: emoji.id,
          targetName: emoji.name,
          message: 'Emoji image URL is not a valid http(s) address',
        });
      }
    }

    // Reaction roles bind by name before deploy — both sides must exist.
    for (const rr of template.reactionRoles ?? []) {
      if (!roleNames.has(rr.roleName)) {
        issues.push({
          severity: 'error',
          target: 'reactionRole',
          targetId: rr.id,
          targetName: rr.roleName,
          message: `Reaction role "${rr.roleName}" is not defined in this template`,
        });
      }
      if (!channelNames.has(rr.channelName)) {
        issues.push({
          severity: 'error',
          target: 'reactionRole',
          targetId: rr.id,
          targetName: rr.channelName,
          message: `Reaction role targets missing channel "${rr.channelName}"`,
        });
      }
    }

    // Modules point to channels and roles by name; a renamed channel silently turns a module off on the buyer's server.
    // Warning only: names can also come from the Discord skeleton (discord.new), which is not listed here.
    const refs = moduleRefs(template.modules ?? null);
    const MODULE_LABEL: Record<string, string> = { moderation: 'Moderation', tickets: 'Tickets', giveaways: 'Giveaways', goal: 'First goal' };
    if (channels.length) {
      for (const r of refs.channels) {
        if (!channelNames.has(r.name)) {
          issues.push({ severity: 'warning', target: 'modules', targetId: r.module, targetName: r.name, message: `${MODULE_LABEL[r.module] ?? r.module}: channel "${r.name}" is not in the template` });
        }
      }
    }
    if (roles.length) {
      for (const r of refs.roles) {
        if (!roleNames.has(r.name)) {
          issues.push({ severity: 'warning', target: 'modules', targetId: r.module, targetName: r.name, message: `${MODULE_LABEL[r.module] ?? r.module}: role "${r.name}" is not in the template` });
        }
      }
    }

    for (const message of premiumInModules(template.modules ?? null)) {
      issues.push({ severity: 'warning', target: 'modules', targetId: 'premium', targetName: null, message });
    }

    if (!channels.length) {
      issues.push({
        severity: 'error',
        target: 'template',
        targetId: null,
        targetName: template.name,
        message: 'Template has no channels',
      });
    }

    return { ok: !issues.some((i) => i.severity === 'error'), issues };
  }

  private checkVariables(
    text: string,
    target: string,
    targetId: string,
    targetName: string | null,
  ): ValidationIssue[] {
    const out: ValidationIssue[] = [];
    for (const match of text.matchAll(VARIABLE_RE)) {
      const name = match[1].toLowerCase();
      if (!KNOWN_VARIABLES.has(name)) {
        out.push({
          severity: 'warning',
          target,
          targetId,
          targetName,
          message: `Unknown variable {${match[1]}} — it will be sent as-is`,
        });
      }
    }
    return out;
  }
}
