import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DashboardModule } from '../dashboard/dashboard.module';
import { UserXp } from '../leveling/entities/user-xp.entity';
import { ModCase } from '../moderation/entities/moderation.entities';
import { ModerationModule } from '../moderation/moderation.module';
import { ViewerLink } from '../twitch/entities/twitch-features.entities';
import { Ticket, TicketCategory, TicketMessage, TicketSettings } from './entities/ticket.entities';
import { SnippetAutocomplete, TicketsComponents } from './tickets.components';
import { TicketsController, TicketTranscriptController } from './tickets.controller';
import { TicketsService } from './tickets.service';

/** Support tickets: panel, forms, channel/thread tickets, transcripts, applications, timers. */
@Module({
  imports: [TypeOrmModule.forFeature([TicketSettings, TicketCategory, Ticket, TicketMessage, UserXp, ViewerLink, ModCase]), DashboardModule, ModerationModule],
  controllers: [TicketsController, TicketTranscriptController],
  providers: [TicketsService, TicketsComponents, SnippetAutocomplete],
})
export class TicketsModule {}
