import type { DeliveryKind } from '../common/delivery-events';
import type { TrialLang } from '../premium/trial/trial-texts';

interface Pack {
  hello: { title: string; intro: string; steps: [string, string, string][]; outro: string; footer: string; b: { welcome: string; stream: string; guard: string; panel: string; help: string } };
  issue: { title: string; intro: string; fix: string; button: string; what: Record<DeliveryKind, string> };
  pay: { title: string; text: (date: string) => string; button: string };
}

/** The bot writes in the server's language. */
export const NOTICE: Record<TrialLang, Pack> = {
  en: {
    hello: {
      title: '👋 Level UP is here',
      intro: 'Thanks for adding me. I stay quiet until you turn something on. Good things to start with, about a minute each:',
      steps: [
        ['🎫', 'Welcome', 'a ticket card with the avatar for every new member'],
        ['🔴', 'Stream', 'a message when you go live on Twitch, YouTube or Kick'],
        ['🛡', 'Protection', 'against raids, spam and brand-new accounts'],
      ],
      outro: 'Everything here is free to start.',
      footer: 'Settings are open to members with the Manage Server permission. You can delete this message.',
      b: { welcome: 'Welcome', stream: 'Stream', guard: 'Protection', panel: 'Dashboard', help: 'Help' },
    },
    issue: {
      title: '⚠️ I can’t post in some channels',
      intro: 'These messages did not arrive because the channel does not let me write:',
      fix: 'How to fix: channel settings → Permissions → the **Level UP** role → allow **View Channel**, **Send Messages**, **Embed Links** and **Attach Files**. Or pick another channel in the dashboard.',
      button: 'Open dashboard',
      what: { levels: 'New levels', welcome: 'Welcome messages', goodbye: 'Goodbye messages', twitch: 'Twitch alerts', youtube: 'YouTube posts', kick: 'Kick alerts', scheduled: 'Scheduled posts', birthdays: 'Birthdays', recap: 'Weekly recap' },
    },
    pay: { title: '💳 The Premium payment did not go through', text: (d) => `Premium keeps working until **${d}**. Update the card before then and nothing changes. If not, the server moves to the free plan and all settings are kept.`, button: 'Update card' },
  },
  uk: {
    hello: {
      title: '👋 Level UP на місці',
      intro: 'Дякую, що додав мене. Я мовчу, доки ти сам щось не ввімкнеш. З чого добре почати, по хвилині на кожне:',
      steps: [
        ['🎫', 'Привітання', 'картка-квиток з аватаром для кожного новачка'],
        ['🔴', 'Стрім', 'повідомлення, коли ти в ефірі на Twitch, YouTube чи Kick'],
        ['🛡', 'Захист', 'від рейдів, спаму й щойно створених акаунтів'],
      ],
      outro: 'Почати можна безкоштовно.',
      footer: 'Налаштування відкриті тим, хто має право «Керувати сервером». Це повідомлення можна видалити.',
      b: { welcome: 'Привітання', stream: 'Стрім', guard: 'Захист', panel: 'Панель', help: 'Довідка' },
    },
    issue: {
      title: '⚠️ Я не можу писати в деякі канали',
      intro: 'Ці повідомлення не дійшли, бо канал не дозволяє мені писати:',
      fix: 'Як виправити: налаштування каналу → Дозволи → роль **Level UP** → дозволь **Переглядати канал**, **Надсилати повідомлення**, **Вбудовувати посилання** й **Прикріплювати файли**. Або вибери інший канал у панелі.',
      button: 'Відкрити панель',
      what: { levels: 'Нові рівні', welcome: 'Привітання', goodbye: 'Прощання', twitch: 'Сповіщення Twitch', youtube: 'Пости YouTube', kick: 'Сповіщення Kick', scheduled: 'Пости за розкладом', birthdays: 'Дні народження', recap: 'Підсумок тижня' },
    },
    pay: { title: '💳 Оплата Premium не пройшла', text: (d) => `Premium працює до **${d}**. Онови картку до цього дня, і нічого не зміниться. Якщо ні, сервер перейде на безкоштовний план, а всі налаштування збережуться.`, button: 'Оновити картку' },
  },
  ru: {
    hello: {
      title: '👋 Level UP на месте',
      intro: 'Спасибо, что добавил меня. Я молчу, пока ты сам что-нибудь не включишь. С чего хорошо начать, по минуте на каждое:',
      steps: [
        ['🎫', 'Приветствие', 'карточка-билет с аватаром для каждого новичка'],
        ['🔴', 'Стрим', 'сообщение, когда ты в эфире на Twitch, YouTube или Kick'],
        ['🛡', 'Защита', 'от рейдов, спама и только что созданных аккаунтов'],
      ],
      outro: 'Начать можно бесплатно.',
      footer: 'Настройки открыты тем, у кого есть право «Управлять сервером». Это сообщение можно удалить.',
      b: { welcome: 'Приветствие', stream: 'Стрим', guard: 'Защита', panel: 'Панель', help: 'Справка' },
    },
    issue: {
      title: '⚠️ Я не могу писать в некоторые каналы',
      intro: 'Эти сообщения не дошли, потому что канал не разрешает мне писать:',
      fix: 'Как исправить: настройки канала → Права доступа → роль **Level UP** → разреши **Просматривать канал**, **Отправлять сообщения**, **Встраивать ссылки** и **Прикреплять файлы**. Или выбери другой канал в панели.',
      button: 'Открыть панель',
      what: { levels: 'Новые уровни', welcome: 'Приветствия', goodbye: 'Прощания', twitch: 'Оповещения Twitch', youtube: 'Посты YouTube', kick: 'Оповещения Kick', scheduled: 'Посты по расписанию', birthdays: 'Дни рождения', recap: 'Итоги недели' },
    },
    pay: { title: '💳 Оплата Premium не прошла', text: (d) => `Premium работает до **${d}**. Обнови карту до этого дня, и ничего не изменится. Если нет, сервер перейдёт на бесплатный план, а все настройки сохранятся.`, button: 'Обновить карту' },
  },
  es: {
    hello: {
      title: '👋 Level UP ya está aquí',
      intro: 'Gracias por añadirme. No escribo nada hasta que actives algo. Por dónde empezar, un minuto cada cosa:',
      steps: [
        ['🎫', 'Bienvenida', 'una tarjeta-billete con el avatar para cada nuevo miembro'],
        ['🔴', 'Directo', 'un mensaje cuando emites en Twitch, YouTube o Kick'],
        ['🛡', 'Protección', 'contra raids, spam y cuentas recién creadas'],
      ],
      outro: 'Puedes empezar gratis.',
      footer: 'Los ajustes están abiertos a quien tenga el permiso Gestionar servidor. Puedes borrar este mensaje.',
      b: { welcome: 'Bienvenida', stream: 'Directo', guard: 'Protección', panel: 'Panel', help: 'Ayuda' },
    },
    issue: {
      title: '⚠️ No puedo escribir en algunos canales',
      intro: 'Estos mensajes no llegaron porque el canal no me deja escribir:',
      fix: 'Cómo arreglarlo: ajustes del canal → Permisos → rol **Level UP** → permite **Ver canal**, **Enviar mensajes**, **Insertar enlaces** y **Adjuntar archivos**. O elige otro canal en el panel.',
      button: 'Abrir el panel',
      what: { levels: 'Nuevos niveles', welcome: 'Bienvenidas', goodbye: 'Despedidas', twitch: 'Avisos de Twitch', youtube: 'Publicaciones de YouTube', kick: 'Avisos de Kick', scheduled: 'Publicaciones programadas', birthdays: 'Cumpleaños', recap: 'Resumen semanal' },
    },
    pay: { title: '💳 El pago de Premium no se completó', text: (d) => `Premium sigue activo hasta el **${d}**. Actualiza la tarjeta antes y no cambia nada. Si no, el servidor pasa al plan gratis y todos los ajustes se guardan.`, button: 'Actualizar tarjeta' },
  },
  pt: {
    hello: {
      title: '👋 O Level UP chegou',
      intro: 'Obrigado por me adicionar. Fico quieto até você ativar algo. Por onde começar, um minuto cada:',
      steps: [
        ['🎫', 'Boas-vindas', 'um cartão-bilhete com o avatar para cada novo membro'],
        ['🔴', 'Live', 'uma mensagem quando você entra ao vivo na Twitch, no YouTube ou na Kick'],
        ['🛡', 'Proteção', 'contra raids, spam e contas recém-criadas'],
      ],
      outro: 'Dá para começar de graça.',
      footer: 'As configurações são abertas a quem tem a permissão Gerenciar servidor. Você pode apagar esta mensagem.',
      b: { welcome: 'Boas-vindas', stream: 'Live', guard: 'Proteção', panel: 'Painel', help: 'Ajuda' },
    },
    issue: {
      title: '⚠️ Não consigo escrever em alguns canais',
      intro: 'Estas mensagens não chegaram porque o canal não me deixa escrever:',
      fix: 'Como resolver: configurações do canal → Permissões → cargo **Level UP** → permita **Ver canal**, **Enviar mensagens**, **Inserir links** e **Anexar arquivos**. Ou escolha outro canal no painel.',
      button: 'Abrir o painel',
      what: { levels: 'Novos níveis', welcome: 'Boas-vindas', goodbye: 'Despedidas', twitch: 'Avisos da Twitch', youtube: 'Posts do YouTube', kick: 'Avisos da Kick', scheduled: 'Posts agendados', birthdays: 'Aniversários', recap: 'Resumo da semana' },
    },
    pay: { title: '💳 O pagamento do Premium não passou', text: (d) => `O Premium continua até **${d}**. Atualize o cartão antes disso e nada muda. Se não, o servidor passa para o plano grátis e todas as configurações ficam salvas.`, button: 'Atualizar cartão' },
  },
};
