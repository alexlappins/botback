/**
 * Texts of the three gift-Premium messages (approved by Mike 22.12.2026,
 * preview: claude.ai/artifact/C1G7SYi3NNzM5UUGFuWSxx). The bot writes in the
 * server's language. Plain facts only: no pressure, no fake urgency.
 */
export type TrialLang = 'en' | 'uk' | 'ru' | 'es' | 'pt';

export interface TrialStats {
  days: number;
  streamGiveaways: number;
  giveawayEntrants: number;
  watchViewers: number;
}

interface Pack {
  locale: string;
  welcomeTitle: string;
  welcomeIntro: (date: string) => string;
  perks: [string, string, string][];
  nothingLost: (date: string) => string;
  nothingLostText: string;
  keep: string;
  price: string;
  welcomeFooter: (date: string) => string;
  btnKeep: string;
  btnWhat: string;
  warnTitle: (server: string) => string;
  warnIntro: (days: number) => string;
  statGiveaways: (n: number, people: number) => string;
  statWatch: (n: number) => string;
  warnOutro: string;
  warnOnly: (date: string) => string;
  btnMonth: string;
  btnYear: string;
  endTitle: string;
  endText: (server: string) => string;
  btnBack: string;
}

export const TRIAL_TEXT: Record<TrialLang, Pack> = {
  en: {
    locale: 'en-US',
    welcomeTitle: '🎁 30 days of Premium — a gift with your template',
    welcomeIntro: (d) => `Until **${d}** everything Level UP can do works on this server. Here are five things streamers get the most from — try them while the gift lasts:`,
    perks: [
      ['🎉', 'A giveaway on every stream.', 'You go live, the bot starts a giveaway and ends it with the stream. Dashboard → Giveaways → Templates.'],
      ['👀', 'XP for watching.', 'Viewers level up for time on your stream, not only for chatting. Dashboard → Leveling.'],
      ['🛡', 'Stream Shield.', 'Stricter raid protection while you are live, back to normal after.'],
      ['🎯', 'Goals with rewards.', 'For example: “100 members — double XP for 3 days”. Dashboard → Goals.'],
      ['🤖', 'Your own bot.', 'Your name and avatar instead of Level UP in every message.'],
    ],
    nothingLost: (d) => `Nothing disappears after ${d}.`,
    nothingLostText: 'Everything the template set up is free and keeps working. Only Premium features you turn on yourself pause, and their settings are kept.',
    keep: 'Keep Premium',
    price: '$5.99 a month or $49 a year (that is $4.08 a month).',
    welcomeFooter: (d) => `Level UP · Premium until ${d}`,
    btnKeep: 'Keep Premium',
    btnWhat: "What's in Premium",
    warnTitle: (s) => `⏳ Premium on “${s}” ends in 3 days`,
    warnIntro: (n) => `In these ${n} days on your server:`,
    statGiveaways: (n, p) => `🎉 ${n} stream giveaway${n === 1 ? '' : 's'}, ${p} entr${p === 1 ? 'y' : 'ies'}`,
    statWatch: (n) => `👀 ${n} viewer${n === 1 ? '' : 's'} got XP for watching`,
    warnOutro: 'If you keep Premium, all of this keeps working with no setup. If not, the server works as it does now, just without these features.',
    warnOnly: (d) => `Your gift Premium ends on ${d}. The server keeps working as it does now, just without Premium features.`,
    btnMonth: 'Keep for $5.99 a month',
    btnYear: '$49 a year',
    endTitle: 'Gift Premium has ended',
    endText: (s) => `“${s}” keeps working: welcome messages, levels, tickets, moderation and everything the template set up.\n\nStream giveaways, XP for watching and Stream Shield are paused. Their settings are saved — bring Premium back and they work right away.`,
    btnBack: 'Bring Premium back',
  },
  uk: {
    locale: 'uk-UA',
    welcomeTitle: '🎁 30 днів Premium — подарунок до шаблону',
    welcomeIntro: (d) => `До **${d}** на цьому сервері працює все, що вміє Level UP. Ось п'ять речей, які найбільше дають стрімеру — спробуй їх, поки діє подарунок:`,
    perks: [
      ['🎉', 'Розіграш на кожному стрімі.', 'Ти виходиш в ефір — бот сам запускає розіграш і завершує його разом зі стрімом. Панель → Розіграші → Шаблони.'],
      ['👀', 'Досвід за перегляд.', 'Глядачі отримують рівні за час на твоєму стрімі, не лише за чат. Панель → Рівні.'],
      ['🛡', 'Stream Shield.', 'Під час ефіру захист від рейдів суворіший, після — усе як було.'],
      ['🎯', 'Цілі з нагородою.', 'Наприклад: «100 учасників — подвійний досвід на 3 дні». Панель → Цілі.'],
      ['🤖', 'Твій бот.', "Твоє ім'я та аватар замість Level UP у всіх повідомленнях."],
    ],
    nothingLost: (d) => `Після ${d} нічого не зникне.`,
    nothingLostText: 'Усе, що поставив шаблон, безкоштовне й працюватиме далі. Зупиняться лише Premium-функції, які ти ввімкнеш сам, а їхні налаштування збережуться.',
    keep: 'Залишити Premium',
    price: '$5.99 на місяць або $49 на рік (виходить $4.08 на місяць).',
    welcomeFooter: (d) => `Level UP · Premium діє до ${d}`,
    btnKeep: 'Залишити Premium',
    btnWhat: 'Що входить у Premium',
    warnTitle: (s) => `⏳ Premium на «${s}» закінчується через 3 дні`,
    warnIntro: (n) => `За ці ${n} днів на твоєму сервері:`,
    statGiveaways: (n, p) => `🎉 розіграшів на стрімах: ${n}, учасників: ${p}`,
    statWatch: (n) => `👀 глядачів отримали досвід за перегляд: ${n}`,
    warnOutro: 'Якщо залишиш Premium, усе це продовжить працювати без жодних налаштувань. Якщо ні — сервер працюватиме як зараз, просто без цих функцій.',
    warnOnly: (d) => `Подарунковий Premium закінчується ${d}. Сервер працюватиме як зараз, просто без Premium-функцій.`,
    btnMonth: 'Залишити за $5.99 на місяць',
    btnYear: '$49 на рік',
    endTitle: 'Подарунковий Premium закінчився',
    endText: (s) => `Сервер «${s}» працює далі: привітання, рівні, тікети, модерація й усе, що поставив шаблон.\n\nРозіграші на стрімах, досвід за перегляд і Stream Shield на паузі. Налаштування збережені — повернеш Premium, і вони запрацюють одразу.`,
    btnBack: 'Повернути Premium',
  },
  ru: {
    locale: 'ru-RU',
    welcomeTitle: '🎁 30 дней Premium — подарок к шаблону',
    welcomeIntro: (d) => `До **${d}** на этом сервере работает всё, что умеет Level UP. Вот пять вещей, которые больше всего дают стримеру — попробуй их, пока действует подарок:`,
    perks: [
      ['🎉', 'Розыгрыш на каждом стриме.', 'Ты выходишь в эфир — бот сам запускает розыгрыш и завершает его вместе со стримом. Панель → Розыгрыши → Шаблоны.'],
      ['👀', 'Опыт за просмотр.', 'Зрители получают уровни за время на твоём стриме, а не только за чат. Панель → Уровни.'],
      ['🛡', 'Stream Shield.', 'Во время эфира защита от рейдов строже, после — всё как было.'],
      ['🎯', 'Цели с наградой.', 'Например: «100 участников — двойной опыт на 3 дня». Панель → Цели.'],
      ['🤖', 'Твой бот.', 'Твоё имя и аватар вместо Level UP во всех сообщениях.'],
    ],
    nothingLost: (d) => `После ${d} ничего не исчезнет.`,
    nothingLostText: 'Всё, что поставил шаблон, бесплатно и продолжит работать. Остановятся только Premium-функции, которые ты включишь сам, а их настройки сохранятся.',
    keep: 'Оставить Premium',
    price: '$5.99 в месяц или $49 в год (выходит $4.08 в месяц).',
    welcomeFooter: (d) => `Level UP · Premium действует до ${d}`,
    btnKeep: 'Оставить Premium',
    btnWhat: 'Что входит в Premium',
    warnTitle: (s) => `⏳ Premium на «${s}» заканчивается через 3 дня`,
    warnIntro: (n) => `За эти ${n} дней на твоём сервере:`,
    statGiveaways: (n, p) => `🎉 розыгрышей на стримах: ${n}, участников: ${p}`,
    statWatch: (n) => `👀 зрителей получили опыт за просмотр: ${n}`,
    warnOutro: 'Если оставишь Premium, всё это продолжит работать без всяких настроек. Если нет — сервер будет работать как сейчас, просто без этих функций.',
    warnOnly: (d) => `Подарочный Premium заканчивается ${d}. Сервер будет работать как сейчас, просто без Premium-функций.`,
    btnMonth: 'Оставить за $5.99 в месяц',
    btnYear: '$49 в год',
    endTitle: 'Подарочный Premium закончился',
    endText: (s) => `Сервер «${s}» работает дальше: приветствия, уровни, тикеты, модерация и всё, что поставил шаблон.\n\nРозыгрыши на стримах, опыт за просмотр и Stream Shield на паузе. Настройки сохранены — вернёшь Premium, и они сразу заработают.`,
    btnBack: 'Вернуть Premium',
  },
  es: {
    locale: 'es-ES',
    welcomeTitle: '🎁 30 días de Premium — un regalo con tu plantilla',
    welcomeIntro: (d) => `Hasta el **${d}** en este servidor funciona todo lo que sabe hacer Level UP. Estas son las cinco cosas que más le dan a un streamer — pruébalas mientras dura el regalo:`,
    perks: [
      ['🎉', 'Un sorteo en cada stream.', 'Sales en directo y el bot inicia un sorteo y lo cierra con el stream. Panel → Sorteos → Plantillas.'],
      ['👀', 'XP por ver.', 'Los espectadores suben de nivel por el tiempo en tu stream, no solo por el chat. Panel → Niveles.'],
      ['🛡', 'Stream Shield.', 'Protección más estricta contra raids mientras estás en directo, y luego todo vuelve a la normalidad.'],
      ['🎯', 'Metas con premio.', 'Por ejemplo: «100 miembros — XP doble durante 3 días». Panel → Metas.'],
      ['🤖', 'Tu propio bot.', 'Tu nombre y avatar en lugar de Level UP en todos los mensajes.'],
    ],
    nothingLost: (d) => `Después del ${d} no desaparece nada.`,
    nothingLostText: 'Todo lo que puso la plantilla es gratis y sigue funcionando. Solo se pausan las funciones Premium que actives tú, y su configuración se guarda.',
    keep: 'Mantener Premium',
    price: '$5.99 al mes o $49 al año (son $4.08 al mes).',
    welcomeFooter: (d) => `Level UP · Premium hasta el ${d}`,
    btnKeep: 'Mantener Premium',
    btnWhat: 'Qué incluye Premium',
    warnTitle: (s) => `⏳ Premium en «${s}» termina en 3 días`,
    warnIntro: (n) => `En estos ${n} días en tu servidor:`,
    statGiveaways: (n, p) => `🎉 sorteos en streams: ${n}, participaciones: ${p}`,
    statWatch: (n) => `👀 espectadores que ganaron XP por ver: ${n}`,
    warnOutro: 'Si mantienes Premium, todo esto sigue funcionando sin configurar nada. Si no, el servidor funciona como ahora, solo que sin estas funciones.',
    warnOnly: (d) => `Tu Premium de regalo termina el ${d}. El servidor sigue funcionando como ahora, solo que sin funciones Premium.`,
    btnMonth: 'Mantener por $5.99 al mes',
    btnYear: '$49 al año',
    endTitle: 'El Premium de regalo ha terminado',
    endText: (s) => `«${s}» sigue funcionando: bienvenidas, niveles, tickets, moderación y todo lo que puso la plantilla.\n\nLos sorteos en streams, el XP por ver y Stream Shield están en pausa. Su configuración está guardada — vuelve a Premium y funcionan al momento.`,
    btnBack: 'Volver a Premium',
  },
  pt: {
    locale: 'pt-BR',
    welcomeTitle: '🎁 30 dias de Premium — um presente com o seu template',
    welcomeIntro: (d) => `Até **${d}** tudo o que o Level UP sabe fazer funciona neste servidor. Estas são as cinco coisas que mais ajudam um streamer — experimente enquanto o presente vale:`,
    perks: [
      ['🎉', 'Um sorteio em cada live.', 'Você entra ao vivo e o bot começa um sorteio e o encerra junto com a live. Painel → Sorteios → Templates.'],
      ['👀', 'XP por assistir.', 'Os espectadores sobem de nível pelo tempo na sua live, não só pelo chat. Painel → Níveis.'],
      ['🛡', 'Stream Shield.', 'Proteção mais rígida contra raids enquanto você está ao vivo, e depois tudo volta ao normal.'],
      ['🎯', 'Metas com prêmio.', 'Por exemplo: “100 membros — XP em dobro por 3 dias”. Painel → Metas.'],
      ['🤖', 'Seu próprio bot.', 'Seu nome e avatar no lugar do Level UP em todas as mensagens.'],
    ],
    nothingLost: (d) => `Nada some depois de ${d}.`,
    nothingLostText: 'Tudo o que o template configurou é grátis e continua funcionando. Só pausam as funções Premium que você mesmo ligar, e as configurações delas ficam salvas.',
    keep: 'Manter o Premium',
    price: '$5.99 por mês ou $49 por ano (dá $4.08 por mês).',
    welcomeFooter: (d) => `Level UP · Premium até ${d}`,
    btnKeep: 'Manter o Premium',
    btnWhat: 'O que o Premium inclui',
    warnTitle: (s) => `⏳ O Premium em “${s}” termina em 3 dias`,
    warnIntro: (n) => `Nestes ${n} dias no seu servidor:`,
    statGiveaways: (n, p) => `🎉 sorteios nas lives: ${n}, participações: ${p}`,
    statWatch: (n) => `👀 espectadores ganharam XP por assistir: ${n}`,
    warnOutro: 'Se você mantiver o Premium, tudo isso continua funcionando sem configurar nada. Se não, o servidor funciona como agora, só que sem essas funções.',
    warnOnly: (d) => `O seu Premium de presente termina em ${d}. O servidor continua funcionando como agora, só que sem as funções Premium.`,
    btnMonth: 'Manter por $5.99 por mês',
    btnYear: '$49 por ano',
    endTitle: 'O Premium de presente terminou',
    endText: (s) => `“${s}” continua funcionando: boas-vindas, níveis, tickets, moderação e tudo o que o template configurou.\n\nOs sorteios nas lives, o XP por assistir e o Stream Shield estão pausados. As configurações estão salvas — volte ao Premium e eles funcionam na hora.`,
    btnBack: 'Voltar ao Premium',
  },
};

export function trialLang(locale: string | null | undefined): TrialLang {
  const l = (locale ?? '').slice(0, 2).toLowerCase();
  return (['uk', 'ru', 'es', 'pt'] as const).includes(l as never) ? (l as TrialLang) : 'en';
}

export function trialDate(d: Date, lang: TrialLang): string {
  return d.toLocaleDateString(TRIAL_TEXT[lang].locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}
