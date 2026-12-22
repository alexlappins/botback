import { Injectable } from '@nestjs/common';
import type { AutocompleteInteraction } from 'discord.js';
import { AutocompleteInterceptor } from 'necord';

import { ModerationService } from './moderation.service';

/** Suggests the server's quick reasons (dashboard → Moderation → Settings) in the "reason" option. Free text still works. */
@Injectable()
export class ReasonAutocomplete extends AutocompleteInterceptor {
  constructor(private readonly mod: ModerationService) {
    super();
  }

  async transformOptions(interaction: AutocompleteInteraction) {
    const focused = interaction.options.getFocused(true);
    if (focused.name !== 'reason' || !interaction.guildId) return interaction.respond([]).catch(() => undefined);
    const s = await this.mod.getSettings(interaction.guildId);
    const q = String(focused.value ?? '').toLowerCase();
    const list = s.reasons.filter((r) => !q || r.toLowerCase().includes(q)).slice(0, 25);
    return interaction.respond(list.map((r) => ({ name: r.slice(0, 100), value: r.slice(0, 100) }))).catch(() => undefined);
  }
}
