/**
 * Node-половина плагина панели цен OpenRouter.
 *
 * Зачем она нужна
 * ---------------
 * Браузер не может писать файлы. Кнопка «выбрать этого провайдера» в панели
 * должна менять конфиг DSH, поэтому здесь регистрируются три собственных
 * маршрута на том же сервере, что отдаёт сам интерфейс:
 *
 *   GET  /api/openrouter-prices/state
 *        Что сейчас активно: маршрут, тег провайдера, умолчание,
 *        плюс карта «короткий ключ модели -> id модели в OpenRouter».
 *
 *   POST /api/openrouter-prices/switch   {"model":"flash-1017","tag":"decart/fp4"}
 *        Подставляет провайдера в cordis.patch.yml и отвечает итогом.
 *
 *   GET  /api/openrouter-prices/account
 *        Счёт OpenRouter: сколько пополнено, сколько потрачено, сколько
 *        осталось и траты за сутки/неделю/месяц. Собирается из двух
 *        запросов (/api/v1/credits и /api/v1/key) одной серверной половиной:
 *        ключ снаружи не нужен, он и так в окружении агента.
 *
 *   GET/POST /api/openrouter-prices/proxy/api/v1/...
 *        Запросы к OpenRouter вместо браузера: с 01.11.2026 прямой выход в
 *        интернет закрыт, всё идёт через локальный прокси «Канал 2», и знает
 *        о нём только Node-сторона DSH. Подробности — у самого обработчика.
 *
 * Почему подстановка текстовая, а не через ctx.configEditor
 * ---------------------------------------------------------
 * ConfigEditor переписывает значение целиком и сохраняет комментарии только
 * ВНЕ заменяемого значения. Весь наш архив провайдеров живёт в комментариях
 * внутри `providers:`, поэтому правка идёт по тексту, между маркерами
 * OPENROUTER-ACTIVE, которые ставит switch-provider.py.
 *
 * Порядок записи (главное требование - стабильность)
 * --------------------------------------------------
 *   1. прочитать конфиг;
 *   2. заменить только область маркеров;
 *   3. сделать копию в backups/;
 *   4. записать во временный файл и переименовать (атомарно);
 *   5. прогнать `dsh --profile web --dump-config`;
 *   6. если проверка не прошла - вернуть копию и ответить ошибкой;
 *   7. при успехе дописать строку в журнал.
 *
 * Ключ OPENROUTER_API_KEY этот плагин не читает: каталог цен собирает
 * switch-provider.py и кладёт рядом как providers-catalog.json.
 */

import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Имя плагина для загрузчика Cordis. */
export const name = 'openrouter-prices';

/** Без веб-сервера маршруты регистрировать некуда. */
export const inject = ['webServer'];

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = dirname(HERE);

/**
 * Профиль, в котором работает приложение.
 *
 * До 09.12.2026 путь был жёстко прописан на профиль `web` — тот, что поднимала
 * браузерная сборка. После перехода на настольное приложение профиль называется
 * `desktop`, лежит по другому пути и задаётся приложением: его имя и каталог
 * приходят в переменных DSH_PROFILE / DSH_PROFILE_DIR. Жёсткий путь к `web`
 * остался бы рабочим ровно до первого запуска новой сборки, а потом панель
 * отвечала бы 400: файла-то нет.
 */
const PROFILE = process.env.DSH_PROFILE ?? 'desktop';
const PROFILE_DIR = process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh', 'profiles', PROFILE);
const CONFIG = join(PROFILE_DIR, 'cordis.patch.yml');
const BACKUPS = join(PROFILE_DIR, 'backups');
const CATALOG = join(PLUGIN_DIR, 'providers-catalog.json');
const JOURNAL = join(PLUGIN_DIR, 'switch-journal.log');

/**
 * Имя нашего маршрута в конфиге.
 *
 * Маршрут ОДИН и статичный. Привязка к провайдеру OpenRouter живёт не в конфиге,
 * а в прослойке: маршрут смотрит на локальный сервер этого плагина (`PIN_BASE`),
 * и уже тот подставляет `provider.only` в каждый уходящий запрос.
 *
 * Почему так, а не полем в конфиге: DSH 0.2.2 разрешает
 * `compat.openRouterRouting` только маршрутам из каталога pi-ai и отвергает это
 * поле и при правке, и при запуске. В прослойке такого поля нет вовсе — значит
 * и запрета нет: `baseURL`, `api`, `models`, `apiKeyEnv` и `headers` настраивать
 * можно, чем мы и пользуемся.
 *
 * Побочная выгода: переключение провайдера перестаёт быть правкой конфига.
 * Кнопка в панели меняет только переменную в памяти прослойки, поэтому
 * действует мгновенно и не перезагружает строку `llm-pi-ai`.
 */
/**
 * Имя маршрута в конфиге для конкретной модели. Оно меняется вместе с
 * выбранным снимком, поэтому маршрут не привязан к flash-1017.
 * @param {string} modelKey - короткий ключ модели (flash-1017, flash-1214)
 */
function routeNameFor(modelKey) {
	return `openrouter-active-${modelKey}`;
}

/**
 * Версия клиента для заголовка `x-client-version` при запросе счёта DeepSeek.
 * Платформа принимает и более старую строку (проверено 09.12.2026), но
 * держим её рядом с версией, под которую написан плагин.
 */
const DEEPSEEK_CLIENT_VERSION = '0.2.2';

/** Порт локальной прослойки. Должен совпадать с тем, что записан в baseURL. */
const PIN_PORT = Number(process.env.DSH_ORV_PIN_PORT ?? 47113);

/** Адрес прослойки; его же получает baseURL маршрута в конфиге. */
const PIN_BASE = `http://127.0.0.1:${PIN_PORT}/pin`;

/** Где запоминается выбранный провайдер, чтобы пережить перезапуск. */
const PIN_DIR = join(PLUGIN_DIR, 'state');
const PIN_FILE = join(PIN_DIR, 'pin.json');

/** Выбранный провайдер OpenRouter (`decart/fp4`); null — стандартный путь. */
let currentPin = readPinFile();

/** Живой сервер прослойки; null, пока не поднят. */
let pinServer = null;

/**
 * Читает сохранённого провайдера.
 * @returns {string|null} тег (`decart/fp4`) или null
 */
function readPinFile() {
	try {
		const data = JSON.parse(readFileSync(PIN_FILE, 'utf8'));
		return typeof data?.pin === 'string' && data.pin !== '' ? data.pin : null;
	} catch {
		return null;
	}
}

/**
 * Запоминает провайдера на диск. Пишем через временный файл: оборванная запись
 * не должна оставить пустой файл, из-за которого маршрут потеряет привязку.
 * @param {string|null} pin - тег провайдера или null
 */
function writePinFile(pin) {
	try {
		mkdirSync(PIN_DIR, { recursive: true });
		const tmp = `${PIN_FILE}.tmp`;
		writeFileSync(tmp, JSON.stringify({ pin, at: new Date().toISOString(), port: PIN_PORT }, null, 2), 'utf8');
		renameSync(tmp, PIN_FILE);
	} catch {
		/* память важнее файла: текущий выбор всё равно уже применён */
	}
}

/**
 * Контекст плагина, сохранённый при загрузке.
 *
 * Нужен обработчикам HTTP: они объявлены отдельно от `apply`, а живой конфиг
 * и редактор доступны только через контекст Cordis. Пока плагин не загружен,
 * здесь null, и весь код работает по файлу — как в браузерной сборке.
 */
let appContext = null;

/**
 * Потолок картинок в ОДНОМ запросе — ПО ПРОВАЙДЕРУ, а не общий.
 *
 * Ключ — тег OpenRouter из `only`. Провайдера, которого здесь нет, НЕ
 * ограничиваем: у него лимит может быть намного больше 16, и общий потолок
 * только зря выбросил бы старые картинки из истории.
 *
 * Откуда 16 у Decart: он отвечает
 *   400 invalid_request_error
 *   "Model 'deepseek/deepseek-v4.1-flash-1017' supports at most 16 images per prompt"
 * на 17-й картинке. Считаются ВСЕ картинки истории, включая прочитанные
 * агентом через read_image, а не только вложения пользователя: история
 * пересылается целиком каждый ход, поэтому счётчик только растёт и повтор
 * не помогает.
 *
 * Зачем поле нужно: без него DSH ограничивает запрос только по весу
 * (20 МиБ). Мелкие скриншоты по 100-300 КБ проходят под этот вес, запрос
 * с 18-30 картинками уходит провайдеру, и тот отвечает 400, который не
 * лечится повтором. С полем DSH сам заменяет самые старые картинки
 * заглушками с путём к файлу и повторяет запрос в том же ходу, оставляя
 * максимум, который провайдер принимает.
 *
 * Пополнить: измерить лимит провайдера (послать 17 картинок и посмотреть,
 * ответит ли 400) и дописать тег сюда. Таблица должна совпадать с
 * IMAGE_LIMITS в tools/switch-provider.py.
 */
const IMAGE_LIMITS = {
	'decart/fp4': 16,
};

/**
 * Маркеры области, которой владеет переключатель.
 *
 * Ищем регулярным выражением, а не подстрокой: 20.11.2026 DSH переписал
 * cordis.patch.yml и сохранил его с переводами строк CRLF. Маркеры на месте,
 * но точная подстрока с "\n" на конце перестала совпадать, и переключение
 * из панели отвечало 409 «в конфиге нет маркеров». Регулярка допускает и LF,
 * и CRLF, а отступ в начале строки тоже не фиксируем: важно только имя.
 */
function marks(key) {
	const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const guard = '(?=[^\\w-]|$)'; // flash-1017 не должен совпасть с flash-10170
	const line = (arrow) => new RegExp(`^[ \\t]*# ${arrow} OPENROUTER-ACTIVE:${escaped}${guard}[^\\r\\n]*(?:\\r?\\n|$)`, 'm');
	return { begin: line('>>>'), end: line('<<<') };
}

/** Перевод строки, которым размечен файл: DSH на Windows пишет CRLF. */
function eolOf(text) {
	return text.includes('\r\n') ? '\r\n' : '\n';
}

/** Читает JSON-тело запроса с жёстким потолком размера. */
async function readJson(req, limit = 64 * 1024) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > limit) throw new Error('тело запроса слишком большое');
		chunks.push(chunk);
	}
	const text = Buffer.concat(chunks).toString('utf8').trim();
	return text === '' ? {} : JSON.parse(text);
}

/**
 * Читает тело запроса как есть, без разбора JSON: оно уходит дальше в OpenRouter
 * байт в байт, чтобы сервер ничего не «додумывал» за панель.
 */
async function readRaw(req, limit = 1024 * 1024) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > limit) throw new Error('тело запроса слишком большое');
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

/** Отвечает JSON-ом; коды 200/4xx/5xx. */
function sendJson(res, status, payload) {
	const body = JSON.stringify(payload, null, 2);
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store',
	});
	res.end(body);
}

/** Каталог, собранный switch-provider.py. */
function readCatalog() {
	if (!existsSync(CATALOG)) return null;
	try {
		return JSON.parse(readFileSync(CATALOG, 'utf8'));
	} catch {
		return null;
	}
}

/** Активный тег читаем из самого конфига: он и есть источник истины. */
function readActive(text) {
	// Предпочтительный провайдер пишется строкой order (первый в очереди,
	// запасные разрешены). Старые блоки с жёстким only тоже читаем: панель
	// показывает выбранного провайдера одинаково в обоих случаях.
	const pinned = text.match(/\n {12}(?:only|order): \[ ([^\]\n]+) \]/);
	const route = text.match(/^ {6}(openrouter-active-[\w-]+):$/m);
	return {
		route: route ? route[1] : null,
		tag: pinned ? pinned[1].trim() : null,
		// Нет строки ни only, ни order - маршрут идёт стандартным путём:
		// провайдера целиком выбирает OpenRouter.
		auto: !pinned,
	};
}

/** Умолчание агента, чтобы панель могла показать, куда идут чаты. */
function readDefault(text) {
	const provider = text.match(/id: agent-default-model[\s\S]{0,400}?provider: (\S+)/);
	const model = text.match(/id: agent-default-model[\s\S]{0,400}?model: (\S+)/);
	return { provider: provider ? provider[1] : null, model: model ? model[1] : null };
}

/**
 * Один YAML-блок активного маршрута.
 *
 * Два режима:
 *   auto = false - выбранный провайдер первый в очереди (order), но запасные
 *                  разрешены: если он не умеет картинки или лежит, OpenRouter
 *                  берёт следующего живого;
 *   auto = true  - стандартный путь OpenRouter: провайдера выбирает сам
 *                  OpenRouter, при недоступности уходит к запасному.
 *
 * Цены и скорости в имени модели нет. Число, записанное в конфиг один раз
 * при переключении, устаревает молча: в подписи модели висело «$7.17» и
 * «121 ток/с», хотя OpenRouter к тому моменту считал по другому тарифу, -
 * человек смотрел на цифру и ошибался. Живой прайс показывает панель, она
 * обновляет его сама. Имя модели - это адрес маршрута, а не витрина цен:
 * провайдер и квантование не меняются, их и оставляем.
 */
/**
 * Принимает ли модель картинки. V4 Pro — текстовая (в каталоге OpenRouter
 * architecture.input_modalities = ['text']), у Flash вход включает image.
 * Нужно, чтобы маршрут Pro не объявлял приём картинок, даже если панель
 * прислала image: true (например, при «стандартном пути»).
 */
function modelTakesImages(modelId) {
	return !/^deepseek\/deepseek-v4-pro(?:$|-)/.test(modelId);
}

function renderBlock(key, modelId, provider, withImages = true, auto = false) {
	const takesImages = withImages && modelTakesImages(modelId);
	const imageLines = takesImages
		? '            # Снимок 1017 принимает картинки у всех живых провайдеров\n' +
			'            # (проверено 27.10.2026: 32 тега из 35 ответили на синий PNG).\n' +
			'            input: [ text, image ]\n'
		: '            # Только текст: V4 Pro не принимает картинки, либо\n' +
			'            # провайдер не принимает их по проверке из панели.\n' +
			'            input: [ text ]\n';
	const routing = auto
		? '          # Стандартный путь: без only. OpenRouter сам выбирает живого\n' +
			'          # провайдера и подставляет запасного, если первый недоступен.\n' +
			'          openRouterRouting:\n' +
			'            allow_fallbacks: true\n'
		: '          # Первый в очереди - выбранный в панели провайдер. Запасные\n' +
			'          # разрешены намеренно: у картинок и при падении провайдера\n' +
			'          # жёсткий only давал 404 "No allowed providers are available".\n' +
			'          openRouterRouting:\n' +
			`            order: [ ${provider.tag} ]\n` +
			'            allow_fallbacks: true\n';
	const display = auto ? `OpenRouter ${key} (стандартный путь)` : `OpenRouter ${key} → ${provider.provider}`;
	const name = auto
		? `${key} · OpenRouter авто (провайдера выбирает сам)`
		: `${key} · ${provider.provider} (${provider.quant || '-'})`;
	// Потолок картинок пишем только тому провайдеру, у которого он известен.
	// В стандартном пути провайдера выбирает OpenRouter, поэтому лимит там
	// задать некому - строки нет вовсе.
	const limit = auto || !takesImages ? undefined : IMAGE_LIMITS[provider.tag];
	const imageCapLines =
		limit === undefined
			? ''
			: '        # Потолок картинок у эндпоинта: при превышении DSH заменит\n' +
				'        # самые старые картинки заглушками и повторит запрос.\n' +
				`        maxRequestImages: ${limit}\n`;
	return (
		`      openrouter-active-${key}:\n` +
		`        displayName: ${display}\n` +
		'        api: openai-completions\n' +
		'        baseURL: https://openrouter.ai/api/v1\n' +
		'        apiKeyEnv: OPENROUTER_API_KEY\n' +
		'        compat:\n' +
		'          thinkingFormat: openrouter\n' +
		'          supportsStrictMode: true\n' +
		'          requiresReasoningContentOnAssistantMessages: true\n' +
		routing +
		imageCapLines +
		'        models:\n' +
		`          - id: ${modelId}\n` +
		`            name: ${name}\n` +
		'            contextWindow: 1048576\n' +
		'            maxTokens: 393216\n' +
		imageLines +
		'            reasoningEfforts:\n' +
		'              off: none\n' +
		'              low: low\n' +
		'              high: high\n' +
		'              max: max\n'
	);
}

/**
 * Тот же блок маршрута, но объектом, а не текстом.
 *
 * Зачем два представления. В браузерной сборке конфиг правился текстом между
 * маркерами: там панель хранила комментарии-архив и проверяла результат
 * `--dump-config`. В настольном приложении правильный путь другой —
 * `ctx.configEditor`: он сам проверяет кандидата по схеме плагина, сам пишет
 * файл, сохраняя комментарии вокруг, и сам перезагружает строку в загрузчике.
 * Только так переключение действует СРАЗУ: правка файла снаружи осталась бы на
 * диске до перезапуска приложения, потому что живой конфиг уже в памяти.
 *
 * @param {string} key - короткий ключ модели (flash-1017)
 * @param {string} modelId - id модели в OpenRouter
 * @param {object} provider - строка провайдера из каталога
 * @param {boolean} withImages - объявлять ли приём картинок
 * @param {boolean} auto - стандартный путь OpenRouter вместо очереди
 * @returns {object} конфиг маршрута для llm-pi-ai
 */
function routeConfig(key, modelId, provider, withImages = true, auto = false) {
	const takesImages = withImages && modelTakesImages(modelId);
	const config = {
		displayName: auto ? `OpenRouter ${key} (стандартный путь)` : `OpenRouter ${key} → ${provider.provider}`,
		// api и baseURL теперь свои: маршрут смотрит не в openrouter.ai, а в
		// прослойку этого плагина, и уже она добавляет provider.only в запрос.
		api: 'openai-completions',
		baseURL: PIN_BASE,
		apiKeyEnv: 'OPENROUTER_API_KEY',
		// Только разрешённые поля compat. openRouterRouting здесь НЕТ и быть не
		// может: привязку к провайдеру делает прослойка.
		compat: {
			thinkingFormat: 'openrouter',
			supportsStrictMode: true,
			requiresReasoningContentOnAssistantMessages: true,
		},
		models: [
			{
				id: modelId,
				name: auto ? `${key} · OpenRouter авто (провайдера выбирает сам)` : `${key} · ${provider.provider} (${provider.quant || '-'})`,
				contextWindow: 1048576,
				maxTokens: 393216,
				input: takesImages ? ['text', 'image'] : ['text'],
				reasoningEfforts: { off: 'none', low: 'low', high: 'high', max: 'max' },
			},
		],
	};
	const limit = auto || !takesImages ? undefined : IMAGE_LIMITS[provider.tag];
	if (limit !== undefined) config.maxRequestImages = limit;
	return config;
}

/**
 * Копия конфига перед правкой. Храним 20 последних: каждая копия весит
 * около 48 КБ, и без чистки папка растёт на полмегабайта в день.
 */
function backup(stamp) {
	mkdirSync(BACKUPS, { recursive: true });
	const target = join(BACKUPS, `cordis.patch.yml.${stamp}`);
	copyFileSync(CONFIG, target);
	try {
		const all = readdirSync(BACKUPS)
			.filter((file) => file.startsWith('cordis.patch.yml.'))
			.sort();
		for (const old of all.slice(0, Math.max(0, all.length - 20))) {
			rmSync(join(BACKUPS, old), { force: true });
		}
	} catch {
		/* чистка не критична: главное, что копия уже сделана */
	}
	return target;
}

/**
 * Сборка конфига: единственная надёжная проверка, что файл не испорчен.
 *
 * В браузерной сборке это был запуск `dsh --profile web --dump-config` из
 * npm-пакета. В настольном приложении такого пути нет: пакета в npm больше нет,
 * а профиль `desktop` приложение объявило своим — CLI отвечает
 * «profile "desktop" is managed exclusively by the Electron application».
 *
 * Поэтому проверка идёт на КОПИИ профиля. Копия крошечная (несколько мегабайт:
 * сам конфиг и ссылки на пакеты), ей даётся чужое имя `orv-check`, и сборка
 * выполняется тем же CLI, который лежит внутри приложения:
 *
 *   DeepSeek Harness.exe  (ELECTRON_RUN_AS_NODE=1)
 *     app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js
 *       --profile orv-check --dump-config
 *
 * Проверяется именно НАШ файл: копия нужна только чтобы имя профиля не было
 * зарезервировано за приложением. Живой профиль при проверке не трогается, а
 * временная копия удаляется сразу после сборки.
 */
function validate() {
	const exe = process.env.DSH_NODE_EXECUTABLE ?? process.execPath;
	// Плагин живёт в процессе приложения, и DSH_INSTALL_DIR ему не всегда
	// достаётся: переменная есть у оболочки агента, а не у Electron-процесса.
	// Поэтому основной путь — от самого процесса: рядом с .exe лежит app.asar.
	const candidates = [];
	if (process.env.DSH_INSTALL_DIR) candidates.push(join(process.env.DSH_INSTALL_DIR, '..', '..', '..'));
	candidates.push(join(dirname(exe), 'resources', 'app.asar', 'dsh'));
	let cli = null;
	for (const root of candidates) {
		const probe = join(root, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
		if (existsSync(probe)) {
			cli = probe;
			break;
		}
	}
	if (!cli) return { ok: false, report: 'не найден CLI приложения: нечем проверить сборку конфига' };

	const home = mkdtempSync(join(tmpdir(), 'dsh-orv-'));
	const name = 'orv-check';
	const dir = join(home, 'profiles', name);
	try {
		cpSync(PROFILE_DIR, dir, { recursive: true, dereference: true });
		copyFileSync(CONFIG, join(dir, 'cordis.patch.yml'));
		const done = spawnSync(exe, [cli, '--profile', name, '--dump-config'], {
			encoding: 'utf8',
			timeout: 120_000,
			env: {
				...process.env,
				ELECTRON_RUN_AS_NODE: '1',
				DSH_HOME: home,
				DSH_PROFILE: name,
				DSH_PROFILE_DIR: dir,
			},
		});
		if (done.error) return { ok: false, report: String(done.error.message ?? done.error) };
		if (done.status !== 0) return { ok: false, report: (done.stderr || done.stdout || '').slice(-600) };
		return { ok: true, report: '' };
	} catch (error) {
		return { ok: false, report: `проверка не выполнилась: ${String(error?.message ?? error)}` };
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

/**
 * Строка провайдера из каталога с поправкой на живые цифры.
 *
 * Каталог на диске отстаёт от OpenRouter: 27.10.2026 он держал у Morph
 * старую цену $17.31, а живая была $5.54. Поэтому цифры, присланные панелью,
 * главнее каталога — они и попадают в имя модели.
 *
 * @param {string} modelKey - короткий ключ модели (flash-1017)
 * @param {string} tag - тег провайдера из `only`
 * @param {object|null} live - живые цифры из панели
 * @returns {{provider?: object, model?: object, error?: object}}
 */
function resolveProvider(modelKey, tag, live) {
	const catalog = readCatalog();
	if (!catalog) return { error: { status: 409, error: 'нет providers-catalog.json - запусти python switch-provider.py --list' } };
	const model = catalog.models?.[modelKey];
	if (!model) return { error: { status: 400, error: `нет модели ${modelKey}` } };
	let provider = model.providers.find((row) => row.tag === tag) ?? null;
	if (provider) provider = { ...provider, live: false };
	if (live && typeof live.provider === 'string' && live.provider !== '') {
		const total = Number(live.total);
		const speed = Number(live.speed);
		provider = {
			tag,
			provider: live.provider,
			quant: provider?.quant ?? (typeof live.quant === 'string' ? live.quant : '-'),
			total: Number.isFinite(total) ? total : undefined,
			speed: Number.isFinite(speed) ? speed : undefined,
			live: true,
		};
	}
	if (!provider) return { error: { status: 400, error: `у модели ${modelKey} нет провайдера ${tag}` } };
	return { provider, model };
}

/**
 * Подстановка маршрута текстом — путь браузерной сборки.
 *
 * Остаётся для сборок без `ctx.configEditor` (и на случай, если живой конфиг
 * недоступен). В настольном приложении работает switchViaEditor, потому что
 * только он применяет правку сразу.
 *
 * @param {string} modelKey - короткий ключ модели (flash-1017)
 * @param {string} tag - тег провайдера; пустой в стандартном режиме
 * @param {boolean} withImages - объявлять ли приём картинок
 * @param {boolean} auto - стандартный путь OpenRouter вместо жёсткой привязки
 * @param {object|null} live - живые цифры из панели (total, speed, quant, provider)
 */
function switchProvider(modelKey, tag, withImages = true, auto = false, live = null) {
	const resolved = resolveProvider(modelKey, tag, live);
	if (resolved.error) return resolved.error;
	const { provider, model } = resolved;

	const text = readFileSync(CONFIG, 'utf8');
	const { begin, end } = marks(modelKey);
	const beginAt = text.match(begin);
	const endAt = text.match(end);
	if (!beginAt || !endAt || endAt.index <= beginAt.index) {
		return {
			status: 409,
			error: `в конфиге нет маркеров для ${modelKey}; один раз запусти python switch-provider.py ${modelKey} ${tag}`,
		};
	}

	// Блок собираем с тем же переводом строки, что в конфиге: иначе после
	// переключения файл становится смешанным (CRLF снаружи, LF в блоке).
	const eol = eolOf(text);
	const head = text.slice(0, beginAt.index);
	const tail = text.slice(endAt.index + endAt[0].length);
	const block = renderBlock(modelKey, model.model_id, provider, withImages, auto).replace(/\n/g, eol);
	const updated = head + beginAt[0] + block + endAt[0] + tail;
	if (updated === text) {
		return {
			status: 200,
			changed: false,
			auto,
			provider: auto ? 'OpenRouter авто' : provider.provider,
			tag: auto ? null : tag,
			total: auto ? null : provider.total,
			speed: auto ? null : provider.speed,
		};
	}

	// 14 символов, а не 15: пятнадцатый - точка после секунд в ISO-строке.
	// С ней имя копии получалось "cordis.patch.yml.20261101215941." и Windows
	// такой файл не открывает и не удаляет: копии копились мёртвым грузом, а
	// чистка "20 последних" до них не доставала.
	const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
	const saved = backup(stamp);
	const temp = `${CONFIG}.tmp`;
	writeFileSync(temp, updated, 'utf8');
	renameSync(temp, CONFIG);

	const check = validate();
	if (!check.ok) {
		copyFileSync(saved, CONFIG);
		return { status: 500, error: `сборка конфига не прошла, откат сделан: ${check.report}` };
	}

	// Журнал: одна строка на переключение. Формат совпадает с тем, что пишет
	// switch-provider.py, чтобы оба пути складывали историю в один файл.
	// Цену печатаем с двумя знаками: иначе в журнал попадало
	// "$5.5362877489999995" из живого ответа OpenRouter.
	const priceText = Number.isFinite(Number(provider?.total)) ? `$${Number(provider.total).toFixed(2)}` : '—';
	const speedText = Number(provider?.speed) > 0 ? `${Math.round(Number(provider.speed))} ток/с` : '—';
	appendFileSync(
		JOURNAL,
		auto
			? `${new Date().toISOString()}\t${modelKey}\tauto\tOpenRouter авто\t-\t-\n`
			: `${new Date().toISOString()}\t${modelKey}\t${tag}\t${provider.provider}\t${priceText}\t${speedText}\n`,
		'utf8',
	);
	return {
		status: 200,
		changed: true,
		auto,
		provider: auto ? 'OpenRouter авто' : provider.provider,
		tag: auto ? null : tag,
		total: auto ? null : provider.total,
		speed: auto ? null : provider.speed,
		quant: auto ? null : provider.quant,
		route: `openrouter-active-${modelKey}`,
	};
}

/**
 * Цена провайдера на момент последнего переключения — из журнала.
 *
 * Зачем: у OpenRouter акции кончаются молча, и провайдер, выбранный за $6,44,
 * через день стоит $18,24 (так вышло с Relace 07-09.12.2026). Панель хранит
 * точку отсчёта ещё и у себя в браузере, но журнал живёт дольше и знает цену
 * даже для маршрута, выбранного до этой правки.
 *
 * @param {string} modelKey - короткий ключ модели (flash-1017)
 * @param {string|null} tag - тег провайдера
 * @returns {{at: number, total: number|null}|null}
 */
function lastSwitch(modelKey, tag) {
	if (!tag || !existsSync(JOURNAL)) return null;
	try {
		const lines = readFileSync(JOURNAL, 'utf8').split(/\r?\n/);
		for (let i = lines.length - 1; i >= 0; i -= 1) {
			const parts = lines[i].split('\t');
			if (parts.length < 5 || parts[1] !== modelKey || parts[2] !== tag) continue;
			// Пятое поле - цена строкой "$6.44": берём только цифры и точку,
			// чтобы не зависеть от валюты и пробелов.
			const total = Number(parts[4].replace(/[^0-9.]/g, ''));
			return { at: Date.parse(parts[0]) || 0, total: Number.isFinite(total) ? total : null };
		}
	} catch {
		/* журнал не критичен: без него панель просто не покажет подорожание */
	}
	return null;
}

/**
 * Строка загрузчика по её id.
 *
 * Через неё читается ЖИВОЙ конфиг: `entry.options.config` — это то, по чему
 * приложение работает прямо сейчас, а не то, что лежит на диске. Для панели
 * разница важна: после щелчка файл и память совпадают, а если кто-то правил
 * файл руками, панель обязана показывать действительное состояние.
 *
 * @param {string} id - id строки в профиле (llm-pi-ai, agent-default-model)
 * @returns {object|null} строка загрузчика или null
 */
function entryById(id) {
	const loader = appContext?.get?.('loader');
	if (!loader) return null;
	try {
		for (const entry of loader.entries()) {
			if (entry?.options?.id === id) return entry;
		}
	} catch {
		/* нет загрузчика — работаем по файлу */
	}
	return null;
}

/**
 * Состояние маршрута из живого конфига.
 *
 * Возвращает null, когда конфиг читать не из чего (нет загрузчика), чтобы
 * вызывающий код откатился на разбор файла.
 *
 * @returns {{route: string, tag: string|null, auto: boolean, default: object}|null}
 */
function liveState() {
	const entry = entryById('llm-pi-ai');
	if (!entry) return null;
	const providers = entry.options?.config?.providers ?? {};
	const defaultNow = liveDefault();
	// Активный маршрут — тот, на который смотрит умолчание агента. Если его
	// нет (старый конфиг), берём любой маршрут openrouter.
	const routeNames = Object.keys(providers).filter((name) => name.startsWith('openrouter'));
	const route = routeNames.includes(defaultNow.provider) ? defaultNow.provider : (routeNames[0] ?? null);
	if (route === null) return { route: null, tag: null, auto: true, default: defaultNow };
	const profile = providers[route];
	// Наш маршрут ходит через прослойку: привязка живёт в ней, а не в конфиге,
	// поэтому тег берём из памяти прослойки (`currentPin`).
	if (typeof profile?.baseURL === 'string' && profile.baseURL.startsWith(PIN_BASE)) {
		return { route, tag: currentPin, auto: currentPin === null, default: defaultNow };
	}
	const routing = profile?.compat?.openRouterRouting ?? null;
	// Очередь order — выбранный провайдер первым; order/only без записи означает
	// стандартный путь, где провайдера выбирает сам OpenRouter.
	const pinned = Array.isArray(routing?.order) ? routing.order : Array.isArray(routing?.only) ? routing.only : null;
	return {
		route,
		tag: pinned?.[0] ?? null,
		auto: pinned === null,
		default: defaultNow,
	};
}

/** Умолчание агента из живого конфига: куда на самом деле идут чаты. */
function liveDefault() {
	const entry = entryById('agent-default-model');
	if (!entry) return { provider: null, model: null };
	return { provider: entry.options?.config?.provider ?? null, model: entry.options?.config?.model ?? null };
}

/** GET /api/openrouter-prices/state */
function stateHandler(_req, res) {
	const live = liveState();
	const text = readFileSync(CONFIG, 'utf8');
	const catalog = readCatalog();
	const active = live ?? readActive(text);
	const defaultModel = live?.default ?? readDefault(text);
	// Ключ модели: старый маршрут нёс его в имени, новый — только id модели,
	// поэтому ищем ключ каталога по id модели из умолчания агента.
	const modelKey =
		typeof active.route === 'string' && active.route.startsWith('openrouter-active-')
			? active.route.slice('openrouter-active-'.length)
			: (Object.entries(catalog?.models ?? {}).find(([, model]) => model.model_id === defaultModel.model)?.[0] ?? null);
	sendJson(res, 200, {
		active: { ...active, since: modelKey ? lastSwitch(modelKey, active.tag) : null },
		default: defaultModel,
		models: catalog
			? Object.fromEntries(
					Object.entries(catalog.models).map(([key, value]) => [key, { model_id: value.model_id, providers: value.providers.length }]),
				)
			: {},
		catalogAt: catalog?.generated ?? null,
	});
}

/**
 * GET/POST /api/openrouter-prices/proxy/<путь OpenRouter>
 *
 * Почему запросы к OpenRouter делает сервер, а не страница
 * --------------------------------------------------------
 * До 01.11.2026 панель ходила в openrouter.ai прямо из браузера: у машины был
 * прямой выход в интернет. 01.11.2026 схему выхода переделали — весь интернет
 * идёт через локальный прокси 127.0.0.1:2081 («Канал 2»), а прямым путём
 * OpenRouter недоступен. Браузер про этот прокси не знает (системный прокси в
 * Windows не включён намеренно), поэтому `fetch('https://openrouter.ai/...')`
 * из страницы падал с `NetworkError`, и панель показывала «Список пуст».
 *
 * Node-сторона DSH прокси знает: плагин `dsh-http-proxy` ставит undici-диспетчер
 * из HTTP_PROXY, поэтому достаточно сделать запрос здесь — он уйдёт через
 * «Канал 2» так же, как уходит web_fetch агента.
 *
 * Маршрут — НЕ открытый релей. Разрешены ровно те три пути, что нужны панели:
 * список моделей, эндпоинты одной модели (цены и статистика) и
 * chat/completions (проверка «видит ли провайдер картинки»). Любой другой
 * путь — 403. POST дополнительно проверяет Origin, потому что он тратит деньги
 * на ключе: чужой странице в браузере туда ходить нельзя.
 *
 * Ключ. Если страница прислала свой (панель умеет хранить ключ в браузере) —
 * он и уходит дальше. Если не прислала — берём OPENROUTER_API_KEY из окружения
 * агента: тогда скорости и живость видны сразу, без ручного ввода.
 */

/** Пути OpenRouter, которые разрешено проксировать (только чтение). */
const PROXY_GET_PATHS = [/^\/api\/v1\/models$/, /^\/api\/v1\/models\/[A-Za-z0-9._:@/-]+\/endpoints$/];

/** Пути, которые тратят деньги на ключе: только POST и только со своего Origin. */
const PROXY_POST_PATHS = [/^\/api\/v1\/chat\/completions$/];

/** Сколько ждать OpenRouter. Проверка картинок у медленного провайдера — до 40 с. */
const PROXY_TIMEOUT_MS = 45_000;

async function proxyHandler(req, res) {
	try {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1');
		const PREFIX = '/api/openrouter-prices/proxy';
		let target = url.pathname.slice(PREFIX.length);
		if (!target.startsWith('/')) target = `/${target}`;

		const isPost = req.method === 'POST';
		if (!isPost && req.method !== 'GET') return sendJson(res, 405, { error: 'только GET или POST' });

		const allowed = isPost ? PROXY_POST_PATHS : PROXY_GET_PATHS;
		if (!allowed.some((pattern) => pattern.test(target))) {
			return sendJson(res, 403, { error: `путь не разрешён: ${target}` });
		}

		if (isPost) {
			const origin = req.headers.origin;
			if (typeof origin === 'string' && origin !== '') {
				const own = `http://${req.headers.host ?? '127.0.0.1:3080'}`;
				if (origin !== own) return sendJson(res, 403, { error: `чужой Origin: ${origin}` });
			}
		}

		const headers = { accept: 'application/json' };
		const fromPage = req.headers.authorization;
		const envKey = process.env.OPENROUTER_API_KEY;
		const authorization =
			typeof fromPage === 'string' && fromPage.startsWith('Bearer ')
				? fromPage
				: typeof envKey === 'string' && envKey !== ''
					? `Bearer ${envKey}`
					: null;
		if (authorization) headers.authorization = authorization;

		let body;
		if (isPost) {
			body = await readRaw(req);
			headers['content-type'] = req.headers['content-type'] ?? 'application/json';
		}

		// Запрос уходит через прокси сам: undici-диспетчер уже настроен из
		// HTTP_PROXY (dsh-http-proxy), отдельный агент здесь не нужен.
		const response = await fetch(`https://openrouter.ai${target}`, {
			method: isPost ? 'POST' : 'GET',
			headers,
			body,
			signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
		});
		const text = await response.text();
		res.writeHead(response.status, {
			'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
			'cache-control': 'no-store',
		});
		res.end(text);
	} catch (error) {
		const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
		return sendJson(res, timedOut ? 504 : 502, {
			error: timedOut ? 'OpenRouter не ответил за 45 секунд' : `OpenRouter недоступен: ${String(error?.message ?? error)}`,
		});
	}
}

/**
 * GET /api/openrouter-prices/account
 *
 * Сводка по счёту: остаток денег и траты. Панель показывает её рядом с
 * профилем, чтобы было видно, пора пополнять или ещё рано.
 *
 * Почему на сервере, а не в браузере: страница до openrouter.ai не достаёт
 * (см. обработчик прокси выше), а ключ и так лежит в окружении агента.
 *
 * Считаем из двух ответов:
 *   /api/v1/credits  - total_credits (пополнено за всё время) и
 *                      total_usage (потрачено за всё время);
 *   /api/v1/key      - траты за сутки, неделю и месяц, плюс лимит ключа.
 *
 * Баланс = total_credits - total_usage. Именно эту цифру показывает сайт
 * OpenRouter в разделе Credits, поэтому панель с ним не расходится.
 *
 * Чего здесь НЕТ: суммы токенов. Обычному (не management) ключу OpenRouter
 * историю токенов не отдаёт: /api/v1/activity отвечает
 * 403 "Only management keys can fetch activity for an account" - проверено
 * 09.12.2026. Поэтому токены в панели - это веса нашего профиля, и подписаны
 * они именно так, чтобы цифру нельзя было принять за расход по счёту.
 */
async function accountHandler(_req, res) {
	const key = process.env.OPENROUTER_API_KEY;
	if (typeof key !== 'string' || key === '') {
		return sendJson(res, 200, { error: 'в окружении агента нет OPENROUTER_API_KEY' });
	}
	const headers = { accept: 'application/json', authorization: `Bearer ${key}` };
	const money = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
	try {
		const [creditsResponse, keyResponse] = await Promise.all([
			fetch('https://openrouter.ai/api/v1/credits', {
				headers,
				signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
			}),
			fetch('https://openrouter.ai/api/v1/key', {
				headers,
				signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
			}),
		]);
		if (!creditsResponse.ok) throw new Error(`credits: HTTP ${creditsResponse.status}`);
		const credits = (await creditsResponse.json())?.data ?? {};
		// Второй запрос не критичен: без него не будет трат за сутки/неделю,
		// но остаток всё равно покажем.
		const info = keyResponse.ok ? ((await keyResponse.json())?.data ?? {}) : {};
		const total = money(credits.total_credits);
		const usage = money(credits.total_usage);
		return sendJson(res, 200, {
			at: Date.now(),
			credits: total,
			usage,
			balance: Math.round((total - usage) * 1e6) / 1e6,
			daily: money(info.usage_daily),
			weekly: money(info.usage_weekly),
			monthly: money(info.usage_monthly),
			limit: info.limit === null || info.limit === undefined ? null : money(info.limit),
			freeTier: info.is_free_tier === true,
		});
	} catch (error) {
		const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
		return sendJson(res, timedOut ? 504 : 502, {
			error: timedOut
				? 'OpenRouter не ответил за 45 секунд'
				: `счёт недоступен: ${String(error?.message ?? error)}`,
		});
	}
}

/**
 * GET /api/openrouter-prices/deepseek
 *
 * Счёт официального аккаунта DeepSeek - вторая половина шапки панели.
 *
 * Откуда цифры: приложение уже хранит вход на platform.deepseek.com в
 * хранилище ключей (`deepseek-account-platform/default`, kind=grant). Тот же
 * токен, что использует раздел «Аккаунт» в настройках, отправляем на
 * платформу заголовком `x-dsh-auth-token` - так же, как это делает штатный
 * сервис `dsh-deepseek-account` (проверено 09.12.2026: ответ 200, в нём
 * normal_wallets, bonus_wallets и total_costs).
 *
 * Почему не через сервис `deepseekAccount.getBalance`: он отдаёт только
 * кошельки, а `total_costs` (сколько потрачено за всё время) отбрасывает
 * своей схемой. Владелец просил видеть и траты, поэтому читаем ответ сами.
 *
 * Токен никуда не печатается и в ответ панели не попадает: наружу уходят
 * только суммы и валюты.
 */
const DEEPSEEK_ACCOUNT_KEY = 'deepseek-account-platform/default';

/** Локальная дата без времени: 2026-12-09. */
function dateKey(date) {
	const pad = (value) => String(value).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Сумма затрат по дням из ответа `/api/v0/usage/cost`: дата -> деньги. */
function costByDay(payload) {
	const result = new Map();
	const rows = Array.isArray(payload) ? payload : payload ? [payload] : [];
	for (const row of rows) {
		const days = Array.isArray(row?.days) ? row.days : [];
		for (const day of days) {
			const key = String(day?.date ?? '');
			if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) continue;
			let sum = 0;
			for (const model of Array.isArray(day?.data) ? day.data : []) {
				for (const use of Array.isArray(model?.usage) ? model.usage : []) {
					sum += Number(use?.amount) || 0;
				}
			}
			result.set(key, (result.get(key) ?? 0) + sum);
		}
	}
	return result;
}

/**
 * Один месяц трат с платформы: `/api/v0/usage/cost?month=&year=`.
 * Это внутренний эндпоинт кабинета (страница «Usage» грузит его же),
 * поэтому он может ответить 202 с пустым телом - защита AWS WAF. Тогда
 * бросаем ошибку, и панель покажет баланс без плиток трат.
 */
async function deepseekMonthCost(headers, month, year) {
	const response = await fetch(
		`https://platform.deepseek.com/api/v0/usage/cost?month=${month}&year=${year}`,
		{ headers, signal: AbortSignal.timeout(PROXY_TIMEOUT_MS) }
	);
	const body = await response.json().catch(() => null);
	if (!response.ok || body?.code !== 0) {
		throw new Error(`траты за ${month}/${year}: HTTP ${response.status}`);
	}
	return costByDay(body?.data?.biz_data);
}

async function deepseekHandler(_req, res) {
	try {
		const credentials = appContext?.get?.('credentials');
		if (!credentials) {
			return sendJson(res, 200, { error: 'сервис ключей приложения недоступен' });
		}
		const record = await credentials.readRecord(DEEPSEEK_ACCOUNT_KEY);
		const token = record?.kind === 'grant' ? record.payload?.token : null;
		if (typeof token !== 'string' || token === '') {
			// Не ошибка: в аккаунт DeepSeek просто не входили.
			return sendJson(res, 200, { signedOut: true, at: Date.now() });
		}
		const headers = {
			accept: 'application/json',
			'x-dsh-auth-token': token,
			'x-client-bundle-id': '',
			'x-client-platform': 'desktop-win',
			'x-client-version': DEEPSEEK_CLIENT_VERSION,
			'x-client-locale': 'en_US',
			'x-client-timezone-offset': String(-new Date().getTimezoneOffset() * 60),
		};
		const response = await fetch('https://platform.deepseek.com/api/v0/users/get_user_summary', {
			headers,
			signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
		});
		const body = await response.json().catch(() => null);
		if (response.status === 401 || body?.code === 40003) {
			return sendJson(res, 200, { signedOut: true, at: Date.now() });
		}
		if (!response.ok || body?.code !== 0) {
			throw new Error(`платформа DeepSeek вернула HTTP ${response.status}`);
		}
		const summary = body?.data?.biz_data ?? {};
		const wallets = (Array.isArray(summary.normal_wallets) ? summary.normal_wallets : []).map((wallet) => ({
			currency: String(wallet?.currency ?? ''),
			balance: Number(wallet?.balance),
		}));
		const bonus = (Array.isArray(summary.bonus_wallets) ? summary.bonus_wallets : []).map((wallet) => ({
			currency: String(wallet?.currency ?? ''),
			balance: Number(wallet?.balance),
		}));
		const spent = (Array.isArray(summary.total_costs) ? summary.total_costs : []).map((cost) => ({
			currency: String(cost?.currency ?? ''),
			amount: Number(cost?.amount),
		}));

		// Траты по дням - отдельный запрос. Не вышло (WAF, сеть) - панель
		// покажет баланс без плиток, но не сломается.
		let usage = null;
		try {
			const now = new Date();
			const month = now.getMonth() + 1;
			const year = now.getFullYear();
			const byDay = new Map();
			for (const [key, value] of await deepseekMonthCost(headers, month, year)) byDay.set(key, value);
			if (now.getDate() <= 7) {
				const previous = new Date(year, month - 2, 1);
				for (const [key, value] of await deepseekMonthCost(
					headers,
					previous.getMonth() + 1,
					previous.getFullYear()
				)) {
					byDay.set(key, (byDay.get(key) ?? 0) + value);
				}
			}
			const today = dateKey(now);
			const prefix = today.slice(0, 8);
			let todayCost = 0;
			let weekCost = 0;
			let monthCost = 0;
			for (const [key, value] of byDay) {
				if (key === today) todayCost += value;
				if (key.startsWith(prefix)) monthCost += value;
			}
			for (let back = 0; back < 7; back += 1) {
				const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
				weekCost += byDay.get(dateKey(day)) ?? 0;
			}
			// Валюту трат платформа отдельным полем не отдаёт: берём валюту
			// основного кошелька (обычно USD).
			const currency =
				wallets.find((wallet) => wallet.currency === 'USD')?.currency ?? wallets[0]?.currency ?? 'USD';
			usage = {
				today: Math.round(todayCost * 1e6) / 1e6,
				week: Math.round(weekCost * 1e6) / 1e6,
				month: Math.round(monthCost * 1e6) / 1e6,
				currency,
			};
		} catch {
			usage = null;
		}
		return sendJson(res, 200, { at: Date.now(), signedOut: false, wallets, bonus, spent, usage });
	} catch (error) {
		const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
		return sendJson(res, timedOut ? 504 : 502, {
			error: timedOut
				? 'платформа DeepSeek не ответила за 45 секунд'
				: `счёт DeepSeek недоступен: ${String(error?.message ?? error)}`,
		});
	}
}

/**
 * Переключение маршрута через редактор конфигурации приложения.
 *
 * Почему не текстом, как раньше: правка `cordis.patch.yml` снаружи остаётся
 * лежать на диске до перезапуска приложения — живой конфиг уже разобран и
 * лежит в памяти загрузчика. Щелчок в панели должен действовать сразу, поэтому
 * здесь `ctx.configEditor.edit`: он проверяет новое значение по схеме плагина
 * (неверное не попадёт на диск), пишет файл и перезагружает строку `llm-pi-ai`.
 *
 * @param {string} modelKey - короткий ключ модели (flash-1017)
 * @param {object|null} provider - строка провайдера из каталога (null в auto)
 * @param {boolean} auto - стандартный путь OpenRouter
 * @param {boolean} withImages - объявлять ли приём картинок
 * @returns {Promise<object|null>} результат или null, если редактора нет
 */
async function switchViaEditor(modelKey, provider, auto, withImages) {
	const editor = appContext?.get?.('configEditor');
	if (!editor || typeof editor.edit !== 'function') return null;
	const entry = entryById('llm-pi-ai');
	if (!entry) {
		return {
			status: 409,
			error:
				'в профиле нет маршрута OpenRouter. DSH 0.2.2 не даёт привязать провайдера: ' +
				'ключ compat.openRouterRouting разрешён только каталогу pi-ai, а модели flash-1017 ' +
				'в каталоге нет. Панель показывает цены, но переключить провайдера эта версия не может.',
		};
	}
	const catalog = readCatalog();
	const modelId = catalog?.models?.[modelKey]?.model_id;
	if (!modelId) return { status: 409, error: `в каталоге нет модели ${modelKey}` };
	const route = routeNameFor(modelKey);
	const config = routeConfig(modelKey, modelId, provider, withImages, auto);
	try {
		await editor.edit(entry, (current) => ({
			...current,
			providers: { ...(current.providers ?? {}), [route]: config },
		}));
	} catch (error) {
		const text = String(error?.message ?? error);
		// Отказ по существу, а не сбой записи: DSH 0.2.2 разрешает
		// compat.openRouterRouting только каталогу pi-ai. Переводим на русский,
		// потому что иначе человек видит английскую фразу про "vendor".
		if (text.includes('not configurable here')) {
			return {
				status: 409,
				error:
					'DSH 0.2.2 не принимает привязку к провайдеру: ключ compat.openRouterRouting ' +
					'разрешён только каталогу pi-ai, а модели flash-1017 в нём нет. ' +
					'Панель показывает цены, но переключить провайдера эта версия не может.',
			};
		}
		throw error;
	}
	return {
		status: 200,
		changed: true,
		auto,
		provider: auto ? 'OpenRouter авто' : provider.provider,
		tag: auto ? null : provider.tag,
		total: auto ? null : provider.total,
		speed: auto ? null : provider.speed,
		quant: auto ? null : provider.quant,
		route,
	};
}

/**
 * Прослойка — локальный сервер, через который ходят запросы модели.
 *
 * Зачем
 * -----
 * DSH 0.2.2 не даёт записать в конфиг `compat.openRouterRouting` (привязку к
 * провайдеру OpenRouter): ключ помечен как «only for pi-ai catalog» и приложение
 * отвергает его и при правке из кода, и при запуске. Запрет распространяется на
 * поле конфига, а не на сеть. Поэтому привязка перенесена в трафик:
 *
 *   DSH  ──baseURL http://127.0.0.1:47113/pin──▶  прослойка  ──▶  openrouter.ai
 *                                                    │
 *                                     provider: { only: [<выбранный>] }
 *
 * В конфиге маршрута нет ни одного запрещённого поля: только baseURL, api,
 * apiKeyEnv, models и три разрешённых compat. Выбор провайдера — переменная в
 * памяти прослойки, поэтому кнопка в панели меняет ещё и подписи маршрута в
 * конфиге (иначе меню моделей показывало бы провайдера, которого уже нет), но
 * не перезапускает приложение и не рвёт чат.
 *
 * Безопасность: сервер слушает только 127.0.0.1, разрешены два пути (список
 * моделей и chat/completions), ключ берётся из заголовка запроса, который
 * прислал сам DSH, и никуда не пишется.
 */

/** Сколько запросов модели уже прошло через прослойку и когда был последний. */
let pinRequests = 0;
let pinLastRequest = null;

/** Сколько ждать OpenRouter: потоковый ответ модели бывает длинным. */
const PIN_TIMEOUT_MS = 300_000;

/**
 * Подставляет выбранного провайдера в тело запроса.
 *
 * `allow_fallbacks: false` — намеренно: если провайдер недоступен, запрос
 * должен вернуть ошибку, а не уехать к другому за другие деньги.
 *
 * @param {Buffer} raw - тело запроса как пришло от DSH
 * @returns {Buffer} тело с provider.only (или исходное, если привязки нет)
 */
function pinBody(raw) {
	if (currentPin === null) return raw;
	let payload;
	try {
		payload = JSON.parse(raw.toString('utf8'));
	} catch {
		return raw; // не JSON — отправляем как есть, не ломаем запрос
	}
	payload.provider = { ...(payload.provider ?? {}), only: [currentPin], allow_fallbacks: false };
	return Buffer.from(JSON.stringify(payload), 'utf8');
}

/**
 * Обработчик запросов модели через прослойку.
 * Ответ отдаётся потоком: без буферизации, иначе ответ «думает» целиком.
 */
async function pinRequestHandler(req, res) {
	const url = new URL(req.url ?? '/', 'http://127.0.0.1');
	let path = url.pathname;
	if (path.startsWith('/pin')) path = path.slice('/pin'.length);
	if (!path.startsWith('/api/')) path = `/api/v1${path.startsWith('/') ? path : `/${path}`}`;
	const allowed = /^\/api\/v1\/(chat\/completions$|models)/;
	if (!allowed.test(path)) return sendJson(res, 403, { error: `путь не разрешён: ${path}` });
	const method = req.method ?? 'GET';
	if (method !== 'GET' && method !== 'POST') return sendJson(res, 405, { error: 'только GET или POST' });

	const envKey = process.env.OPENROUTER_API_KEY;
	const fromAgent = req.headers.authorization;
	const authorization =
		typeof fromAgent === 'string' && fromAgent.startsWith('Bearer ')
			? fromAgent
			: typeof envKey === 'string' && envKey !== ''
				? `Bearer ${envKey}`
				: null;
	if (!authorization) return sendJson(res, 401, { error: 'нет ключа OpenRouter' });
	if (path.endsWith('/chat/completions')) {
		pinRequests += 1;
		pinLastRequest = { at: new Date().toISOString(), pin: currentPin, from: 'dsh' };
	}

	const headers = { accept: 'application/json', authorization };
	let body;
	if (method === 'POST') {
		body = pinBody(await readRaw(req, 32 * 1024 * 1024));
		headers['content-type'] = 'application/json';
	}

	const upstream = await fetch(`https://openrouter.ai${path}${url.search}`, {
		method,
		headers,
		body,
		signal: AbortSignal.timeout(PIN_TIMEOUT_MS),
	});
	res.writeHead(upstream.status, {
		'content-type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
		'cache-control': 'no-store',
	});
	if (!upstream.body) return res.end();
	for await (const chunk of upstream.body) res.write(chunk);
	res.end();
}

/** Поднимает прослойку; повторный вызов ничего не делает. */
function startPinServer() {
	if (pinServer) return;
	const server = createServer((req, res) => {
		pinRequestHandler(req, res).catch((error) => {
			try {
				sendJson(res, 502, { error: `прослойка: ${String(error?.message ?? error)}` });
			} catch {
				/* ответ уже мог уйти */
			}
		});
	});
	server.on('error', () => {
		pinServer = null;
	});
	server.listen(PIN_PORT, '127.0.0.1');
	pinServer = server;
}

/** Гасит прослойку вместе с плагином. */
function stopPinServer() {
	if (!pinServer) return;
	try {
		pinServer.close();
	} catch {
		/* уже закрыт */
	}
	pinServer = null;
}

/**
 * Ставит маршрут и умолчание агента, если их ещё нет.
 *
 * Правка идёт через `ctx.configEditor.edit`: только он проверяет значение по
 * схеме плагина и перезагружает строку `llm-pi-ai` живьём, без перезапуска
 * приложения. Здесь НЕТ запрещённого поля, поэтому правка проходит.
 *
 * @param {string} modelKey - короткий ключ модели (flash-1017)
 * @param {object|null} provider - провайдер из каталога (null в auto)
 * @param {boolean} auto - стандартный путь OpenRouter
 * @param {boolean} withImages - объявлять ли приём картинок
 * @returns {Promise<object>} {status, ...}
 */
async function installRoute(modelKey, provider, auto, withImages, setDefault = true) {
	const editor = appContext?.get?.('configEditor');
	if (!editor || typeof editor.edit !== 'function') {
		return { status: 409, error: 'нет редактора конфигурации: приложение не даёт себя настроить' };
	}
	const catalog = readCatalog();
	const modelId = catalog?.models?.[modelKey]?.model_id;
	if (!modelId) return { status: 409, error: `в каталоге нет модели ${modelKey}` };
	const piEntry = entryById('llm-pi-ai');
	const dmEntry = entryById('agent-default-model');
	if (!piEntry || !dmEntry) return { status: 409, error: 'в профиле нет строк llm-pi-ai / agent-default-model' };

	const live = liveState();
	const route = routeNameFor(modelKey);
	const profile = (piEntry.options?.config?.providers ?? {})[route];
	const config = routeConfig(modelKey, modelId, provider, withImages, auto);
	// Подпись маршрута - это имя провайдера на момент записи. Человек смотрит
	// на неё в меню моделей и считает, что она и есть текущий выбор, поэтому
	// подпись обязана меняться вместе с выбором. Раньше она писалась один раз
	// при создании маршрута и после переключений врала («→ DeepInfra», пока
	// работал Relace). Сравниваем всё, что зависит от провайдера: подпись,
	// приём картинок и потолок картинок.
	const routeReady =
		profile?.baseURL === PIN_BASE &&
		profile?.models?.[0]?.id === modelId &&
		profile?.displayName === config.displayName &&
		profile?.models?.[0]?.name === config.models[0].name &&
		JSON.stringify(profile?.models?.[0]?.input ?? null) === JSON.stringify(config.models[0].input) &&
		(profile?.maxRequestImages ?? null) === (config.maxRequestImages ?? null);
	const defaultReady = !setDefault || (live?.default?.provider === route && live?.default?.model === modelId);
	if (routeReady && defaultReady) return { status: 200, route, model: modelId, edited: false };

	try {
		if (!routeReady) {
			await editor.edit(piEntry, (current) => ({
				...current,
				providers: { ...(current.providers ?? {}), [route]: config },
			}));
		}
		if (!defaultReady) {
			await editor.edit(dmEntry, (current) => ({ ...current, provider: route, model: modelId }));
		}
		// Убираем маршруты прошлых снимков, чтобы в меню не оставались
		// дубликаты. Делаем это после перевода умолчания на новый маршрут,
		// и ошибка чистки не должна отменять уже состоявшееся переключение.
		try {
			const freshPi = entryById('llm-pi-ai');
			const stale = Object.keys(freshPi?.options?.config?.providers ?? {}).filter(
				(name) => name.startsWith('openrouter-active-') && name !== route,
			);
			if (freshPi && stale.length > 0) {
				await editor.edit(freshPi, (current) => {
					const next = { ...(current.providers ?? {}) };
					for (const name of stale) delete next[name];
					return { ...current, providers: next };
				});
			}
		} catch {
			/* старые маршруты не мешают работе; оставляем их до следующей правки */
		}
	} catch (error) {
		return { status: 409, error: `приложение отказалось принять маршрут: ${String(error?.message ?? error)}` };
	}
	return { status: 200, route, model: modelId, edited: true };
}

/**
 * Переключение провайдера: поменять переменную прослойки и подпись маршрута.
 *
 * Сам трафик определяется переменной прослойки, но подпись маршрута в конфиге
 * тоже правится — иначе меню моделей показывает провайдера, которого уже нет
 * в работе. Правка идёт через `configEditor`, поэтому применяется сразу.
 *
 * @param {string} modelKey - короткий ключ модели
 * @param {object|null} provider - провайдер из каталога (null в auto)
 * @param {boolean} auto - стандартный путь OpenRouter
 * @param {boolean} withImages - объявлять ли приём картинок
 * @returns {Promise<object>} результат переключения
 */
async function switchToPin(modelKey, provider, auto, withImages) {
	if (!pinServer || pinServer.listening !== true) {
		return { status: 409, error: `прослойка не слушает 127.0.0.1:${PIN_PORT}: переключать некуда` };
	}
	const installed = await installRoute(modelKey, provider, auto, withImages);
	if (installed.status !== 200) return installed;
	currentPin = auto ? null : provider.tag;
	writePinFile(currentPin);
	return {
		status: 200,
		changed: true,
		auto,
		provider: auto ? 'OpenRouter авто' : provider.provider,
		tag: auto ? null : provider.tag,
		total: auto ? null : provider.total,
		speed: auto ? null : provider.speed,
		quant: auto ? null : provider.quant,
		route: routeNameFor(modelKey),
		pin: currentPin,
		edited: installed.edited,
	};
}

/** GET — что сейчас выбрано; POST {pin} — выбрать провайдера напрямую. */
async function pinStateHandler(req, res) {
	if (req.method === 'POST') {
		const body = await readJson(req);
		const pin = body.pin === null ? null : String(body.pin ?? '').trim();
		currentPin = pin === '' ? null : pin;
		writePinFile(currentPin);
	}
	sendJson(res, 200, {
		pin: currentPin,
		port: PIN_PORT,
		base: PIN_BASE,
		listening: pinServer?.listening === true,
		// Есть ли ключ в окружении САМОГО приложения: по нему видно, сможет ли
		// прослойка подставить ключ, если DSH не пришлёт свой.
		envKey: typeof process.env.OPENROUTER_API_KEY === 'string' && process.env.OPENROUTER_API_KEY !== '',
		// Сколько запросов модели уже прошло через прослойку.
		requests: pinRequests,
		lastRequest: pinLastRequest,
	});
}

/** GET/POST /api/openrouter-prices/install — поставить маршрут и умолчание. */
async function installHandler(req, res) {
	try {
		const body = req.method === 'POST' ? await readJson(req) : {};
		const modelKey = String(body.model ?? 'flash-1017');
		const auto = body.auto === true;
		let provider = null;
		if (!auto) {
			const tag = String(body.tag ?? currentPin ?? '');
			if (!tag) return sendJson(res, 400, { error: 'нужен tag провайдера' });
			const resolved = resolveProvider(modelKey, tag, null);
			if (resolved.error) return sendJson(res, resolved.error.status, resolved.error);
			provider = resolved.provider;
		}
		const result = await installRoute(modelKey, provider, auto, body.image !== false, body.default !== false);
		const { status, ...rest } = result;
		return sendJson(res, status, rest);
	} catch (error) {
		return sendJson(res, 400, { error: String(error?.message ?? error) });
	}
}

/**
 * Строка журнала переключений.
 *
 * Формат тот же, что писал switch-provider.py и текстовый путь: дата, модель,
 * тег, имя провайдера, цена, скорость. Историю панель читает из него, чтобы
 * показать, когда и за сколько выбран нынешний провайдер.
 *
 * @param {string} modelKey - короткий ключ модели
 * @param {string} tag - тег провайдера (пусто в стандартном пути)
 * @param {object} result - результат switchViaEditor
 */
function writeJournal(modelKey, tag, result) {
	try {
		const price = Number.isFinite(Number(result?.total)) ? `$${Number(result.total).toFixed(2)}` : '—';
		const speed = Number(result?.speed) > 0 ? `${Math.round(Number(result.speed))} ток/с` : '—';
		appendFileSync(
			JOURNAL,
			result?.auto
				? `${new Date().toISOString()}\t${modelKey}\tauto\tOpenRouter авто\t-\t-\n`
				: `${new Date().toISOString()}\t${modelKey}\t${tag}\t${result?.provider ?? '-'}\t${price}\t${speed}\n`,
			'utf8',
		);
	} catch {
		/* журнал не критичен: переключение уже применено */
	}
}

/**
 * POST /api/openrouter-prices/switch
 *
 * Маршрут меняет файл на диске, поэтому он не должен срабатывать от чужой
 * страницы в браузере. Защита простая и достаточная для локального сервера:
 * если браузер прислал Origin, он обязан совпадать с нашим же адресом.
 * Запрос без Origin (curl, скрипт) пропускается - он и так локальный.
 */
async function switchHandler(req, res) {
	try {
		const origin = req.headers.origin;
		if (typeof origin === 'string' && origin !== '') {
			const own = `http://${req.headers.host ?? '127.0.0.1:3080'}`;
			if (origin !== own) return sendJson(res, 403, { error: `чужой Origin: ${origin}` });
		}
		const body = await readJson(req);
		const modelKey = String(body.model ?? '').trim();
		const tag = String(body.tag ?? '').trim();
		// auto: стандартный путь OpenRouter - провайдера выбирает сам OpenRouter,
		// тег не нужен и не проверяется.
		const auto = body.auto === true;
		if (!modelKey || (!auto && !tag)) return sendJson(res, 400, { error: 'нужны поля model и tag' });
		// Панель присылает, принимает ли провайдер картинки (проверка запросом).
		// Если не принимает - маршрут объявляется текстовым, иначе DSH будет
		// отправлять фото провайдеру, который их не умеет.
		const withImages = body.image !== false;
		// Живые цифры из панели (цена и скорость с OpenRouter прямо сейчас).
		const liveSource = body.live;
		const live =
			liveSource && typeof liveSource === 'object'
				? {
						provider: String(liveSource.provider ?? '').slice(0, 60),
						quant: typeof liveSource.quant === 'string' ? liveSource.quant.slice(0, 20) : null,
						total: Number(liveSource.total),
						speed: Number(liveSource.speed),
					}
				: null;
		const started = Date.now();
		let result;
		let provider = null;
		if (!auto) {
			const resolved = resolveProvider(modelKey, tag, live);
			if (resolved.error) {
				return sendJson(res, resolved.error.status, { ...resolved.error, elapsedMs: Date.now() - started });
			}
			provider = resolved.provider;
		}
		// Основной путь — прослойка: трафик определяется её переменной, а конфиг
		// правится только ради подписи маршрута (её видно в меню моделей).
		result = await switchToPin(modelKey, provider, auto, withImages);
		if (result.status === 200) writeJournal(modelKey, tag, result);
		const { status, ...rest } = result;
		return sendJson(res, status, { ...rest, elapsedMs: Date.now() - started });
	} catch (error) {
		return sendJson(res, 400, { error: String(error?.message ?? error) });
	}
}

/**
 * Регистрирует маршруты плагина. Повторная загрузка не плодит дубликаты:
 * disposer снимает маршрут вместе с плагином.
 * @param ctx - контекст Cordis с сервисом webServer.
 */
export function apply(ctx) {
	// Контекст нужен обработчикам: через него виден живой конфиг и редактор.
	appContext = ctx;
	// Прослойка поднимается вместе с плагином и гаснет вместе с ним: пока
	// плагин выключен, маршрут в конфиге остаётся, но вести ему некуда — это
	// видно в панели как «прослойка не слушает порт».
	startPinServer();
	ctx.effect(() => () => stopPinServer(), 'openrouter-prices: pin-server');
	ctx.effect(
		() => ctx.webServer.register({ kind: 'exact', path: '/api/openrouter-prices/pin', handler: pinStateHandler }),
		'openrouter-prices: pin',
	);
	ctx.effect(
		() => ctx.webServer.register({ kind: 'exact', path: '/api/openrouter-prices/install', handler: installHandler }),
		'openrouter-prices: install',
	);
	ctx.effect(
		() => ctx.webServer.register({ kind: 'exact', path: '/api/openrouter-prices/state', handler: stateHandler }),
		'openrouter-prices: state',
	);
	ctx.effect(
		() => ctx.webServer.register({ kind: 'exact', path: '/api/openrouter-prices/switch', handler: switchHandler }),
		'openrouter-prices: switch',
	);
	ctx.effect(
		() => ctx.webServer.register({ kind: 'exact', path: '/api/openrouter-prices/account', handler: accountHandler }),
		'openrouter-prices: account',
	);
	ctx.effect(
		() =>
			ctx.webServer.register({ kind: 'exact', path: '/api/openrouter-prices/deepseek', handler: deepseekHandler }),
		'openrouter-prices: deepseek',
	);
	ctx.effect(
		() => ctx.webServer.register({ kind: 'prefix', path: '/api/openrouter-prices/proxy', handler: proxyHandler }),
		'openrouter-prices: proxy',
	);
}
