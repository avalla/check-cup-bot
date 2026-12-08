import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import locale from 'date-fns/locale/it/index.js';
import parse from 'date-fns/parse/index.js';
import differenceInCalendarDays from 'date-fns/differenceInCalendarDays/index.js';

// Riduce il fingerprint da automazione (navigator.webdriver, plugin mancanti, ecc.)
// che reCAPTCHA v3 penalizza pesantemente sui browser headless.
puppeteer.use(StealthPlugin());

const CUP_URL = 'https://cup.isan.csi.it/web/guest/ricetta-dematerializzata';

const MAX_WARNING_RETRIES = 5;
// Guasto noto e frequente del backend nazionale ricette: si ritenta senza avvisare.
const TRANSIENT_ERROR_MESSAGES = ['Impossibile recuperare la ricetta dematerializzata'];
// Solo questi avvisi chiudono la ricerca: ogni altro avviso del CUP si considera temporaneo e si
// ritenta (con un avviso in chat), perché abbandonare per un guasto passeggero è il danno peggiore.
const PERMANENT_ERROR_PATTERNS = [/già presente/i]; // ricetta già prenotata

/** Classifica un avviso del CUP e lo registra nel risultato. */
function applyWarning(result, message) {
  if (PERMANENT_ERROR_PATTERNS.some((re) => re.test(message))) {
    result.error = message;
  } else {
    result.transientRetry = message;
    if (!TRANSIENT_ERROR_MESSAGES.includes(message)) {
      result.unknownWarning = message;
    }
  }
}

/**
 * page.screenshot() ritorna un Uint8Array: node-telegram-bot-api riconosce solo i Buffer
 * e altrimenti tratta il dato come path/URL, quindi va convertito.
 * @returns {Promise<Buffer>}
 */
async function screenshot(page) {
  return Buffer.from(await page.screenshot({ fullPage: true }));
}

const DEBUG_DIR = process.env.DEBUG_DIR || path.join(os.tmpdir(), 'check-cup-bot');

/**
 * Salva screenshot e HTML della pagina al momento di un errore, per capire cosa mostrava il CUP.
 * Contengono il codice fiscale: cartella e file hanno permessi ristretti.
 */
async function saveDebug(page, ricetta) {
  try {
    await mkdir(DEBUG_DIR, { recursive: true, mode: 0o700 });
    const base = path.join(DEBUG_DIR, `${ricetta}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    await writeFile(`${base}.png`, await screenshot(page), { mode: 0o600 });
    await writeFile(`${base}.html`, await page.content(), { mode: 0o600 });
    console.log(`${ricetta} pagina salvata in ${base}.{png,html}`);
  } catch (error) {
    console.error(`${ricetta} impossibile salvare la pagina`, error);
  }
}

/**
 * Reserve
 * @param cf
 * @param ricetta
 * @param maxDays
 * @param zipFilter
 * @param addressFilter
 * @returns {Promise<{appuntamenti: [{date: Date, address: string, isGoodDate: boolean, isGoodPlace: boolean}], confirmed: {date: Date, address: string, isGoodDate: boolean, isGoodPlace: boolean}, images: [Buffer], info: string, cf: string, ricetta: string, chatId: string}>}
 */
async function reserve({ chatId, cf, ricetta, maxDays = 30, zipFilter = '101[0-9][0-9]', addressFilter = '.*' }) {
  const result = {
    info: undefined,
    found: undefined,
    confirmed: undefined,
    error: undefined,
    transientRetry: undefined,
    unknownWarning: undefined,
    appuntamenti: [],
    images: [],
    cf,
    ricetta,
    chatId,
  };
  // Instrada Chromium su un tunnel SSH (es. `ssh -N -R 1080 host`) per uscire con un IP italiano.
  const proxyArgs = process.env.PROXY_SERVER ? [`--proxy-server=${process.env.PROXY_SERVER}`] : [];
  // Headless viene rilevato e penalizzato dal reCAPTCHA v3 del CUP: HEADLESS=false in .env fa
  // girare Chromium "headed" (serve un display, vero o virtuale via Xvfb + DISPLAY) per uno score migliore.
  const headless = process.env.HEADLESS === 'false' ? false : 'new';
  const browser = await puppeteer.launch({
    headless,
    args: [`--window-size=1920,1080`, '--no-sandbox', '--disable-setuid-sandbox', ...proxyArgs],
    defaultViewport: { width: 1920, height: 1080 },
  });

  let page;
  try {
    page = await browser.newPage();
    page.setDefaultNavigationTimeout(2 * 60_000);
    page.setDefaultTimeout(2 * 60_000);

    const checkAndClickSelector = async (selector, counter = 0) => {
      if (result.error || result.transientRetry) {
        return false;
      }
      await new Promise((r) => setTimeout(r, 10_000));
      const [selectorFound] = await page.$$(selector);
      if (selectorFound) {
        await page.click(selector);
        await new Promise((r) => setTimeout(r, 10_000));
      } else {
        // Non è un errore di per sé (il CUP a volte salta un passaggio), ma senza questo log
        // un click mancato è indistinguibile da uno riuscito.
        console.log(`${ricetta} selettore non trovato: ${selector}`);
      }
      const [warning] = await page.$$('.messagifyMsg.alert-danger span');
      if (warning && counter < MAX_WARNING_RETRIES) {
        return checkAndClickSelector(selector, counter + 1);
      } else if (warning) {
        const message = (await warning.evaluate((el) => el.textContent))?.trim();
        console.log(`${ricetta} errore ${message}`);
        applyWarning(result, message);
        result.images.push(await screenshot(page));
        return false;
      }
      return true;
    };

    // Attende la pagina successiva oppure un avviso del CUP. L'avviso (es. "Impossibile recuperare
    // la ricetta dematerializzata") può comparire dopo i 10 s di attesa di checkAndClickSelector:
    // senza questo controllo il bot restava sulla pagina 1 credendosi avanti e finiva in timeout.
    const waitForPage = async (selector) => {
      const WARNING = '.messagifyMsg.alert-danger span';
      try {
        await page.waitForSelector(`${selector},${WARNING}`);
      } catch {
        console.log(`${ricetta} il CUP non ha risposto in tempo`);
        result.images.push(await screenshot(page));
        await saveDebug(page, ricetta);
        result.transientRetry = 'Il CUP non ha risposto in tempo';
        return false;
      }
      const [warning] = await page.$$(WARNING);
      if (!warning) {
        return true;
      }
      const message = (await warning.evaluate((el) => el.textContent))?.trim();
      console.log(`${ricetta} errore ${message}`);
      applyWarning(result, message);
      result.images.push(await screenshot(page));
      return false;
    };

    // PAGE 1 (insert cf+prenotazione)
    await page.goto(CUP_URL, { waitUntil: 'networkidle2' });
    await page.$eval('input.codice-fiscale-bt', (el, value) => (el.value = value), cf);
    await page.$eval('input.nreInput-bt', (el, value) => (el.value = value), ricetta);
    await new Promise((r) => setTimeout(r, 2_000));
    await checkAndClickSelector('span[aria-describedby="Avanti"],span[aria-describedby="Prosegui"] button');
    if (result.error || result.transientRetry) {
      return result;
    }

    // PAGE 2 (confirm)
    if (!(await waitForPage('.prestazioneRow'))) {
      return result;
    }
    console.log(`${ricetta} page 2`);
    const infos = await page.$$('.prestazioneRow .infoValue');
    const info = await infos[2]?.evaluate((el) => el.textContent);
    result.info = `${info}\n`;
    await checkAndClickSelector('span[aria-describedby="Avanti"],span[aria-describedby="Prosegui"] button');
    if (result.error || result.transientRetry) {
      return result;
    }

    // PAGE 3 (appointments)
    if (!(await waitForPage('[name="_ricettaelettronica_WAR_cupprenotazione_:appuntamentiForm"],.no-available'))) {
      return result;
    }
    console.log(`${ricetta} page 3`);
    result.images.push(await screenshot(page));
    await checkAndClickSelector('span[aria-describedby="Altre disponibilità"] button');
    if (result.error || result.transientRetry) {
      return result;
    }
    await page.waitForSelector('#availableAppointmentsBlock');
    result.images.push(await screenshot(page));
    const appuntamenti = await page.$$('#availableAppointmentsBlock .appuntamento');
    for (const [i, appuntamento] of appuntamenti.entries()) {
      const data = (await appuntamento.$eval('.captionAppointment-dateApp', (el) => el.textContent))
        .replace(/\n\t*/, '')
        .replace('alle ore', ' ');
      const address = (await appuntamento.$eval('.captionAppointment-address', (el) => el.getAttribute('data-address')))
        .replace('\n', '')
        .replace('null', 'N/A');
      const zip = address.split(' ').findLast((item) => /[0-9]{5}/.test(item));
      const date = parse(data, 'EEEE d MMMM yyyy HH:mm', new Date(), { locale });
      const difference = differenceInCalendarDays(date, new Date());
      if (difference === 0) {
        console.log(`${ricetta} C'è poco tempo...`);
      }
      const goodZip = new RegExp(zipFilter).test(zip); // Cerca in zone comode...
      const goodAddress = new RegExp(addressFilter, 'i').test(address); // Cerca indirizzo...
      const isGoodDate = difference > 0 && difference <= maxDays;
      const isGoodPlace = goodAddress && goodZip;
      result.appuntamenti.push({
        index: i,
        isGoodPlace,
        isGoodDate,
        date,
        address,
      });
    }
    const { images: _images, ...printable } = result;
    console.log(`Posti disponibili:`, printable);
    const [found] = result.appuntamenti
      .filter(({ isGoodDate, isGoodPlace }) => isGoodDate && isGoodPlace)
      .sort((a, b) => a.date - b.date);
    result.found = found;
    if (!result.found) {
      console.log(`${ricetta} Non ho trovato nulla`);
      return result;
    }
    console.log(`${ricetta} Ho trovato qualcosa...`);
    console.log(result.found);
    // L'elemento 0 dell'elenco è l'appuntamento già proposto: non ha "Seleziona" (solo "Altre Date"),
    // verificato su una pagina salvata del CUP. Gli altri pannelli sono fratelli diretti in
    // .disponibiliContainer, quindi nth-child(index + 1) punta al pannello giusto.
    if (result.found.index > 0) {
      console.log(`${ricetta} provo a selezionare l'elemento ${found.index}`);
      await checkAndClickSelector(
        `.disponibiliPanel:nth-child(${found.index + 1}) span[aria-describedby="Seleziona"] button`
      );
      if (result.error || result.transientRetry) {
        return result;
      }
    }
    await checkAndClickSelector('span[aria-describedby="Avanti"] button');
    if (result.error || result.transientRetry) {
      return result;
    }

    // PAGE 4 (riepilogo e conferma). Va verificato di esserci davvero: checkAndClickSelector
    // ritorna true anche se il pulsante non c'era.
    const CONFERMA = 'span[aria-describedby="Conferma"] button';
    const PRESA_VISIONE = 'span[aria-describedby="Conferma presa visione"] button';
    try {
      await page.waitForSelector(`${CONFERMA},${PRESA_VISIONE}`, { timeout: 60_000 });
    } catch {
      console.log(`${ricetta} non sono arrivato alla pagina di conferma`);
      result.images.push(await screenshot(page));
      // Nessuna prenotazione è avvenuta: si ritenta al giro successivo invece di abbandonare.
      result.transientRetry = 'Non sono arrivato alla pagina di riepilogo e conferma';
      return result;
    }
    console.log(`${ricetta} page 4`);
    result.images.push(await screenshot(page));

    // Flusso storico: si aprono le "Note" e si preme "Conferma presa visione" prima di "Conferma".
    // La presa visione però c'è solo per alcune prestazioni: se manca si va dritti a "Conferma"
    // (prima di 65adc54 il bot ciclava all'infinito, dopo abbandonava la ricerca).
    const [note] = await page.$$('span[aria-describedby="Note"] button');
    if (note) {
      console.log(`${ricetta} Note`);
      await note.click();
    }
    const presaVisione = await page
      .waitForSelector(PRESA_VISIONE, { visible: true, timeout: 10_000 })
      .catch(() => null);
    result.images.push(await screenshot(page));
    if (presaVisione) {
      console.log(`${ricetta} Presa visione`);
      await presaVisione.click();
      await new Promise((r) => setTimeout(r, 2_000));
    } else if ((await page.$$(PRESA_VISIONE)).length > 0) {
      // Presente ma mai diventato visibile: confermare ora probabilmente fallirebbe, meglio ritentare.
      console.log(`${ricetta} presa visione presente ma non cliccabile`);
      result.images.push(await screenshot(page));
      result.transientRetry = 'Il pulsante "Conferma presa visione" non è cliccabile';
      return result;
    } else {
      console.log(`${ricetta} nessuna presa visione richiesta`);
    }

    // Senza il pulsante "Conferma" la prenotazione non avviene: non va segnalata come confermata.
    try {
      await page.waitForSelector(CONFERMA, { timeout: 60_000 });
    } catch {
      console.log(`${ricetta} pulsante Conferma non trovato`);
      result.images.push(await screenshot(page));
      result.transientRetry = 'Non ho trovato il pulsante Conferma';
      return result;
    }
    await checkAndClickSelector(CONFERMA);
    if (result.error || result.transientRetry) {
      return result;
    }

    // PAGE 5 (prenotazione confermata)
    console.log(`${ricetta} page 5`);
    console.log(`${ricetta} Preso!`);
    result.images.push(await screenshot(page));
    result.confirmed = result.found;

    return result;
  } catch (error) {
    if (page) {
      await saveDebug(page, ricetta);
    }
    throw error;
  } finally {
    await browser.close().catch((error) => console.error(`${ricetta} errore chiusura browser`, error));
    if (browser.process() != null) {
      browser.process().kill('SIGINT');
    }
  }
}

export default reserve;
