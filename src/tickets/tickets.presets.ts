import type { TicketCategory } from './entities/ticket.entities';

type Preset = Pick<TicketCategory, 'emoji' | 'name' | 'description' | 'mode' | 'naming' | 'welcome' | 'questions' | 'isApplication'>;
const c = (emoji: string, name: string, description: string, naming: string, welcome: string, questions: string[], isApplication = false): Preset => ({
  emoji,
  name,
  description,
  mode: 'channel',
  naming,
  welcome,
  questions,
  isApplication,
});

/** One-click category sets. Staff roles / channels are picked by the owner afterwards. */
export const TICKET_PRESETS = {
  streamer: [
    c('❓', 'Help', 'Questions about the server or the stream', 'help-{number}', 'Hi {user}! Thanks for reaching out — describe your issue and the team will reply soon.', ['What do you need help with?']),
    c('🤝', 'Collab / sponsorship', 'Brands and creators', 'collab-{username}', 'Hey {user}! Tell us about your project — we reply within 48 hours.', ['Your channel or brand', 'What do you propose?', 'Budget / timeline']),
    c('🚩', 'Report a member', 'Only staff will see it', 'report-{number}', 'Thanks {user}. Add screenshots — only staff can see this ticket.', ['Who are you reporting?', 'What happened?']),
    c('🛡️', 'Mod application', 'Join the mod team', 'apply-{username}', 'Thanks for applying, {user}! An admin will review your answers.', ['How old are you?', 'Your timezone', 'Why do you want to be a mod?', 'Moderation experience'], true),
  ],
  shop: [
    c('🛒', 'Order question', 'Before or after buying', 'order-{number}', 'Hi {user}! Share your order number and question.', ['Order number', 'Your question']),
    c('💳', 'Payment', 'Payment problems', 'pay-{number}', 'Hi {user}! Describe the payment issue — never share card details here.', ['What happened?']),
    c('↩️', 'Refund', 'Refund requests', 'refund-{number}', 'Hi {user}! Tell us what went wrong with your order.', ['Order number', 'Reason for the refund']),
  ],
  artist: [
    c('🎨', 'Commission', 'Order artwork', 'comm-{username}', 'Hey {user}! Thanks for your interest — describe what you need.', ['What would you like?', 'References (links)', 'Deadline', 'Budget']),
    c('📦', 'Commission status', 'Already ordered', 'status-{number}', 'Hi {user}! Which commission are you asking about?', ['Commission name or date']),
    c('❓', 'Question', 'Anything else', 'q-{number}', 'Hi {user}! Ask away.', []),
  ],
  community: [
    c('❓', 'Question', 'Ask the team', 'q-{number}', 'Hi {user}! Ask away — the team replies soon.', []),
    c('🚩', 'Report', 'Report a member or message', 'report-{number}', 'Thanks {user}. Add details and screenshots.', ['Who / what are you reporting?', 'What happened?']),
    c('💡', 'Suggestion', 'Ideas for the server', 'idea-{number}', 'Thanks {user}! Tell us your idea.', ['Your idea']),
    c('⚖️', 'Appeal', 'Appeal a warning or timeout', 'appeal-{number}', 'Hi {user}. Tell us which punishment and why it should be lifted.', ['Which punishment?', 'Why should it be lifted?']),
  ],
} satisfies Record<string, Preset[]>;

export type PresetKey = keyof typeof TICKET_PRESETS;
