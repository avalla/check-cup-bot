import format from 'date-fns/format/index.js';
import locale from 'date-fns/locale/it/index.js';
import formatDistanceToNow from 'date-fns/formatDistanceToNow/index.js';
import Bot from 'node-telegram-bot-api';
import reserve from './reserve.js';
import { splitMessage } from './split-message.js';
import { loadRequests, saveRequests } from './store.js';

const TOKEN = process.env.TELEGRAM_TOKEN;
if (!TOKEN) {
  throw new Error('TELEGRAM_TOKEN non configurato: crea un file .env partendo da .env.example');
}

const ALLOWED_CHAT_IDS = (process.env.CHAT_IDS ?? '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);
const DEFAULT_MAX_DAYS = 30;
// Alla ripresa le ricerche partono scaglionate: ognuna apre un Chromium.
const RESUME_STAGGER_MS = 10_000;

// Nei gruppi Telegram autocompleta i comandi come "/help@nome_bot": il suffisso va accettato.
const MENTION = '(?:@\\w+)?';
const HELP_RE = new RegExp(`^/(?:help|start)${MENTION}$`, 'i');
const STATUS_RE = new RegExp(`^/status${MENTION}$`, 'i');
const STOP_RE = new RegExp(`^/stop${MENTION} (010A[0-9]{11})$`, 'i');
// La regex del codice fiscale è delicata: non toccarla senza test di equivalenza.
const PRENOTA_RE =
  /^\/prenota(?:@\w+)? ((?:[A-Z][AEIOU][AEIOUX]|[AEIOU]X{2}|[B-DF-HJ-NP-TV-Z]{2}[A-Z]){2}(?:[\dLMNP-V]{2}(?:[A-EHLMPR-T](?:[04LQ][1-9MNP-V]|[15MR][\dLMNP-V]|[26NS][0-8LMNP-U])|[DHPS][37PT][0L]|[ACELMRT][37PT][01LM]|[AC-EHLMPR-T][26NS][9V])|(?:[02468LNQSU][048LQU]|[13579MPRTV][26NS])B[26NS][9V])(?:[A-MZ][1-9MNP-V][\dLMNP-V]{2}|[A-M][0L](?:[1-9MNP-V][\dLMNP-V]|[0L][1-9MNP-V]))[A-Z]) (010A[0-9]{11}) ?([0-9]*)? ?([a-z0-9[\]()|\-*.]*)? ?([a-z0-9[\]()|\-*.]*)?/i;
const COMMAND_REGEXPS = [HELP_RE, STATUS_RE, STOP_RE, PRENOTA_RE];

function printMsgInfo(msg) {
  const chatId = msg.chat.id;
  const { username, first_name, last_name } = msg.from;
  console.log(
    `${format(msg.date * 1000, 'd MMMM yyyy H:mm', { locale })}: "${
      msg.text
    }" in ${chatId} from @${username} (${first_name} ${last_name})`
  );
}

function randomIntFromInterval(min, max) {
  return Math.floor(Math.random() * (max - min + 1) + min);
}

function formatAppuntamenti(result) {
  const righe = result.appuntamenti.map(
    ({ date, address, isGoodDate, isGoodPlace }) =>
      `- ${format(date, 'EEE dd/MM/yy H:mm', { locale })} ${address} || Posizione: ${
        isGoodPlace ? '✅' : '❌'
      } Data: ${isGoodDate ? '✅' : '❌'}`
  );
  const dettaglio = righe.length > 0 ? righe.join('\n') : 'Nessuna disponibilità al momento, continuo a cercare.';
  return `${result.cf} ${result.ricetta} :: ${result.info}${dettaglio}`;
}

function emptyResult(request) {
  return {
    info: undefined,
    found: undefined,
    confirmed: undefined,
    error: undefined,
    appuntamenti: [],
    images: [],
    cf: request.cf,
    ricetta: request.ricetta,
    chatId: request.chatId,
  };
}

class TelegramBot {
  /** ricetta -> { request, result }. Solo `request` finisce su disco: `result` contiene le screenshot. */
  _ricette = new Map();
  bot;

  constructor() {
    this.bot = new Bot(TOKEN, { polling: true });
    console.log('Bot started... 🚀');
    if (ALLOWED_CHAT_IDS.length === 0) {
      console.warn('⚠️  CHAT_IDS non configurato: il bot accetta comandi da chiunque.');
    }
  }

  _persist() {
    saveRequests(Array.from(this._ricette.values()).map(({ request }) => request));
  }

  _isAllowed(msg) {
    if (ALLOWED_CHAT_IDS.length === 0) {
      return true;
    }
    return ALLOWED_CHAT_IDS.includes(String(msg.chat.id));
  }

  _guard(handler) {
    return (msg, match) =>
      (async () => {
        printMsgInfo(msg);
        if (!this._isAllowed(msg)) {
          console.warn(`Comando rifiutato dalla chat non autorizzata ${msg.chat.id}`);
          await this.bot.sendMessage(msg.chat.id, 'Non sei autorizzato a usare questo bot.');
          return;
        }
        await handler.call(this, msg, match);
        // onText non gestisce le promise: una rejection qui chiuderebbe il processo
        // e con lui tutte le ricerche in corso.
      })().catch((error) => console.error(`Errore nel comando "${msg.text}"`, error));
  }

  /** Invii "best effort": un errore di Telegram non deve mai interrompere una ricerca. */
  async _safe(description, fn) {
    try {
      return await fn();
    } catch (error) {
      console.error(`Telegram: ${description} fallito: ${error.message}`);
      return undefined;
    }
  }

  /** Testo lungo diviso in più messaggi, ognuno sotto il limite di Telegram. */
  async _sendLong(chatId, text) {
    const sent = [];
    for (const chunk of splitMessage(text)) {
      const message = await this._safe('sendMessage', () => this.bot.sendMessage(chatId, chunk));
      if (message) {
        sent.push(message);
      }
    }
    return sent;
  }

  /** Come documento e non come foto: le screenshot fullPage superano i limiti di proporzioni di sendPhoto. */
  _sendScreenshot(chatId, image) {
    return this._safe('invio screenshot', () =>
      this.bot.sendDocument(chatId, image, {}, { filename: 'screenshot.png', contentType: 'image/png' })
    );
  }

  async start() {
    await this.bot.setMyCommands([
      { command: 'prenota', description: 'prenota codice_fiscale ricetta giorni filtrocap filtroindirizzo' },
      { command: 'status', description: 'Le ricette in ricerca' },
      { command: 'stop', description: 'stop ricetta - interrompe la ricerca' },
      { command: 'help', description: 'Mostra un help' },
    ]);
    const commands = [
      [HELP_RE, this._help],
      [STATUS_RE, this._status],
      [STOP_RE, this._stop],
      [PRENOTA_RE, this._reserve],
    ];
    for (const [regexp, handler] of commands) {
      this.bot.onText(regexp, this._guard(handler));
    }
    // Fallback: senza questo qualsiasi comando malformato sparisce nel nulla.
    this.bot.on('message', (msg) => this._fallback(msg).catch((error) => console.error(error)));

    this._resume();
  }

  /** Riprende le ricerche interrotte da un riavvio, avvisando la chat che le aveva chieste. */
  _resume() {
    const requests = loadRequests();
    if (requests.length === 0) {
      return;
    }
    console.log(`Riprendo ${requests.length} ricerche interrotte.`);
    for (const request of requests) {
      this._ricette.set(request.ricetta, { request, result: emptyResult(request) });
    }
    this._persist();

    requests.forEach((request, index) => {
      (async () => {
        await this.bot.sendMessage(
          request.chatId,
          `Il bot è stato riavviato: riprendo a cercare ${request.ricetta} per ${request.cf}.`
        );
        await new Promise((r) => setTimeout(r, index * RESUME_STAGGER_MS));
        // /stop può essere arrivato durante l'attesa.
        if (this._ricette.has(request.ricetta)) {
          await this._runSearch(request);
        }
      })().catch((error) => console.error(`${request.ricetta} ripresa fallita`, error));
    });
  }

  async _fallback(msg) {
    if (!msg.text || !this._isAllowed(msg)) {
      return;
    }
    if (COMMAND_REGEXPS.some((regexp) => regexp.test(msg.text))) {
      return;
    }
    printMsgInfo(msg);
    await this.bot.sendMessage(
      msg.chat.id,
      `Non ho capito il comando. Usa /help per vedere la sintassi.\nEsempio:\n/prenota RSSMRA85L14H501M 010A21234567890 45`
    );
  }

  async _help(msg) {
    return await this.bot.sendMessage(
      msg.chat.id,
      `I comandi disponibili sono i seguenti:
- /prenota: Richiedi prenotazione codice_fiscale ricetta [maxDays] [cap regexp] [indirizzo regexp]
- /status: Le ricette ricercate
- /stop: Interrompe la ricerca di una ricetta
- /help: Questo help`
    );
  }

  async _status(msg) {
    const chatId = msg.chat.id;
    const text = Array.from(this._ricette.values())
      .filter(({ request }) => request.chatId === chatId)
      .map(({ result }) => formatAppuntamenti(result))
      .join('\n-------\n');
    await this._sendLong(chatId, text || 'Ancora nessuna informazione...');
  }

  async _stop(msg, match) {
    const chatId = msg.chat.id;
    const [, ricetta] = match;
    if (!this._ricette.has(ricetta)) {
      await this.bot.sendMessage(chatId, `Non sto cercando la ricetta ${ricetta}.`);
      return;
    }
    this._ricette.delete(ricetta);
    this._persist();
    await this.bot.sendMessage(chatId, `Ok, interrompo la ricerca di ${ricetta} al prossimo controllo.`);
  }

  async _reserve(msg, match) {
    const chatId = msg.chat.id;
    const [, cf, ricetta, maxDaysRaw, zipFilter, addressFilter] = match;
    const request = {
      ricetta,
      cf,
      chatId,
      maxDays: maxDaysRaw ? Number(maxDaysRaw) : DEFAULT_MAX_DAYS,
      zipFilter,
      addressFilter,
    };
    if (this._ricette.has(ricetta)) {
      await this.bot.sendMessage(chatId, `Sto già cercando di prenotare questa ricetta!`);
      return;
    }
    this._ricette.set(ricetta, { request, result: emptyResult(request) });
    this._persist();
    await this.bot.sendMessage(
      chatId,
      `Ok proverò a cercare una visita ${ricetta} a ${request.maxDays} giorni di distanza, filtro cap: ${
        zipFilter || 'N/A'
      } e filtro indirizzo: ${addressFilter || 'N/A'}`
    );
    await this._runSearch(request);
  }

  async _runSearch(request) {
    const { ricetta, cf, chatId } = request;
    let result = emptyResult(request);
    let counter = 1;
    let previousMessages = [];
    let previousPhotoMessageId;
    let progressMessage;
    let lastUnknownWarning;

    while (true) {
      try {
        result = await reserve(request);
        // La ricerca può essere stata interrotta da /stop mentre reserve() era in corso.
        if (!this._ricette.has(ricetta)) {
          return;
        }
        this._ricette.set(ricetta, { request, result });

        // Anche con lista vuota si aggiorna il gruppo (altrimenti il bot resta muto per molti giri),
        // ma non per i giri falliti: lì gli appuntamenti mancano perché non si è arrivati alla lista.
        if (result.appuntamenti.length > 0 || (!result.error && !result.transientRetry)) {
          for (const message of previousMessages) {
            await this._safe('deleteMessage', () => this.bot.deleteMessage(chatId, message.message_id));
          }
          previousMessages = await this._sendLong(chatId, formatAppuntamenti(result));

          // Invia l'ultima screenshot e cancella la precedente
          if (result.images.length > 0) {
            if (previousPhotoMessageId) {
              await this._safe('deleteMessage', () => this.bot.deleteMessage(chatId, previousPhotoMessageId));
            }
            const photoMessage = await this._sendScreenshot(chatId, result.images[0]);
            previousPhotoMessageId = photoMessage?.message_id;
          }
        }

        // Avviso del CUP mai visto: si continua a cercare, ma si segnala (una volta per testo).
        if (result.unknownWarning && result.unknownWarning !== lastUnknownWarning) {
          lastUnknownWarning = result.unknownWarning;
          await this._sendLong(
            chatId,
            `Il CUP segnala per la ${ricetta}: "${result.unknownWarning}". Lo considero temporaneo e continuo a cercare; usa /stop se vuoi fermarmi.`
          );
          if (result.images.length > 0) {
            await this._sendScreenshot(chatId, result.images.at(-1));
          }
        }
      } catch (error) {
        console.error(error);
        // I timeout del CUP sono frequenti e si risolvono da soli al giro dopo: avvisare a ogni
        // timeout riempiva la chat. Si segnalano solo gli errori inattesi.
        if (error?.name !== 'TimeoutError') {
          await this._safe('sendMessage', () =>
            this.bot.sendMessage(chatId, `Scusa, c'è stato un errore :( Riprovo tra poco.`)
          );
        }
      }

      if (result.confirmed || result.error) {
        break;
      }

      const minutes = randomIntFromInterval(0, 2) * 60;
      const seconds = randomIntFromInterval(0, 60);
      // Senza limite di tentativi il conteggio cresce all'infinito: resta solo l'ultimo messaggio.
      if (counter % 10 === 0) {
        if (progressMessage) {
          await this._safe('deleteMessage', () => this.bot.deleteMessage(chatId, progressMessage.message_id));
        }
        progressMessage = await this._safe('sendMessage', () =>
          this.bot.sendMessage(
            chatId,
            `Ho fatto ${counter} tentativi per prenotare la ${ricetta}. Continuo a cercare...`
          )
        );
      }
      console.log(`${ricetta} aspetto ${minutes + seconds} secondi`);
      await new Promise((r) => setTimeout(r, (minutes + seconds) * 1_000));
      if (!this._ricette.has(ricetta)) {
        console.log(`${ricetta} ricerca interrotta`);
        return;
      }
      counter++;
    }

    // Prima si toglie la ricerca dallo stato: se un invio successivo fallisse o il processo
    // cadesse, al riavvio non deve ripartire (né, peggio, riprenotare) una ricerca già chiusa.
    this._ricette.delete(ricetta);
    this._persist();

    if (result.confirmed) {
      const daysToNow = formatDistanceToNow(result.confirmed.date, { locale });
      const friendlyDate = format(result.confirmed.date, 'EEEE d MMMM yyyy H:mm', { locale });
      await this._sendLong(
        chatId,
        `Prenotazione confermata tra ${daysToNow} 🍾\n${cf} ${ricetta}\n${result.info}\n${result.confirmed.address}\n${friendlyDate}`
      );
    } else if (result.error) {
      await this._sendLong(chatId, `Rimuovo ${cf} ${ricetta}\n${result.error}`);
    }
    if (result.confirmed || result.error) {
      for (const image of result.images) {
        await this._sendScreenshot(chatId, image);
      }
    }
  }
}

const singletonInstance = new TelegramBot();

Object.freeze(singletonInstance);
export default singletonInstance;
