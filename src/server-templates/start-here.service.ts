import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ServerTemplate } from './entities/server-template.entity';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  OverwriteType,
  PermissionFlagsBits,
} from 'discord.js';

type Lang = 'en' | 'uk' | 'ru' | 'es' | 'pt';

export const START_HERE_CHANNEL = '📌・start-here';
const CHANNEL_NAME = START_HERE_CHANNEL;

/** "Already working" line for templates that ship bot modules. */
const READY: Record<Lang, { title: string; mod: Record<'moderation' | 'tickets' | 'giveaways' | 'customCommands' | 'goal', string> }> = {
  en: { title: 'Already working', mod: { moderation: '🛡 Moderation & automod', tickets: '🎫 Tickets', giveaways: '🎉 Giveaways', customCommands: '🧩 Custom commands (try /commands)', goal: '🎯 First server goal' } },
  uk: { title: 'Уже працює', mod: { moderation: '🛡 Модерація й автомод', tickets: '🎫 Тікети', giveaways: '🎉 Розіграші', customCommands: '🧩 Свої команди (спробуй /commands)', goal: '🎯 Перша ціль сервера' } },
  ru: { title: 'Уже работает', mod: { moderation: '🛡 Модерация и автомод', tickets: '🎫 Тикеты', giveaways: '🎉 Розыгрыши', customCommands: '🧩 Свои команды (попробуй /commands)', goal: '🎯 Первая цель сервера' } },
  es: { title: 'Ya funciona', mod: { moderation: '🛡 Moderación y automod', tickets: '🎫 Tickets', giveaways: '🎉 Sorteos', customCommands: '🧩 Comandos propios (prueba /commands)', goal: '🎯 Primera meta del servidor' } },
  pt: { title: 'Já funciona', mod: { moderation: '🛡 Moderação e automod', tickets: '🎫 Tickets', giveaways: '🎉 Sorteios', customCommands: '🧩 Comandos próprios (teste /commands)', goal: '🎯 Primeira meta do servidor' } },
};

const TEXT: Record<
  Lang,
  {
    title: string;
    intro: (template: string) => string;
    steps: [string, string][];
    outro: string;
    dashboard: string;
    guide: string;
    support: string;
  }
> = {
  en: {
    title: '✨ Your server is ready — start here',
    intro: (t) =>
      `**${t}** is installed. Only you and admins can see this channel. Go through the steps below, then delete it.`,
    steps: [
      [
        'Add your links',
        'The links post has placeholders. Edit it in the dashboard → **Messages**.',
      ],
      [
        'Give your team their roles',
        'Moderators and admins get the staff roles. Keep the **Level UP** role above the roles it gives out.',
      ],
      [
        'Connect Twitch',
        'Dashboard → **Twitch**: your channel and where live alerts go.',
      ],
      [
        'Check welcome and levels',
        'Texts, cards and rank names: dashboard → **Welcome** and **Leveling**.',
      ],
      ['Make it yours', 'Swap the server icon, add your own emoji.'],
      ['Invite your community', 'Right-click the server → **Invite People**.'],
      ['Delete this channel', 'Right-click #start-here → **Delete Channel**.'],
    ],
    outro: 'Questions? Open the setup guide or ask on our support server.',
    dashboard: 'Open dashboard',
    guide: 'Setup guide',
    support: 'Support',
  },
  uk: {
    title: '✨ Сервер готовий — почни звідси',
    intro: (t) =>
      `**${t}** встановлено. Цей канал бачиш лише ти й адміни. Пройди кроки нижче, а потім видали його.`,
    steps: [
      [
        'Встав свої посилання',
        'У пості з посиланнями стоять заглушки. Зміни його в панелі → **Повідомлення**.',
      ],
      [
        'Видай ролі команді',
        'Модераторам і адмінам — ролі персоналу. Роль **Level UP** має стояти вище за ролі, які бот видає.',
      ],
      [
        'Підключи Twitch',
        'Панель → **Twitch**: твій канал і куди йдуть сповіщення про стрім.',
      ],
      [
        'Перевір привітання й рівні',
        'Тексти, картки й назви звань: панель → **Привітання** і **Система рівнів**.',
      ],
      ['Зроби сервер своїм', 'Заміни іконку сервера, додай свої емодзі.'],
      ['Запроси спільноту', 'ПКМ по серверу → **Запросити людей**.'],
      ['Видали цей канал', 'ПКМ по #start-here → **Видалити канал**.'],
    ],
    outro:
      'Питання? Відкрий інструкцію або напиши на нашому сервері підтримки.',
    dashboard: 'Відкрити панель',
    guide: 'Інструкція',
    support: 'Підтримка',
  },
  ru: {
    title: '✨ Сервер готов — начни отсюда',
    intro: (t) =>
      `**${t}** установлен. Этот канал видишь только ты и админы. Пройди шаги ниже, а потом удали его.`,
    steps: [
      [
        'Вставь свои ссылки',
        'В посте со ссылками стоят заглушки. Измени его в панели → **Сообщения**.',
      ],
      [
        'Выдай роли команде',
        'Модераторам и админам — роли персонала. Роль **Level UP** должна стоять выше ролей, которые бот выдаёт.',
      ],
      [
        'Подключи Twitch',
        'Панель → **Twitch**: твой канал и куда идут оповещения о стриме.',
      ],
      [
        'Проверь приветствие и уровни',
        'Тексты, карточки и названия званий: панель → **Приветствие** и **Система уровней**.',
      ],
      ['Сделай сервер своим', 'Замени иконку сервера, добавь свои эмодзи.'],
      ['Пригласи сообщество', 'ПКМ по серверу → **Пригласить людей**.'],
      ['Удали этот канал', 'ПКМ по #start-here → **Удалить канал**.'],
    ],
    outro: 'Вопросы? Открой инструкцию или напиши на нашем сервере поддержки.',
    dashboard: 'Открыть панель',
    guide: 'Инструкция',
    support: 'Поддержка',
  },
  es: {
    title: '✨ Tu servidor está listo — empieza aquí',
    intro: (t) =>
      `**${t}** está instalado. Solo tú y los admins veis este canal. Sigue los pasos y después bórralo.`,
    steps: [
      [
        'Añade tus enlaces',
        'La publicación de enlaces tiene textos de ejemplo. Edítala en el panel → **Mensajes**.',
      ],
      [
        'Da roles a tu equipo',
        'Moderadores y admins reciben los roles de equipo. El rol **Level UP** debe estar por encima de los roles que entrega.',
      ],
      [
        'Conecta Twitch',
        'Panel → **Twitch**: tu canal y a dónde van las alertas de directo.',
      ],
      [
        'Revisa bienvenida y niveles',
        'Textos, tarjetas y nombres de rango: panel → **Bienvenida** y **Niveles**.',
      ],
      ['Hazlo tuyo', 'Cambia el icono del servidor y añade tus emojis.'],
      [
        'Invita a tu comunidad',
        'Clic derecho en el servidor → **Invitar a gente**.',
      ],
      ['Borra este canal', 'Clic derecho en #start-here → **Eliminar canal**.'],
    ],
    outro: '¿Dudas? Abre la guía o escríbenos en nuestro servidor de soporte.',
    dashboard: 'Abrir panel',
    guide: 'Guía',
    support: 'Soporte',
  },
  pt: {
    title: '✨ Seu servidor está pronto — comece aqui',
    intro: (t) =>
      `**${t}** foi instalado. Só você e os admins veem este canal. Siga os passos abaixo e depois apague-o.`,
    steps: [
      [
        'Coloque seus links',
        'O post de links tem textos de exemplo. Edite no painel → **Mensagens**.',
      ],
      [
        'Dê cargos à sua equipe',
        'Moderadores e admins recebem os cargos da equipe. O cargo **Level UP** deve ficar acima dos cargos que ele dá.',
      ],
      [
        'Conecte a Twitch',
        'Painel → **Twitch**: seu canal e para onde vão os alertas de live.',
      ],
      [
        'Confira boas-vindas e níveis',
        'Textos, cards e nomes de rank: painel → **Boas-vindas** e **Níveis**.',
      ],
      [
        'Deixe com a sua cara',
        'Troque o ícone do servidor e adicione seus emojis.',
      ],
      [
        'Convide sua comunidade',
        'Clique direito no servidor → **Convidar pessoas**.',
      ],
      [
        'Apague este canal',
        'Clique direito em #start-here → **Excluir canal**.',
      ],
    ],
    outro: 'Dúvidas? Abra o guia ou fale com a gente no servidor de suporte.',
    dashboard: 'Abrir painel',
    guide: 'Guia',
    support: 'Suporte',
  },
};

function langOf(locale: string | null | undefined): Lang {
  const l = (locale ?? '').slice(0, 2).toLowerCase();
  return (['uk', 'ru', 'es', 'pt'] as const).includes(l as never)
    ? (l as Lang)
    : 'en';
}

/**
 * After a template install: a private "start here" channel at the very top of
 * the server with the owner's next steps and links to the dashboard, the setup
 * guide and support. Only the owner, admins and the bot can see it. Best
 * effort — any failure is logged and never fails the install.
 */
@Injectable()
export class StartHereService {
  private readonly logger = new Logger(StartHereService.name);

  constructor(
    @Inject(Client) private readonly client: Client,
    private readonly config: ConfigService,
    @InjectRepository(ServerTemplate)
    private readonly templates: Repository<ServerTemplate>,
  ) {}

  async post(
    guildId: string,
    templateId: string,
    viewerId?: string | null,
  ): Promise<boolean> {
    try {
      const tpl = await this.templates
        .findOne({ where: { id: templateId } })
        .catch(() => null);
      const templateName = tpl?.name ?? 'Level UP';
      const guild =
        this.client.guilds.cache.get(guildId) ??
        (await this.client.guilds.fetch(guildId).catch(() => null));
      if (!guild) return false;
      const me =
        guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
      if (!me) return false;
      const lang = langOf(guild.preferredLocale);
      const tx = TEXT[lang];
      const frontend = this.config
        .get<string>('FRONTEND_URL', 'https://lvl-up.bot')
        .replace(/\/$/, '');
      const invite = this.config.get<string>(
        'SUPPORT_INVITE_URL',
        'https://discord.gg/c55pxXKAtp',
      );

      const allowedIds = new Set<string>([guild.ownerId, me.id]);
      // Only add the installer if they are a member here (Discord rejects
      // overwrites for unknown users, which would cost the whole channel).
      if (
        viewerId &&
        /^\d{17,20}$/.test(viewerId) &&
        viewerId !== guild.ownerId
      ) {
        const m = await guild.members.fetch(viewerId).catch(() => null);
        if (m) allowedIds.add(viewerId);
      }
      const overwrites = [
        {
          id: guild.roles.everyone.id,
          type: OverwriteType.Role,
          deny: [PermissionFlagsBits.ViewChannel],
        },
        ...[...allowedIds].map((id) => ({
          id,
          type: OverwriteType.Member,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.ReadMessageHistory,
            ...(id === me.id
              ? [
                  PermissionFlagsBits.SendMessages,
                  PermissionFlagsBits.EmbedLinks,
                ]
              : []),
          ],
        })),
      ];

      const channels = await guild.channels.fetch().catch(() => null);
      let channel = channels?.find(
        (c) => c?.type === ChannelType.GuildText && c.name === CHANNEL_NAME,
      );
      if (channel && channel.type === ChannelType.GuildText) {
        await channel.permissionOverwrites.set(overwrites).catch(() => null);
      } else {
        channel = await guild.channels.create({
          name: CHANNEL_NAME,
          type: ChannelType.GuildText,
          position: 0,
          permissionOverwrites: overwrites,
          reason: 'Level UP: setup checklist after template install',
        });
      }
      if (!channel || channel.type !== ChannelType.GuildText) return false;
      await channel.setPosition(0).catch(() => null);

      const embed = new EmbedBuilder()
        .setColor(0xffda78)
        .setTitle(tx.title)
        .setDescription(
          [
            tx.intro(templateName),
            '',
            ...tx.steps.map(([b, x], i) => `**${i + 1}. ${b}**\n${x}`),
            ...(() => {
              const m = tpl?.modules;
              const on = m ? (['moderation', 'tickets', 'giveaways', 'customCommands', 'goal'] as const).filter((k) => m[k]?.enabled) : [];
              return on.length ? ['', `**${READY[lang].title}:** ${on.map((k) => READY[lang].mod[k]).join(' · ')}`] : [];
            })(),
            '',
            tx.outro,
          ].join('\n'),
        )
        .setImage(`${frontend}/brand/start-here.png`)
        .setFooter({ text: 'Level UP' });
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setLabel(tx.dashboard)
          .setURL(`${frontend}/dashboard`),
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setLabel(tx.guide)
          .setURL(`${frontend}/docs/after-install`),
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setLabel(tx.support)
          .setURL(invite),
      );
      await channel.send({ embeds: [embed], components: [row] });
      return true;
    } catch (e) {
      this.logger.warn(
        `start-here failed for guild ${guildId}: ${(e as Error).message}`,
      );
      return false;
    }
  }
}
