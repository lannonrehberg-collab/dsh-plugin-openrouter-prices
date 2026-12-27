/**
 * Панель цен провайдеров OpenRouter - браузерная половина.
 *
 * ЧТО ЭТО
 * -------
 * Небольшая панель внутри интерфейса агента. Показывает ВСЕХ провайдеров
 * модели DeepSeek V4.1 Flash со стоимостью на реальном профиле
 * использования, скоростью и скидкой. Отдельного окна в Windows нет.
 *
 * ГДЕ ПОЯВЛЯЕТСЯ
 * --------------
 * Иконка в левой панели (слот sidebar.panellist) и страница в центре
 * (слот main). Так же устроены штатные панели Plugins и Schedules.
 *
 * ЗАЧЕМ НУЖНА, ЕСЛИ ЕСТЬ АВТОМАТИКА OPENROUTER
 * --------------------------------------------
 * Автоматика OpenRouter балансирует запросы по цене ЗА ТОКЕН, а у этого
 * агента 99,16% расхода - повторное ЧТЕНИЕ КЭША. Проверено живьём: при
 * потолке цены входа автоматика выбрала InferenceNet (кэш $0,010), хотя
 * StreamLake дешевле по кэшу в 3,4 раза ($0,00294). Фильтра по цене кэша
 * в OpenRouter нет - проверено: ключи cache/input_cache_read внутри
 * max_price игнорируются, а supports_implicit_caching отвергается с
 * "Unrecognized key". Поэтому единственный способ считать правильно -
 * считать самим и показывать вам.
 *
 * ВАЖНО ПРО СОРТИРОВКУ
 * --------------------
 * Провайдеры сортируются по итоговой сумме за наш профиль, где 99,16%
 * токенов - чтение кэша. Сравнивать цены за токен бессмысленно: CoreWeave
 * при входе $0,20 имеет кэш $0,03 и обходится в $60,53 против $10,38
 * у StreamLake - в 6 раз дороже при "нормальном" входе.
 *
 * ОТКУДА ДАННЫЕ
 * -------------
 * Справочник провайдеров OpenRouter: /models/<id>/endpoints. Отвечает с
 * заголовком Access-Control-Allow-Origin: *, поэтому браузер обращается
 * напрямую.
 *
 * ПРО КЛЮЧ - ВАЖНО
 * ----------------
 * Цены OpenRouter отдаёт всем, а скорость, задержку и живость - только
 * запросу с ключом. Проверено 13.10.2026 на одном и том же URL:
 * без ключа 0 провайдеров из 32 со скоростью (поля null), с ключом 32 из 32.
 * Cookies и заголовки браузера не помогают - дело именно в ключе.
 *
 * Ключ в коде не хранится: сервер берёт OPENROUTER_API_KEY из окружения DSH,
 * а ключ, введённый человеком в панели, хранится только в localStorage браузера.
 *
 * ДЕНЬГИ НЕ ТРАТЯТСЯ. Это чтение готовой статистики, а не обращение к модели:
 * нет сообщения - нет токенов. Счётчик на openrouter.ai/settings/credits
 * при обновлении панели не меняется. Токены тратились только когда мы мерили
 * скорость живьём, отправляя модели реальные задачи.
 *
 * ФОРМАТ ФАЙЛА
 * ------------
 * Это НЕ обычный ES-модуль: DSH отдаёт файл браузеру как есть и грузит его
 * через window.__ModuleLoader__.load. Поэтому здесь фабрика, а не import.
 */

window.__ModuleLoader__.load({
	id: 'dsh-plugin-openrouter-prices',
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

		const react = require('react');
		// ВАЖНО: именно createElement, а не jsx из react/jsx-runtime.
		// У jsx сигнатура (type, props, key) без дочерних аргументов,
		// поэтому весь вложенный контент молча терялся и панель была пустой.
		const h = react.createElement;

		// ------------------------------------------------------------------
		// Настройки
		// ------------------------------------------------------------------

		/** Идентификатор панели. Он же id в списке панелей и key страницы. */
		const PANEL_ID = 'openrouter-prices';

		/**
		 * Модель существует в нескольких ВЕРСИЯХ-СНИМКАХ, и набор
		 * провайдеров у них разный.
		 *
		 *   deepseek/deepseek-v4.1-flash       - снимок 10.09.2026. На нём
		 *       работали наши первые маршруты: StreamLake, Baidu, CoreWeave,
		 *       OpenInference. Провайдера DeepSeek в его списке НЕТ.
		 *   deepseek/deepseek-v4.1-flash-1017  - снимок 17.10.2026. Здесь
		 *       есть DeepSeek, Cloudflare и Wafer, но НЕТ StreamLake,
		 *       Baidu и CoreWeave.
		 *   deepseek/deepseek-v4.1-flash-1214  - снимок 14.12.2026.
		 *
		 * Плюс отдельная группа V4 Pro — это ДРУГАЯ модель (поколение V4),
		 * а не снимок Flash: только текст, без картинок. В списке версий
		 * группа своя, чтобы не путать её с Flash-снимками.
		 *
		 * Список версий НЕ зашит в код: он спрашивается у OpenRouter
		 * (/api/v1/models), поэтому новый снимок появляется в панели сам,
		 * без правки файла. По умолчанию показывается САМАЯ СВЕЖАЯ версия
		 * (Flash — её группа идёт первой), а выбранная человеком
		 * запоминается в браузере и держится, пока он не выберет другую.
		 */
		const MODEL_GROUPS = [
			{
				key: 'flash',
				label: 'V4.1 Flash',
				family: 'deepseek/deepseek-v4.1-flash',
				images: true,
			},
			{
				key: 'pro',
				label: 'V4 Pro (только текст)',
				family: 'deepseek/deepseek-v4-pro',
				images: false,
			},
		];

		/** Запасной список: если OpenRouter не ответил, панель всё равно живая. */
		const FALLBACK_VERSIONS = [
			{
				// В списке пишем ровно тот id, который видно в OpenRouter, -
				// чтобы не гадать, что за "сентябрь" и "1017". Дата идёт
				// только подписью.
				id: 'deepseek/deepseek-v4.1-flash-1214',
				note: 'снимок 14.12.2026, свежая',
				created: 1797250980,
				group: 'flash',
			},
			{
				id: 'deepseek/deepseek-v4.1-flash-1017',
				note: 'снимок 17.10.2026',
				created: 1792225624,
				group: 'flash',
			},
			{
				id: 'deepseek/deepseek-v4.1-flash',
				note: 'снимок 10.09.2026',
				created: 1789021285,
				group: 'flash',
			},
			{
				id: 'deepseek/deepseek-v4-pro-0813',
				note: 'снимок 12.08.2026, свежая',
				created: 1786549364,
				group: 'pro',
			},
			{
				id: 'deepseek/deepseek-v4-pro',
				note: 'снимок 24.04.2026',
				created: 1777000679,
				group: 'pro',
			},
		];

		/** Показанные версии: заменяются тем, что отдал OpenRouter. */
		let versions = FALLBACK_VERSIONS.slice();

		/** Когда список версий спрашивали у OpenRouter (0 - никогда). */
		let modelsAt = 0;

		/** Где в браузере лежит выбранная человеком версия. */
		const VERSION_STORAGE = 'openrouter-prices:version';

		/**
		 * Цена, которая была у провайдера в момент выбора. Нужна, чтобы
		 * показать подорожание: у OpenRouter акции заканчиваются молча, и
		 * провайдер, выбранный за $3,21, утром стоит $20,56 (так вышло с
		 * Baidu 09.12.2026). Без точки отсчёта «актуальная цена» ничего не
		 * доказывает - непонятно, выросла она или всегда такой была.
		 */
		const CHOSEN_STORAGE = 'openrouter-prices:chosen';

		/** Unix-время снимка -> дата: 1792225624 -> 17.10.2026. */
		function snapshotDate(created) {
			const d = new Date(created * 1000);
			const dd = String(d.getDate()).padStart(2, '0');
			const mm = String(d.getMonth() + 1).padStart(2, '0');
			return `${dd}.${mm}.${d.getFullYear()}`;
		}

		/** Какую версию человек выбрал в прошлый раз (или null). */
		function storedVersion() {
			try {
				return window.localStorage.getItem(VERSION_STORAGE) || null;
			} catch {
				return null;
			}
		}

		/** Запоминает выбор версии, чтобы он держался после перезагрузки. */
		function storeVersion(id) {
			try {
				window.localStorage.setItem(VERSION_STORAGE, id);
			} catch {
				/* приватный режим - выбор живёт до перезагрузки страницы */
			}
		}

		/** Точка отсчёта цены: {tag, total, at} или null. */
		function readChosen() {
			try {
				const raw = JSON.parse(window.localStorage.getItem(CHOSEN_STORAGE) ?? 'null');
				if (!raw || typeof raw !== 'object') return null;
				const total = Number(raw.total);
				return {
					tag: typeof raw.tag === 'string' ? raw.tag : null,
					total: Number.isFinite(total) ? total : null,
					at: Number(raw.at) || 0,
				};
			} catch {
				return null;
			}
		}

		/** Запоминает цену на момент выбора провайдера. */
		function storeChosen(tag, total, at) {
			if (!tag || !Number.isFinite(Number(total))) return;
			try {
				window.localStorage.setItem(
					CHOSEN_STORAGE,
					JSON.stringify({ tag, total: Number(total), at: Number(at) || Date.now() })
				);
			} catch {
				/* приватный режим - точка отсчёта живёт до перезагрузки */
			}
		}

		/**
		 * Запрос к OpenRouter — ЧЕРЕЗ НАШ ЖЕ СЕРВЕР, а не напрямую из браузера.
		 *
		 * Почему: с 01.11.2026 прямой выход в интернет с этой машины закрыт,
		 * весь трафик идёт через локальный прокси 127.0.0.1:2081 («Канал 2»).
		 * Браузер про этот прокси не знает — системный прокси в Windows не
		 * включён. Поэтому прямой `fetch('https://openrouter.ai/...')` падал
		 * с NetworkError, и панель показывала пустой список.
		 *
		 * Node-сторона прокси знает (dsh-http-proxy), так что запрос делает она,
		 * а страница получает готовый ответ. Ключ, если он есть в браузере,
		 * уходит тем же заголовком Authorization и просто передаётся дальше;
		 * если ключа нет — сервер подставит свой из окружения агента.
		 *
		 * @param {string} path - путь OpenRouter, начиная с /api/v1/
		 * @param {object} [init] - обычные параметры fetch (method, headers, body, signal)
		 * @returns {Promise<Response>}
		 */
		function openRouter(path, init) {
			return fetch('/api/openrouter-prices/proxy' + path, init);
		}

		/**
		 * Спрашивает у OpenRouter снимки всех групп: сначала Flash (свежие
		 * сверху), потом Pro (свежие сверху). Варианты вроде ":batch"
		 * отбрасываются - это не отдельная версия.
		 *
		 * Ответ большой (около 780 КБ на все модели), поэтому список
		 * обновляется не чаще раза в REFRESH_MS, а по кнопке «Обновить» -
		 * всегда.
		 * @param {boolean} force - перезапросить, даже если список свежий
		 * @returns {Promise<boolean>} удалось ли обновить список
		 */
		async function discoverVersions(force) {
			if (!force && modelsAt && Date.now() - modelsAt < REFRESH_MS) return false;
			try {
				const response = await openRouter('/api/v1/models', {
					cache: 'no-store',
					headers: { Accept: 'application/json' },
				});
				if (!response.ok) throw new Error(`OpenRouter вернул HTTP ${response.status}`);
				const data = await response.json();
				const all = Array.isArray(data?.data) ? data.data : [];
				const list = [];
				for (const group of MODEL_GROUPS) {
					const prefix = group.family + '-';
					const found = all
						.filter(
							(m) =>
								m?.id === group.family ||
								(typeof m?.id === 'string' &&
									m.id.startsWith(prefix) &&
									/^\d+$/.test(m.id.slice(prefix.length)))
						)
						.map((m) => ({ id: m.id, created: Number(m.created) || 0 }))
						.sort((a, b) => b.created - a.created);
					for (const [index, v] of found.entries()) {
						list.push({
							id: v.id,
							created: v.created,
							note: 'снимок ' + snapshotDate(v.created) + (index === 0 ? ', свежая' : ''),
							group: group.key,
						});
					}
				}
				if (list.length === 0) return false;
				versions = list;
				modelsAt = Date.now();
				return true;
			} catch {
				/* нет сети или OpenRouter недоступен - остаётся запасной список */
				return false;
			}
		}

		/** Группа модели по id версии: подпись в списке и приём картинок. */
		function groupOfVersion(id) {
			const found = versions.find((v) => v.id === id);
			return MODEL_GROUPS.find((g) => g.key === found?.group) ?? MODEL_GROUPS[0];
		}

		/** Принимает ли модель этой версии картинки: у V4 Pro только текст. */
		function versionTakesImages(id) {
			return groupOfVersion(id).images === true;
		}

		/**
		 * Что показывать: сохранённый выбор человека, а если его нет (или
		 * такой версии больше нет в OpenRouter) - самую свежую.
		 */
		function applyVersionChoice() {
			const saved = storedVersion();
			version = versions.some((v) => v.id === saved) ? saved : versions[0].id;
		}

		/**
		 * Список провайдеров с ценами и статистикой.
		 *
		 * ВАЖНО ПРО КЛЮЧ. Без ключа OpenRouter отдаёт ТОЛЬКО цены: поля
		 * latency_last_30m и throughput_last_30m приходят как null, и в
		 * панели вместо скорости стоят прочерки. Проверено запросами:
		 * анонимно - 0 провайдеров из 32 со скоростью, с ключом - 32 из 32.
		 * Ключ читается из localStorage и НИКУДА не отправляется, кроме
		 * самого openrouter.ai. Тестовые запросы при этом не тратятся:
		 * это чтение статистики, а не обращение к модели.
		 */
		function endpointsUrl(modelId) {
			return `/api/v1/models/${modelId}/endpoints`;
		}

		/** Где искать ключ в localStorage браузера. */
		const KEY_STORAGE = 'openrouter-prices:api-key';

		/** Как часто обновлять данные автоматически (мс). */
		const REFRESH_MS = 30 * 60 * 1000;

		// ------------------------------------------------------------------
		// Проверка «видит ли провайдер картинки»
		//
		// Способность к зрению задаёт модель, и все, кто её отдаёт, обычно
		// отдают и картинки. Но бывает, что конкретный провайдер выставил
		// модель текстовой. Тогда OpenRouter при запросе с картинкой отвечает
		// 404 "No endpoints found that support image input" - это и есть
		// признак. Проверяем настоящим запросом с синим квадратом: цена
		// такого запроса - только входные токены (max_tokens 8), около
		// $0,00006 за провайдера.
		// ------------------------------------------------------------------

		/** Где в браузере лежат результаты проверки. */
		const IMAGE_STORAGE = 'openrouter-prices:images';

		/** Синий квадрат 64x64 PNG. 236 байт, генерируется кодом, не ссылкой. */
		const IMAGE_PROBE =
			'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeElEQVR4nO3PQQkAMAzAwOqcfx+riD2OQSACLjPn/p0XNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWvDWArwAkTx/mUz0AAAAAElFTkSuQmCC';

		/** Сколько проверок идёт одновременно. */
		const IMAGE_PROBE_PARALLEL = 4;

		/** Потолок ожидания одной проверки: 47 секунд у Reka - это перебор. */
		const IMAGE_PROBE_TIMEOUT_MS = 20 * 1000;

		// ------------------------------------------------------------------
		// Проверка «а он сейчас вообще отвечает»
		//
		// Колонка «живость» в таблице - это uptime_last_30m, статистика
		// OpenRouter по ЕГО трафику за полчаса. К текущей минуте она отношения
		// не имеет. Живой пример 01.11.2026: у Baidu в каталоге status 0 и
		// uptime 100%, а настоящий запрос отдавал 429 "temporarily
		// rate-limited upstream". Маршрут стоял именно на нём, и чат падал, а
		// панель показывала зелёное. Поэтому состояние проверяем сами:
		// короткий запрос каждому провайдеру с жёсткой привязкой only.
		//
		// ТОЛЬКО ПО КНОПКЕ. Проверка тратит настоящие токены, поэтому никакой
		// автоматики здесь нет: ни при открытии панели, ни по таймеру, ни
		// сторожем активного маршрута. Пока «Проверить связь» не нажата,
		// в колонке стоят прочерки (или результаты прошлого нажатия).
		//
		// ПОЧЕМУ ТРИ ПОПЫТКИ, А НЕ ОДНА. 02.11.2026 первая версия проверки
		// делала один запрос - и у Baidu он прошёл, а следом шесть подряд
		// вернули 429: лимит у провайдера включается волнами. Один успех
		// ничего не доказывает, поэтому каждый провайдер проверяется
		// несколько раз, а в колонке видно долю успехов: «✓ 3/3» - отвечает
		// стабильно, «⚠ 1/3» - через раз, «✕ 429» - не отвечает совсем.
		//
		// Цена: измерено по счётчику ключа - весь список 42 провайдера *
		// 3 попытки = 126 запросов ≈ $0,00094, меньше цента.
		// ------------------------------------------------------------------

		/** Где в браузере лежат результаты проверки связи. */
		const HEALTH_STORAGE = 'openrouter-prices:health';

		/** Сколько попыток делаем на каждого провайдера. */
		const HEALTH_ATTEMPTS = 3;

		/** Сколько провайдеров проверяем одновременно (попытки внутри - по очереди). */
		const HEALTH_PARALLEL = 5;

		/** Потолок ожидания одной попытки. */
		const HEALTH_TIMEOUT_MS = 10 * 1000;

		/**
		 * Сколько результатов держим «свежими». Сами ничего не запускаем:
		 * проверка платная и идёт ТОЛЬКО по кнопке. Срок нужен лишь для
		 * оформления - старые данные показываем приглушённо, чтобы зелёная
		 * галочка недельной давности не выглядела как «проверено сейчас».
		 */
		const HEALTH_STALE_MS = 10 * 60 * 1000;

		/** Сообщение проверки: ответ не нужен, но API без него не примет. */
		const HEALTH_PROMPT = 'Скажи: ок';

		/**
		 * Ориентир - цена официального DeepSeek. Всё, что дороже, смысла
		 * не имеет: это уже хуже, чем работать напрямую.
		 */
		const REFERENCE_PROVIDER = 'DeepSeek';

		/**
		 * Минимальная приемлемая скорость (токенов в секунду, p50).
		 * Ниже этого провайдер считается медленным: у OpenInference 15 tok/s,
		 * и работать через него невозможно.
		 */
		const MIN_SPEED = 40;

		/**
		 * Веса профиля использования - реальная статистика 29 сессий.
		 * Это именно ВЕСА (сколько токенов), а не цены.
		 */
		const PROFILE = {
			cacheRead: 1818953088,
			freshInput: 10656733,
			output: 5893617,
		};

		// ------------------------------------------------------------------
		// Расчёт
		// ------------------------------------------------------------------

		/**
		 * Итоговая стоимость провайдера на нашем профиле, в долларах.
		 * @param {number} cachePerM - цена чтения кэша за 1M токенов
		 * @param {number} inPerM - цена входа за 1M токенов
		 * @param {number} outPerM - цена выхода за 1M токенов
		 * @returns {number} доллары
		 */
		function totalCost(cachePerM, inPerM, outPerM) {
			return (
				cachePerM * (PROFILE.cacheRead / 1e6) +
				inPerM * (PROFILE.freshInput / 1e6) +
				outPerM * (PROFILE.output / 1e6)
			);
		}

		/** Берёт число из статистики, если оно есть. */
		function num(value) {
			const parsed = Number(value);
			return Number.isFinite(parsed) ? parsed : 0;
		}

		/** Дни недели в том порядке, в каком их отдаёт Date#getUTCDay. */
		const UTC_DAYS = [
			'sunday',
			'monday',
			'tuesday',
			'wednesday',
			'thursday',
			'friday',
			'saturday',
		];

		/**
		 * Время из pricing.overrides: OpenRouter отдаёт его как HHMM в UTC
		 * (100 - 01:00, 600 - 06:00, 1000 - 10:00, 0 - полночь).
		 * @param {number|string} value - HHMM
		 * @returns {number} минуты от полуночи, 0..1439
		 */
		function hhmm(value) {
			const clock = Math.trunc(num(value));
			return (((Math.floor(clock / 100) * 60 + (clock % 100)) % 1440) + 1440) % 1440;
		}

		/**
		 * Попадает ли момент в окно pricing.overrides. Окна полуоткрытые
		 * [начало, конец) и могут идти через полночь (10:00 - 00:00).
		 * @param {object} override - элемент overrides
		 * @param {Date} when - момент
		 * @returns {boolean} действует ли это окно сейчас
		 */
		function inWindow(override, when) {
			const days = Array.isArray(override.utc_days) ? override.utc_days.map((d) => String(d).toLowerCase()) : null;
			if (days && days.length > 0 && !days.includes(UTC_DAYS[when.getUTCDay()])) {
				return false;
			}
			if (override.utc_start === undefined && override.utc_end === undefined) {
				return true;
			}
			const start = hhmm(override.utc_start);
			const end = hhmm(override.utc_end);
			const now = when.getUTCHours() * 60 + when.getUTCMinutes();
			if (start === end) return true;
			// Окно через полночь: начало больше конца, тогда действует
			// «позже начала» ИЛИ «раньше конца».
			return start < end ? now >= start && now < end : now >= start || now < end;
		}

		/**
		 * Тарифы провайдера в трёх разрезах: базовый, действующий СЕЙЧАС и
		 * самый дешёвый (непиковый).
		 *
		 * Зачем это нужно (ошибка, найденная владельцем 09.12.2026): у
		 * DeepSeek цена ночью и на выходных вдвое ниже, и OpenRouter держит
		 * в pricing ПИКОВЫЙ тариф, а непиковый прячет в pricing.overrides.
		 * Код брал только pricing - и «эталон DeepSeek» показывал 21.18 $
		 * вместо настоящих 10.59 $, то есть ровно вдвое дороже.
		 *
		 * @param {object} pricing - блок pricing одного endpoint
		 * @param {Date} when - момент, для которого считаем «сейчас»
		 * @returns {{base: object, now: object, cheap: object, peak: object, phased: boolean}}
		 */
		function tariffs(pricing, when) {
			/** Цены в долларах за токен; чего нет в окне - берём из предыдущего шага. */
			const read = (src, prev) => ({
				cache: src.input_cache_read === undefined && prev ? prev.cache : num(src.input_cache_read),
				input: src.prompt === undefined && prev ? prev.input : num(src.prompt),
				output: src.completion === undefined && prev ? prev.output : num(src.completion),
			});
			const money = (rates) => totalCost(rates.cache * 1e6, rates.input * 1e6, rates.output * 1e6);

			const base = read(pricing ?? {}, null);
			// Окна с min_prompt_tokens - это надбавка за длинный промпт, а не
			// расписание; наш запрос короткий, поэтому их пропускаем.
			const windows = (Array.isArray(pricing?.overrides) ? pricing.overrides : []).filter(
				(o) =>
					o &&
					o.min_prompt_tokens === undefined &&
					(o.utc_start !== undefined || o.utc_end !== undefined || Array.isArray(o.utc_days))
			);

			const variants = [base, ...windows.map((o) => read(o, base))];
			const totals = variants.map(money);
			const cheap = variants[totals.indexOf(Math.min(...totals))];
			const peak = variants[totals.indexOf(Math.max(...totals))];

			// «Сейчас»: базовый тариф, поверх него по порядку ложатся окна,
			// которые действуют в этот момент (позднее окно главнее).
			let now = { ...base };
			for (const window of windows) {
				if (inWindow(window, when)) now = read(window, now);
			}

			return {
				base,
				now,
				cheap,
				peak,
				phased: Math.max(...totals) > Math.min(...totals) * 1.0001,
			};
		}

		/**
		 * Момент ближайшей смены тарифа: когда пик кончится (или начнётся).
		 *
		 * Нужен для отсчёта в строке слева («через 12 мин»). Окна меняются
		 * только в свои границы и в полночь UTC (там меняется день недели),
		 * поэтому проверяем не каждую минуту, а только эти точки на неделю
		 * вперёд: 8 дней * 7 границ - вместо 10 000 минут.
		 *
		 * @param {object} pricing - блок pricing endpoint
		 * @param {Date} now - текущий момент
		 * @returns {number|null} отметка времени в мс или null, если тариф один
		 */
		function nextPhaseChange(pricing, now) {
			const windows = (Array.isArray(pricing?.overrides) ? pricing.overrides : []).filter(
				(o) =>
					o &&
					o.min_prompt_tokens === undefined &&
					(o.utc_start !== undefined || o.utc_end !== undefined || Array.isArray(o.utc_days))
			);
			if (windows.length === 0) return null;

			/** Подпись действующего тарифа: смена = другая подпись. */
			const signature = (when) => {
				const rates = tariffs(pricing, when).now;
				return `${rates.cache}/${rates.input}/${rates.output}`;
			};

			const marks = new Set([0]);
			for (const window of windows) {
				marks.add(hhmm(window.utc_start));
				marks.add(hhmm(window.utc_end));
			}
			const minutes = [...marks].sort((a, b) => a - b);

			const current = signature(now);
			const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
			for (let day = 0; day <= 7; day += 1) {
				for (const minute of minutes) {
					const at = midnight + day * 86400000 + minute * 60000;
					if (at <= now.getTime()) continue;
					if (signature(new Date(at)) !== current) return at;
				}
			}
			return null;
		}

		/**
		 * Приводит ответ OpenRouter к плоскому виду и считает итог.
		 * @param {object[]} endpoints - список из API
		 * @returns {object[]} провайдеры с полем total
		 */
		function normalize(endpoints) {
			const when = new Date();
			const rows = endpoints.map((e) => {
				const price = tariffs(e.pricing, when);
				const cache = price.now.cache * 1e6;
				const input = price.now.input * 1e6;
				const output = price.now.output * 1e6;
				const total = totalCost(cache, input, output);
				// Непиковая и пиковая стоимость - для пометки фазы и для эталона:
				// сравнивать есть смысл с cheapest тарифом, иначе переплата
				// прячется ровно в те часы, когда официальный DeepSeek дороже.
				const totalOff = totalCost(price.cheap.cache * 1e6, price.cheap.input * 1e6, price.cheap.output * 1e6);
				const totalPeak = totalCost(price.peak.cache * 1e6, price.peak.input * 1e6, price.peak.output * 1e6);
				const cachePart = cache * (PROFILE.cacheRead / 1e6);

				// Статистика OpenRouter. Блок по нагрузке точнее общего:
				// общий считает и картинки, и озвучку, а нам нужен текст.
				const perf = e.perf_last_30m_by_workload?.text_generation ?? {};
				const thr = perf.throughput ?? e.throughput_last_30m ?? {};
				const lat = perf.latency ?? e.latency_last_30m ?? {};
				const speed50 = num(thr.p50);
				const speed90 = num(thr.p90);
				const speed99 = num(thr.p99);
				const latency50 = num(lat.p50);
				const latency90 = num(lat.p90);
				const requests = num(perf.request_count);

				return {
					provider: e.provider_name,
					tag: e.tag ?? '',
					quant: e.quantization ?? '-',
					cache,
					input,
					output,
					total,
					totalOff,
					totalPeak,
					phased: price.phased,
					phaseNow: price.phased ? (total > totalOff + 1e-9 ? 'peak' : 'off') : null,
					// Когда тариф сменится - для отсчёта «через N мин».
					nextChangeAt: price.phased ? nextPhaseChange(e.pricing, when) : null,
					cacheShare: total > 0 ? (cachePart / total) * 100 : 0,
					speed50,
					speed90,
					speed99,
					latency50,
					latency90,
					requests,
					uptime5: num(e.uptime_last_5m),
					uptime30: num(e.uptime_last_30m),
					uptime1d: num(e.uptime_last_1d),
					hasStats: speed50 > 0,
					discount: Number.isFinite(Number(e.pricing?.discount))
						? Number(e.pricing.discount)
						: null,
				};
			});
			rows.sort((a, b) => a.total - b.total);
			return rows;
		}

		// ------------------------------------------------------------------
		// Загрузка с кэшем
		// ------------------------------------------------------------------

		/** Какая версия показана сейчас: выбор человека или самая свежая. */
		let version = storedVersion() ?? versions[0].id;

		/** Загруженные данные по версиям: id -> { rows, at, error }. */
		const byVersion = new Map();

		/** Идёт ли сейчас хоть одна загрузка. */
		let loading = false;

		/**
		 * Снимок состояния для React. Собирается заново только когда что-то
		 * поменялось: useSyncExternalStore сверяет объекты по ссылке.
		 */
		let snapshot = {
			version,
			rows: null,
			at: 0,
			error: null,
			loading: false,
			withStats: 0,
			reference: null,
			referenceFrom: null,
			counts: {},
			activeTag: null,
			activeRoute: null,
			activeAuto: false,
			activeModel: null,
			activeRow: null,
			chosenHere: null,
			rise: 0,
			account: null,
			deepseek: null,
		};

		const subscribers = new Set();

		/**
		 * Необязательный ключ OpenRouter для браузерной части.
		 *
		 * В коде ключ не хранится: если человек не вводил свой, панель не
		 * присылает Authorization и сервер использует OPENROUTER_API_KEY из
		 * окружения DSH. Ключ, введённый в панели, сохраняется только в
		 * localStorage этого браузера.
		 */
		let apiKey = '';
		try {
			apiKey = window.localStorage.getItem(KEY_STORAGE) ?? '';
		} catch {
			/* приватный режим браузера - работаем без сохранённого ключа */
		}

		function setApiKey(value) {
			apiKey = String(value ?? '').trim();
			try {
				if (apiKey) window.localStorage.setItem(KEY_STORAGE, apiKey);
				else window.localStorage.removeItem(KEY_STORAGE);
			} catch {
				/* сохранить не удалось - ключ всё равно уже в памяти */
			}
			load(true);
		}

		function notify() {
			for (const fn of subscribers) {
				try {
					fn();
				} catch {
					/* падение одного подписчика не должно ломать остальных */
				}
			}
		}

		/**
		 * Забирает цены и статистику. Ответ один, тестовые запросы не тратятся.
		 * @param {boolean} force - игнорировать кэш
		 * @returns {Promise<void>}
		 */
		async function load(force) {
			if (loading) return;

			// С ключом OpenRouter добавляет к ответу скорость, задержку
			// и живость. Без ключа эти поля приходят как null.
			function makeHeaders() {
				const result = { Accept: 'application/json' };
				if (apiKey) result.Authorization = `Bearer ${apiKey}`;
				return result;
			}

			/** Одна версия. Своя ошибка не должна гасить вторую. */
			async function loadVersion(modelId, forceThis) {
				const previous = byVersion.get(modelId) ?? {};
				if (!force && !forceThis && previous.rows && Date.now() - previous.at < 5 * 60 * 1000) return;

				try {
					const response = await openRouter(endpointsUrl(modelId), {
						cache: 'no-store',
						headers: makeHeaders(),
					});
					if (!response.ok) throw new Error(`OpenRouter вернул HTTP ${response.status}`);
					const data = await response.json();
					const rows = normalize(data?.data?.endpoints ?? []);
					if (rows.length === 0) throw new Error('OpenRouter не вернул ни одного провайдера');
					byVersion.set(modelId, { rows, at: Date.now(), error: null });
				} catch (error) {
					byVersion.set(modelId, {
						...previous,
						error: String(error?.message ?? error),
					});
				}
			}

			loading = true;
			rebuild();

			// Список версий спрашиваем у OpenRouter: тогда новый снимок
			// появляется в панели сам. Нет сети - работает запасной список.
			await discoverVersions(force);
			// И решаем, что показать: сохранённый выбор или самую свежую.
			applyVersionChoice();

			await Promise.all(versions.map((v) => loadVersion(v.id)));

			loading = false;
			rebuild();

			// Счёт спрашиваем следом и отдельно: если OpenRouter не отдал
			// деньги, цены и скорости всё равно уже на экране.
			await loadAccount(force);
			// И счёт официального DeepSeek - тоже отдельно: он живёт на
			// платформе, а не в OpenRouter, и падать может независимо.
			await loadDeepseek(force);
		}

		/**
		 * Пересобирает снимок: строки текущей версии плюс эталон DeepSeek.
		 *
		 * Эталон ищется СНАЧАЛА в показанной версии, а если его там нет -
		 * в другой. Провайдер DeepSeek 17.10.2026 исчез из списка старой
		 * версии, хотя обслуживать её продолжает; без этого поиска строка
		 * сравнения просто пропадала.
		 */
		function rebuild() {
			const current = byVersion.get(version) ?? {};
			const rows = current.rows ?? null;

			let reference = null;
			let referenceFrom = null;
			const order = [version, ...versions.map((v) => v.id).filter((id) => id !== version)];
			for (const id of order) {
				const found = (byVersion.get(id)?.rows ?? []).find(
					(r) => r.provider === REFERENCE_PROVIDER
				);
				if (found) {
					reference = found;
					referenceFrom = id;
					break;
				}
			}

			const counts = {};
			for (const v of versions) counts[v.id] = (byVersion.get(v.id)?.rows ?? []).length;

			// Активная строка и её подорожание с момента выбора. Считаем здесь,
			// а не в компонентах: одно и то же число нужно и панели, и строке
			// в левой колонке.
			const activeRow = (rows ?? []).find((row) => row.tag && row.tag === activeTag) ?? null;
			const chosenHere = chosen && activeRow && activeRow.tag === chosen.tag ? chosen : null;
			// 2% - порог: копеечные колебания курса и округления не считаем
			// подорожанием.
			const rise =
				chosenHere && chosenHere.total > 0 && activeRow.total > chosenHere.total * 1.02
					? activeRow.total - chosenHere.total
					: 0;

			snapshot = {
				version,
				rows,
				at: current.at ?? 0,
				error: current.error ?? null,
				loading,
				withStats: (rows ?? []).filter((r) => r.hasStats).length,
				reference,
				referenceFrom,
				counts,
				activeTag,
				activeRoute,
				activeAuto,
				activeModel,
				activeRow,
				chosenHere,
				rise,
				account,
				deepseek,
				switchBusy,
				switchMessage,
			};
			notify();
		}

		// ------------------------------------------------------------------
		// Переключение провайдера (клик по строке)
		//
		// Браузер не может писать файлы, поэтому клик идёт на собственный
		// маршрут плагина: POST /api/openrouter-prices/switch. Серверная
		// половина подставляет блок в cordis.patch.yml, проверяет сборку
		// и откатывает правку, если сборка не прошла.
		// ------------------------------------------------------------------

		// Состояние переключения объявлено через var намеренно: rebuild() может
		// быть вызван раньше этой строки, а var поднимается без ошибки TDZ.
		// let здесь дал бы "Cannot access before initialization" при первом рендере.

		/** Тег провайдера, который сейчас активен в конфиге. */
		var activeTag = null;
		/** Имя активного маршрута, как оно есть в конфиге. */
		var activeRoute = null;
		/** id модели, под которую подставлен маршрут. */
		var activeModel = null;
		/** Идёт ли маршрут по стандартному пути OpenRouter (без привязки). */
		var activeAuto = false;
		/**
		 * Точка отсчёта цены: {tag, total, at}. Ставится при переключении из
		 * панели и переживает перезагрузку страницы.
		 */
		var chosen = readChosen();
		/** Сводка по счёту OpenRouter: остаток, траты, лимит. */
		var account = null;
		/** Счёт официального аккаунта DeepSeek: остаток и траты за всё время. */
		var deepseek = null;
		/** Тег, который сейчас переключается (для индикатора). */
		var switchBusy = null;
		/** Сообщение о результате переключения. */
		var switchMessage = null;

		/** Короткий ключ модели из карты сервера по её id. */
		var modelKeys = {};

		/**
		 * Результаты проверки картинок: тег -> {ok: true|false|null, at, note}.
		 * null - проверить не удалось (лимит, таймаут), это НЕ «нет картинок».
		 */
		var imageInfo = {};
		/** Идёт ли проверка и сколько уже сделано. */
		var probeBusy = false;
		var probeDone = 0;
		var probeTotal = 0;
		/** Итог последней проверки. */
		var probeMessage = null;

		/**
		 * Результаты проверки связи: тег -> {ok, at, ms, note}.
		 * ok=true - ответил; ok=false - отказ (429, нет баланса, не
		 * обслуживает); ok=null - не дождались (таймаут, сеть), это НЕ «мёртв».
		 */
		var health = {};
		/** Идёт ли проверка связи и сколько уже сделано. */
		var healthBusy = false;
		var healthDone = 0;
		var healthTotal = 0;
		/** Итог последней проверки связи. */
		var healthMessage = null;
		/** Тег, по которому уже было предупреждение и ждём второго клика. */
		var confirmTag = null;

		try {
			const stored = JSON.parse(window.localStorage.getItem(IMAGE_STORAGE) ?? '{}');
			if (stored && typeof stored === 'object' && !Array.isArray(stored)) imageInfo = stored;
		} catch {
			/* испорченная запись - начинаем с чистого листа */
		}

		try {
			const stored = JSON.parse(window.localStorage.getItem(HEALTH_STORAGE) ?? '{}');
			if (stored && typeof stored === 'object' && !Array.isArray(stored)) health = stored;
		} catch {
			/* испорченная запись - начинаем с чистого листа */
		}

		/** Видит ли провайдер картинки: true, false или undefined (не проверено). */
		function imageOk(tag) {
			const entry = tag ? imageInfo[tag] : null;
			return entry && typeof entry.ok === 'boolean' ? entry.ok : undefined;
		}

		/** Сохраняет результаты проверки в браузер. */
		function saveImages() {
			try {
				window.localStorage.setItem(IMAGE_STORAGE, JSON.stringify(imageInfo));
			} catch {
				/* приватный режим - результаты живут до перезагрузки страницы */
			}
		}

		/**
		 * Одна проверка: отправляем провайдеру синий квадрат и смотрим, принял
		 * ли он запрос. 200 - картинки принимает; 404 про image input - нет.
		 * @param {object} row - строка таблицы (нужен tag)
		 * @returns {Promise<{ok: boolean|null, at: number, note?: string}>}
		 */
		async function probeOne(row) {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), IMAGE_PROBE_TIMEOUT_MS);
			const headers = { 'content-type': 'application/json' };
			if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
			try {
				const response = await openRouter('/api/v1/chat/completions', {
					method: 'POST',
					signal: controller.signal,
					headers,
					body: JSON.stringify({
						model: version,
						max_tokens: 8,
						messages: [
							{
								role: 'user',
								content: [
									{ type: 'text', text: 'Какого цвета картинка? Одно слово.' },
									{ type: 'image_url', image_url: { url: IMAGE_PROBE } },
								],
							},
						],
						provider: { only: [row.tag], allow_fallbacks: false },
					}),
				});
				if (response.ok) return { ok: true, at: Date.now() };
				const text = await response.text().catch(() => '');
				// Один и тот же отказ OpenRouter пишет двумя разными текстами:
				//
				//   "No endpoints found that support image input" - провайдер
				//   отдаёт модель текстовой версией, картинку не примет;
				//
				//   "No allowed providers are available for the selected model" -
				//   после фильтра по картинкам не осталось ни одного эндпоинта.
				//   При жёстком only это значит ровно то же: выбранный провайдер
				//   картинки не принимает. Проверено 13.12.2026 на
				//   sail-research/fp4: с картинкой 404 и этот текст, без картинки
				//   200.
				//
				// Раньше ловился только первый текст, а второй молча попадал в
				// "не проверено" - и сводка проверки становилась зелёной.
				if (/support image input/i.test(text) || /no allowed providers/i.test(text)) {
					return { ok: false, at: Date.now(), note: 'нет картинок' };
				}
				return { ok: null, at: Date.now(), note: `HTTP ${response.status}` };
			} catch (error) {
				const aborted = error && (error.name === 'AbortError' || String(error).includes('aborted'));
				return {
					ok: null,
					at: Date.now(),
					note: aborted ? 'таймаут' : String(error?.message ?? error),
				};
			} finally {
				clearTimeout(timer);
			}
		}

		/**
		 * Проверяет всех провайдеров показанной версии. Идёт в несколько
		 * потоков, результат складывается в imageInfo и в браузер.
		 * @returns {Promise<void>}
		 */
		async function probeImages() {
			if (probeBusy) return;
			if (!versionTakesImages(version)) {
				probeMessage = {
					ok: true,
					text: 'V4 Pro — текстовая модель: картинки не поддерживаются, проверка не нужна.',
				};
				rebuild();
				return;
			}
			const rows = (byVersion.get(version)?.rows ?? []).filter((row) => row.tag);
			if (rows.length === 0) return;

			probeBusy = true;
			probeDone = 0;
			probeTotal = rows.length;
			probeMessage = null;
			rebuild();

			const queue = rows.slice();
			const worker = async () => {
				for (;;) {
					const row = queue.shift();
					if (!row) return;
					const result = await probeOne(row);
					// Неудачную попытку не затираем: лучше старое «нет», чем «?».
					if (result.ok === null) {
						const old = imageInfo[row.tag];
						imageInfo[row.tag] = old ?? { ok: null, at: Date.now(), note: result.note };
					} else {
						imageInfo[row.tag] = result;
					}
					probeDone += 1;
					rebuild();
				}
			};

			const parallel = Math.min(IMAGE_PROBE_PARALLEL, rows.length);
			await Promise.all(Array.from({ length: parallel }, worker));
			saveImages();

			const bad = rows.filter((row) => imageOk(row.tag) === false);
			const unknown = rows.filter((row) => imageOk(row.tag) === undefined);
			// Зелёное - только когда проверены ВСЕ и все принимают. Иначе
			// "не удалось проверить" читалось как успех: сводка писала "картинки
			// принимают все", хотя часть провайдеров проверить не вышло.
			const badNames = [...new Set(bad.map((row) => row.provider))].join(', ');
			probeMessage = {
				ok: bad.length === 0 && unknown.length === 0,
				text:
					bad.length > 0
						? `Без картинок: ${badNames}.` +
							` Принимают ${rows.length - bad.length - unknown.length} из ${rows.length}.` +
							(unknown.length > 0 ? ` Не удалось проверить: ${unknown.length}.` : '')
						: unknown.length > 0
							? `Проверено ${rows.length - unknown.length} из ${rows.length}: картинки принимают.` +
								` Не удалось проверить: ${unknown.length} (лимит или таймаут).`
							: `Картинки принимают все ${rows.length} провайдеров этой версии.`,
			};
			probeBusy = false;
			rebuild();
		}

		// ------------------------------------------------------------------
		// Проверка связи
		// ------------------------------------------------------------------

		/** Отвечает ли провайдер сейчас: true, false или undefined (не проверено). */
		function healthOf(tag) {
			const entry = tag ? health[tag] : null;
			return entry && typeof entry.ok === 'boolean' ? entry.ok : undefined;
		}

		/** Запись проверки связи по тегу - для подсказки и причины отказа. */
		function healthEntry(tag) {
			return tag ? health[tag] : null;
		}

		/** Есть ли свежий результат: не старше HEALTH_STALE_MS. */
		function healthFresh(tag) {
			const entry = healthEntry(tag);
			return Boolean(entry) && Date.now() - Number(entry.at) < HEALTH_STALE_MS;
		}

		/**
		 * Провайдер точно не отвечает: был отказ и результат ещё свежий.
		 * Просроченный отказ не считаем - за это время он мог ожить, а
		 * проверить его можно только кнопкой.
		 */
		function healthDown(tag) {
			return healthOf(tag) === false && healthFresh(tag);
		}

		/** Сохраняет результаты проверки в браузер. */
		function saveHealth() {
			try {
				window.localStorage.setItem(HEALTH_STORAGE, JSON.stringify(health));
			} catch {
				/* приватный режим - результаты живут до перезагрузки страницы */
			}
		}

		/**
		 * Короткий ярлык причины отказа: колонка узкая, длинные фразы не влезут.
		 * @param {number} status - HTTP-код ответа OpenRouter
		 * @param {string} text - тело ответа
		 * @returns {string}
		 */
		function healthNote(status, text) {
			if (/insufficient[\s_-]*(?:quota|balance|credits?)/i.test(text)) return 'баланс';
			if (status === 429) return '429';
			if (/no allowed providers|no endpoints/i.test(text)) return '404';
			if (status === 402) return 'оплата';
			return 'HTTP ' + status;
		}

		/**
		 * Текст колонки «связь»: «✓ 3/3», «⚠ 1/3», «✕ 429», «? таймаут», «—».
		 * Доля успехов важнее одного «да»: у провайдера с лимитом запросы
		 * проходят через раз, и одиночный успех ничего не значит.
		 */
		function healthLabel(tag) {
			const entry = healthEntry(tag);
			if (!entry) return '—';
			const attempts = Number(entry.attempts) || HEALTH_ATTEMPTS;
			const success = healthSuccess(entry, attempts);
			if (entry.ok !== true && entry.ok !== false) return '? ' + (entry.note || 'таймаут');
			if (entry.ok === true) return (success >= attempts ? '✓ ' : '⚠ ') + success + '/' + attempts;
			return '✕ ' + (entry.note || 'отказ');
		}

		/** Сколько попыток из скольких прошло (для старых записей без поля success). */
		function healthSuccess(entry, attempts) {
			const value = Number(entry?.success);
			if (Number.isFinite(value)) return value;
			return entry?.ok === true ? attempts : 0;
		}

		/** Класс оформления колонки «связь». */
		function healthClass(tag) {
			const entry = healthEntry(tag);
			if (!entry) return 'op-dim';
			// Просроченный результат приглушаем: проверка платная и сама не
			// повторяется, поэтому зелёная галочка часовой давности не должна
			// выглядеть как «проверено только что».
			if (!healthFresh(tag)) return 'op-live-stale';
			if (entry.ok !== true && entry.ok !== false) return 'op-live-unknown';
			if (entry.ok === false) return 'op-live-bad';
			const attempts = Number(entry.attempts) || HEALTH_ATTEMPTS;
			return healthSuccess(entry, attempts) >= attempts ? 'op-live-ok' : 'op-live-warn';
		}

		/**
		 * Одна попытка: короткий текстовый запрос строго этому провайдеру.
		 * 200 - отвечает; всё остальное - отказ, причина в note.
		 * @param {object} row - строка таблицы (нужен tag)
		 * @returns {Promise<{ok: boolean|null, at: number, ms?: number, note?: string}>}
		 */
		async function probeHealthAttempt(row) {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
			const headers = { 'content-type': 'application/json' };
			if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
			const started = Date.now();
			try {
				const response = await openRouter('/api/v1/chat/completions', {
					method: 'POST',
					signal: controller.signal,
					headers,
					body: JSON.stringify({
						model: version,
						max_tokens: 8,
						messages: [{ role: 'user', content: HEALTH_PROMPT }],
						provider: { only: [row.tag], allow_fallbacks: false },
					}),
				});
				const ms = Date.now() - started;
				if (response.ok) {
					// Тело не разбираем: сам факт ответа уже всё сказал.
					await response.text().catch(() => '');
					return { ok: true, at: Date.now(), ms };
				}
				const text = await response.text().catch(() => '');
				return { ok: false, at: Date.now(), ms, note: healthNote(response.status, text) };
			} catch (error) {
				const aborted = error && (error.name === 'AbortError' || String(error).includes('aborted'));
				return { ok: null, at: Date.now(), note: aborted ? 'таймаут' : 'сеть' };
			} finally {
				clearTimeout(timer);
			}
		}

		/**
		 * Полная проверка одного провайдера: HEALTH_ATTEMPTS попыток подряд.
		 * Итог ok=true, если прошла хотя бы одна; доля в success.
		 * @param {object} row - строка таблицы (нужен tag)
		 * @returns {Promise<{ok: boolean|null, success: number, attempts: number, at: number, ms: number, note: string}>}
		 */
		async function probeHealthOne(row) {
			let success = 0;
			let answered = 0;
			let totalMs = 0;
			let note = '';
			for (let i = 0; i < HEALTH_ATTEMPTS; i++) {
				const result = await probeHealthAttempt(row);
				if (result.ok === true) {
					success += 1;
					answered += 1;
					totalMs += Number(result.ms) || 0;
				} else if (result.ok === false) {
					answered += 1;
					note = result.note || note;
				} else {
					note = result.note || 'таймаут';
				}
			}
			const ok = success > 0 ? true : answered > 0 ? false : null;
			return {
				ok,
				success,
				attempts: HEALTH_ATTEMPTS,
				at: Date.now(),
				ms: success > 0 ? Math.round(totalMs / success) : 0,
				note: ok === true ? '' : note,
			};
		}

		/**
		 * Проверяет связь со всеми провайдерами показанной версии: в несколько
		 * потоков, результат складывается в health и в браузер.
		 * @returns {Promise<void>}
		 */
		async function probeHealth() {
			if (healthBusy) return;
			const rows = (byVersion.get(version)?.rows ?? []).filter((row) => row.tag);
			if (rows.length === 0) return;

			healthBusy = true;
			healthDone = 0;
			healthTotal = rows.length;
			healthMessage = null;
			rebuild();

			const queue = rows.slice();
			const worker = async () => {
				for (;;) {
					const row = queue.shift();
					if (!row) return;
					health[row.tag] = await probeHealthOne(row);
					healthDone += 1;
					rebuild();
				}
			};

			const parallel = Math.min(HEALTH_PARALLEL, rows.length);
			await Promise.all(Array.from({ length: parallel }, worker));
			saveHealth();

			const down = rows.filter((row) => healthOf(row.tag) === false);
			const unknown = rows.filter((row) => healthOf(row.tag) === undefined);
			const flaky = rows.filter((row) => {
				const entry = health[row.tag];
				return entry?.ok === true && healthSuccess(entry, HEALTH_ATTEMPTS) < HEALTH_ATTEMPTS;
			});
			healthMessage = {
				ok: down.length === 0 && flaky.length === 0,
				text:
					down.length === 0 && flaky.length === 0
						? `Отвечают все ${rows.length} провайдеров (по ${HEALTH_ATTEMPTS} запроса каждому).` +
							(unknown.length > 0 ? ` Не ответили: ${unknown.length} (таймаут или сеть).` : '')
						: [
								down.length > 0
									? `Не отвечают: ${down
											.map((row) => `${row.provider} (${health[row.tag]?.note ?? 'отказ'})`)
											.join(', ')}.`
									: '',
								flaky.length > 0
									? `Через раз: ${flaky
											.map(
												(row) =>
													`${row.provider} (${healthSuccess(health[row.tag], HEALTH_ATTEMPTS)}/${HEALTH_ATTEMPTS})`
											)
											.join(', ')}.`
									: '',
								`Живых ${rows.length - down.length - unknown.length} из ${rows.length}.` +
									(unknown.length > 0 ? ` Без ответа: ${unknown.length}.` : ''),
							]
								.filter(Boolean)
								.join(' '),
			};
			healthBusy = false;
			rebuild();
		}

		/**
		 * Счёт OpenRouter: остаток денег и траты. Цифры настоящие, из
		 * /api/v1/credits и /api/v1/key (запрос делает серверная половина).
		 * @param {boolean} force - спросить, даже если данные свежие
		 */
		async function loadAccount(force) {
			if (!force && account && Number(account.at) && Date.now() - Number(account.at) < 5 * 60 * 1000) {
				return;
			}
			try {
				const response = await fetch('/api/openrouter-prices/account', {
					cache: 'no-store',
					credentials: 'same-origin',
				});
				const data = await response.json().catch(() => ({}));
				account = data && typeof data === 'object' ? { ...data, at: Number(data.at) || Date.now() } : null;
			} catch (error) {
				account = { error: String(error?.message ?? error), at: Date.now() };
			}
			rebuild();
		}

		/**
		 * Счёт официального аккаунта DeepSeek: остаток на платформе и траты
		 * за всё время. Цифры берёт серверная половина из того же входа,
		 * что и раздел «Аккаунт» в настройках, поэтому отдельный ключ не нужен.
		 * @param {boolean} force - спросить, даже если данные свежие
		 */
		async function loadDeepseek(force) {
			if (
				!force &&
				deepseek &&
				Number(deepseek.at) &&
				Date.now() - Number(deepseek.at) < 5 * 60 * 1000
			) {
				return;
			}
			try {
				const response = await fetch('/api/openrouter-prices/deepseek', {
					cache: 'no-store',
					credentials: 'same-origin',
				});
				const data = await response.json().catch(() => ({}));
				deepseek = data && typeof data === 'object' ? { ...data, at: Number(data.at) || Date.now() } : null;
			} catch (error) {
				deepseek = { error: String(error?.message ?? error), at: Date.now() };
			}
			rebuild();
		}

		/** Читает у хоста, что сейчас активно. Не критично: ошибки молча. */
		async function refreshActive() {
			try {
				const response = await fetch('/api/openrouter-prices/state', {
					cache: 'no-store',
					credentials: 'same-origin',
				});
				if (!response.ok) return;
				const data = await response.json();
				activeTag = data?.active?.tag ?? null;
				activeRoute = data?.active?.route ?? null;
				activeAuto = data?.active?.auto === true;
				activeModel = data?.default?.model ?? null;
				modelKeys = {};
				for (const [key, value] of Object.entries(data?.models ?? {})) {
					modelKeys[value.model_id] = key;
				}
				// Точка отсчёта цены. Своя, из браузера, главнее - но журнал
				// знает цену и для маршрута, выбранного до этой правки, и
				// переживает чистку localStorage. Берём САМУЮ СВЕЖУЮ из двух.
				const since = data?.active?.since ?? null;
				if (
					activeTag &&
					since &&
					Number.isFinite(Number(since.total)) &&
					(!chosen || chosen.tag !== activeTag || Number(chosen.at) < Number(since.at))
				) {
					chosen = { tag: activeTag, total: Number(since.total), at: Number(since.at) || Date.now() };
					storeChosen(activeTag, chosen.total, chosen.at);
				}
				rebuild();
			} catch {
				/* серверная половина могла не загрузиться - панель работает как справочник */
			}
		}

		/**
		 * Отправляет выбор маршрута серверу.
		 * @param {object} body - тело запроса к /api/openrouter-prices/switch
		 * @returns {Promise<object>} ответ сервера
		 */
		async function sendSwitch(body) {
			const response = await fetch('/api/openrouter-prices/switch', {
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body),
			});
			const data = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
			return data;
		}

		/**
		 * Подставляет провайдера из строки панели.
		 * @param {object} row - строка таблицы (tag, provider, total, speed)
		 */
		async function switchTo(row) {
			// Пока одно переключение в работе, второе не начинаем: два запроса
			// подряд дали бы гонку за один и тот же файл конфига.
			if (switchBusy) return;
			const modelKey = modelKeys[version];
			if (!modelKey) {
				switchMessage = {
					ok: false,
					text: 'Этот снимок модели не в каталоге сервера: переключение доступно для модели из providers-catalog.json.',
				};
				rebuild();
				return;
			}
			if (!row.tag) {
				switchMessage = { ok: false, text: `У ${row.provider} нет тега: переключить нельзя.` };
				rebuild();
				return;
			}
			// Провайдер, который минуту назад не отвечал: не запрещаем совсем
			// (он может ожить), но требуем второй клик - иначе маршрут встанет
			// на него и запросы начнут падать с 429 в середине работы.
			if (healthDown(row.tag) && confirmTag !== row.tag) {
				confirmTag = row.tag;
				switchMessage = {
					ok: false,
					text:
						`${row.provider}: проверка связи не прошла (${healthEntry(row.tag)?.note ?? 'отказ'}). ` +
						'Переключение поставит маршрут на него. Нажмите строку ещё раз, если всё равно нужно.',
				};
				rebuild();
				return;
			}
			// Провайдер без картинок: не запрещаем совсем (выкидывать нельзя),
			// но требуем второй клик - иначе фото молча перестанут отправляться.
			if (imageOk(row.tag) === false && confirmTag !== row.tag) {
				confirmTag = row.tag;
				switchMessage = {
					ok: false,
					text:
						`${row.provider} не принимает картинки: фото отправлять не получится. ` +
						'Нажмите строку ещё раз, если переключиться всё равно нужно.',
				};
				rebuild();
				return;
			}
			confirmTag = null;
			switchBusy = row.tag;
			switchMessage = null;
			rebuild();
			const started = Date.now();
			try {
				const data = await sendSwitch({
					model: modelKey,
					tag: row.tag,
					image: versionTakesImages(version) && imageOk(row.tag) !== false,
					// Живые цифры из этой же таблицы: сервер вставит их в имя
					// модели. Каталог на диске отстаёт, из-за него и стояло
					// $17.31 у Morph при настоящей цене $5.54.
					live: {
						provider: row.provider,
						quant: row.quant,
						total: row.total,
						speed: row.speed50,
					},
				});
				activeTag = row.tag;
				activeAuto = false;
				// Точка отсчёта: если провайдер подорожает, панель покажет,
				// насколько именно и с какой цены.
				chosen = { tag: row.tag, total: row.total, at: Date.now() };
				storeChosen(row.tag, row.total);
				switchMessage = {
					ok: true,
					text: data.changed
						? `Включён ${data.provider} для ${modelKey} (${data.quant}, ${fmtTotal(data.total)}, ${fmtSpeed(data.speed)} ток/с). Маршрут подставлен и проверен за ${Date.now() - started} мс. Новые запросы пойдут через него.`
						: `${data.provider} уже активен - конфиг не менялся.`,
				};
			} catch (error) {
				switchMessage = { ok: false, text: `Не переключилось: ${String(error?.message ?? error)}` };
			} finally {
				switchBusy = null;
				rebuild();
			}
		}

		/**
		 * Включает или выключает стандартный путь OpenRouter.
		 *
		 * Включён: маршрут без привязки к провайдеру - OpenRouter сам выбирает
		 * живого и подставляет запасного, если первый не отвечает.
		 * Выключен: возвращаемся к конкретному провайдеру, который был активен,
		 * а если его уже нет - к первому в таблице.
		 * @param {boolean} next - новое состояние
		 */
		async function switchAuto(next) {
			if (switchBusy) return;
			const modelKey = modelKeys[version];
			if (!modelKey) {
				switchMessage = {
					ok: false,
					text: 'Этот снимок модели не в каталоге сервера: переключение доступно для модели из providers-catalog.json.',
				};
				rebuild();
				return;
			}
			if (!next) {
				const rowsNow = snapshot.rows ?? [];
				const back = rowsNow.find((r) => r.tag === activeTag && r.tag) ?? rowsNow[0];
				if (back) return switchTo(back);
			}
			switchBusy = 'auto';
			switchMessage = null;
			rebuild();
			const started = Date.now();
			try {
				const data = await sendSwitch({ model: modelKey, auto: true });
				activeAuto = true;
				activeTag = null;
				switchMessage = {
					ok: true,
					text: data.changed
						? `Включён стандартный путь OpenRouter для ${modelKey}: провайдера выбирает сам OpenRouter, запасные разрешены. Маршрут проверен за ${Date.now() - started} мс.`
						: 'Стандартный путь уже включён - конфиг не менялся.',
				};
			} catch (error) {
				switchMessage = { ok: false, text: `Не переключилось: ${String(error?.message ?? error)}` };
			} finally {
				switchBusy = null;
				rebuild();
			}
		}

		/** Переключить показанную версию модели и запомнить выбор. */
		function setVersion(modelId) {
			if (version === modelId) return;
			version = modelId;
			storeVersion(modelId);
			rebuild();
			if (!(byVersion.get(modelId)?.rows)) load(false);
		}

		function subscribe(onChange) {
			subscribers.add(onChange);
			return () => subscribers.delete(onChange);
		}

		function getSnapshot() {
			return snapshot;
		}

		// ------------------------------------------------------------------
		// Форматирование
		// ------------------------------------------------------------------

		/** Цена за миллион токенов: мелкие значения требуют больше знаков. */
		function fmt(value) {
			if (!Number.isFinite(value)) return '—';
			if (value === 0) return '0';
			if (value < 0.01) return value.toFixed(5).replace(/0+$/, '').replace(/\.$/, '');
			if (value < 1) return value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
			return value.toFixed(2);
		}

		/** Итоговая сумма: всегда два знака. */
		function fmtTotal(value) {
			return Number.isFinite(value) ? value.toFixed(2) + ' $' : '—';
		}

		/** Деньги для счёта: $8.33 (знак впереди, как на сайте OpenRouter). */
		function fmtMoney(value) {
			return Number.isFinite(Number(value)) ? '$' + Number(value).toFixed(2) : '—';
		}

		/**
		 * Деньги платформы DeepSeek: валюта приходит в ответе и бывает
		 * юанем. Мелкие суммы показываем как на сайте: «<¥0.01».
		 * @param {number} value - сумма
		 * @param {string} currency - USD или CNY
		 * @returns {string} сумма со знаком валюты
		 */
		function fmtWallet(value, currency) {
			const amount = Number(value);
			if (!Number.isFinite(amount)) return '—';
			const sign = currency === 'CNY' ? '¥' : '$';
			if (amount > 0 && amount < 0.01) return '<' + sign + '0.01';
			if (amount < 0 && amount > -0.01) return '-' + sign + '0.01';
			return (amount < 0 ? '-' : '') + sign + Math.abs(amount).toFixed(2);
		}

		/**
		 * Сколько осталось до смены тарифа: «20 мин», «1 ч 05 мин», «13 ч».
		 * Минуты округляем вверх, чтобы «через 0 мин» не появлялось раньше
		 * времени: отсчёт идёт ровно до порога смены (владелец, 09.12.2026).
		 * @param {number} ms - миллисекунды до смены
		 * @returns {string} человеческая длительность
		 */
		function fmtLeft(ms) {
			const total = Math.max(1, Math.ceil(Number(ms) / 60000));
			const hours = Math.floor(total / 60);
			const minutes = total % 60;
			if (hours === 0) return `${minutes} мин`;
			if (minutes === 0) return `${hours} ч`;
			return `${hours} ч ${minutes} мин`;
		}

		/** Токены в удобном виде: 1818953088 -> "1,82 млрд". */		function fmtTokens(value) {
			const v = Number(value) || 0;
			if (v >= 1e9) return (v / 1e9).toFixed(2).replace('.', ',') + ' млрд';
			if (v >= 1e6) return (v / 1e6).toFixed(1).replace('.', ',') + ' млн';
			if (v >= 1e3) return Math.round(v / 1e3) + ' тыс.';
			return String(Math.round(v));
		}

		/** Скорость: целые токены в секунду. */
		function fmtSpeed(value) {
			return value > 0 ? Math.round(value).toString() : '—';
		}

		/** Задержка в миллисекундах -> секунды с одним знаком. */
		function fmtLatency(ms) {
			return ms > 0 ? (ms / 1000).toFixed(1) + ' с' : '—';
		}

		/** Скидка в процентах. */
		function fmtDiscount(value) {
			return value === null || value === undefined ? '—' : Math.round(value * 100) + '%';
		}

		/** Число замеров в удобном виде: 84274 -> 84,3 тыс. */
		function fmtRequests(value) {
			if (!(value > 0)) return '—';
			if (value >= 1000) return (value / 1000).toFixed(1).replace('.', ',') + ' тыс.';
			return String(Math.round(value));
		}

		/** Живость в процентах: 99,7 -> "99,7%". */
		function fmtUptime(value) {
			if (!Number.isFinite(value) || value <= 0) return '—';
			return value.toFixed(value >= 99.95 ? 0 : 1).replace('.', ',') + '%';
		}

		/** Разброс скорости: p50 -> p90, чтобы видеть провалы. */
		function fmtSpread(row) {
			if (!row.hasStats) return '—';
			const lo = Math.round(row.speed50);
			const hi = Math.round(row.speed90);
			return hi > lo ? `${lo}–${hi}` : String(lo);
		}

		// ------------------------------------------------------------------
		// Стили
		// ------------------------------------------------------------------

		const css = `
.op-root { display:flex; flex-direction:column; height:100%; min-height:0; font-size:13px; }
.op-head { padding:11px; border-bottom:1px solid var(--dsw-alias-border-l1); background:linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, transparent), transparent 72%); }
/* Шапка из двух половин: слева счёт OpenRouter, справа официальный DeepSeek.
   Одна сводка на всю ширину растягивала шапку на пол-экрана (просьба
   владельца 09.12.2026), поэтому делим её пополам и ужимаем отступы. */
.op-hero { display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:10px; align-items:stretch; }
@media (max-width: 780px) { .op-hero { grid-template-columns:minmax(0, 1fr); } }
.op-hero-col { display:flex; flex-direction:column; gap:7px; min-width:0; }
/* Карточки в половинах тянем на одну высоту: иначе у DeepSeek остаётся
   пустота под короткой карточкой. */
.op-hero-col > .op-account { flex:1; }
.op-hero-top { display:flex; align-items:center; gap:8px; min-width:0; }
.op-brand { font-weight:600; font-size:11px; letter-spacing:.06em; text-transform:uppercase; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
/* Пилюля с активным маршрутом: провайдер и его цена одной строкой. */
.op-chip { display:inline-flex; align-items:center; gap:5px; padding:2px 9px; border-radius:999px; font-size:11px; line-height:16px; white-space:nowrap; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-fill-l1); color:var(--dsw-alias-label-secondary); }
.op-hero-top .op-chip { margin-left:auto; }
.op-chip-on { border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 50%, transparent); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent); color:var(--dsw-alias-label-primary); }
.op-chip-bad { border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 50%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 13%, transparent); color:var(--dsw-alias-state-error-primary); }
.op-hint { padding:8px 10px; border-radius:8px; border-left:3px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 60%, transparent); background:var(--dsw-alias-fill-l1); color:var(--dsw-alias-label-secondary); font-size:11px; line-height:16px; }
/* Активный маршрут не отвечает: это важнее всех цен, поэтому красным. */
.op-alarm { margin-top:9px; padding:8px 10px; border-radius:8px; border-left:3px solid var(--dsw-alias-state-error-primary); font-weight:600; font-size:11.5px; background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); color:var(--dsw-alias-state-error-primary); line-height:16px; }
.op-bar { display:flex; gap:7px; align-items:center; flex-wrap:wrap; padding:9px 12px; border-bottom:1px solid var(--dsw-alias-border-l1); background:color-mix(in srgb, var(--dsw-alias-fill-l1) 45%, transparent); }
.op-btn { border:1px solid var(--dsw-alias-border-l2); border-radius:999px; background:transparent; color:var(--dsw-alias-label-primary); cursor:pointer; font-size:11px; padding:4px 11px; transition:background .12s ease, border-color .12s ease; }
.op-btn:hover:not(:disabled) { background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent); }
.op-btn:disabled { opacity:.5; cursor:default; }
.op-select { font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size:11px; padding:4px 8px; min-width:300px; max-width:430px; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-sm); background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); cursor:pointer; }
.op-select:hover { background:var(--dsw-alias-fill-l1); }
.op-select:focus { outline:none; border-color:var(--dsw-alias-brand-primary); }
.op-select option { background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); }
/* Стандартный путь OpenRouter: галочка сразу справа от списка моделей. */
.op-auto { display:inline-flex; align-items:center; gap:6px; font-size:11px; color:var(--dsw-alias-label-secondary); cursor:pointer; user-select:none; padding:4px 9px; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-sm); white-space:nowrap; }
.op-auto:hover { background:var(--dsw-alias-fill-l1); color:var(--dsw-alias-label-primary); }
.op-auto input { margin:0; accent-color:var(--dsw-alias-brand-primary); cursor:pointer; }
.op-auto-on { color:var(--dsw-alias-label-primary); border-color:var(--dsw-alias-brand-primary); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent); }
.op-auto:has(input:disabled) { opacity:.5; cursor:default; }
.op-stamp { color:var(--dsw-alias-label-tertiary); font-size:11px; margin-left:auto; }
.op-keybox { padding:7px 12px; border-bottom:1px solid var(--dsw-alias-border-l1); background:color-mix(in srgb, var(--dsw-alias-state-warning-primary) 10%, transparent); }
.op-keynote { color:var(--dsw-alias-label-secondary); font-size:11px; line-height:15px; margin-bottom:5px; }
.op-input { width:100%; box-sizing:border-box; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-sm); background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font-size:11px; padding:4px 7px; }
.op-input:focus { outline:none; border-color:var(--dsw-alias-brand-primary); }
.op-dim { color:var(--dsw-alias-label-tertiary); }
.op-scroll { flex:1; min-height:0; overflow-y:auto; overflow-x:auto; }
/* Таблица шириной по содержимому: иначе строки тянутся на весь монитор,
   а данные висят слева в маленькой кучке. */
.op-table { width:fit-content; }
/* Имя провайдера занимает фиксированные 170px: влезает и длинное
   название, и пометка «✕ нет фото». Поэтому цифры идут сразу за именем,
   а не у правого края окна через полэкрана пустоты. */
.op-headrow { display:grid; grid-template-columns:170px 68px 66px 66px 76px 46px 56px 54px 54px 64px 76px; gap:8px; padding:9px 14px; color:var(--dsw-alias-label-tertiary); font-size:10.5px; text-transform:uppercase; letter-spacing:.04em; position:sticky; top:0; background:var(--dsw-specific-menu); backdrop-filter:blur(6px); z-index:1; border-bottom:1px solid color-mix(in srgb, var(--dsw-alias-label-tertiary) 30%, transparent); }
.op-headrow > * { text-align:right; }
.op-headrow > *:first-child { text-align:left; }
.op-row { display:grid; grid-template-columns:170px 68px 66px 66px 76px 46px 56px 54px 54px 64px 76px; gap:8px; align-items:center; padding:8px 14px; line-height:1.35; cursor:pointer; transition:background .1s ease; }
/* Полосы вместо частокола линий: строки читаются глазом, а границы не
   шумят. Активная строка и наведение перекрывают полосу. */
.op-row:nth-child(even) { background:color-mix(in srgb, var(--dsw-alias-fill-l1) 75%, transparent); }
.op-row:hover { background:color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent); }
.op-row-active { background:linear-gradient(90deg, color-mix(in srgb, var(--dsw-alias-brand-primary) 26%, transparent), transparent 78%); box-shadow:inset 3px 0 0 var(--dsw-alias-brand-primary); }
.op-row-active .op-name::after { content:' · активен'; color:var(--dsw-alias-brand-primary); font-size:10px; }
.op-row-busy { opacity:.55; cursor:progress; }
.op-switch { margin:8px 12px 0; padding:6px 9px; border-radius:var(--dsw-radius-sm); font-size:11px; line-height:15px; background:var(--dsw-alias-fill-l1); color:var(--dsw-alias-label-secondary); }
.op-switch-ok { background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent); color:var(--dsw-alias-state-success-primary); }
.op-switch-bad { background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); color:var(--dsw-alias-state-error-primary); }
.op-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:500; }
/* Точка состояния перед провайдером: цвет берётся из класса связи. */
.op-dot { display:inline-block; vertical-align:middle; width:6px; height:6px; margin-right:6px; border-radius:50%; background:currentColor; }
.op-num { font-family:var(--dsw-font-mono); font-variant-numeric:tabular-nums; text-align:right; color:var(--dsw-alias-label-secondary); font-size:12.5px; }
.op-total { display:flex; align-items:baseline; justify-content:flex-end; flex-wrap:nowrap; white-space:nowrap; gap:5px; font-family:var(--dsw-font-mono); font-weight:600; text-align:right; }
/* Фаза тарифа: у DeepSeek в пиковые часы всё вдвое дороже.
   Подписи короткие и по-английски (просьба владельца 09.12.2026):
   MAX - дорогой тариф, красный; MIN - дешёвый, зелёный. */
.op-phase { flex:0 0 auto; font-size:9px; line-height:12px; font-weight:600; padding:0 4px; border-radius:6px; background:color-mix(in srgb, var(--dsw-alias-label-tertiary) 16%, transparent); color:var(--dsw-alias-label-tertiary); font-family:var(--dsw-font-sans); letter-spacing:.04em; }
.op-phase-peak { background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 20%, transparent); color:var(--dsw-alias-state-error-primary); }
.op-phase-off { background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent); color:var(--dsw-alias-state-success-primary); }
/* Самое дешёвое в денежной колонке: подсвечиваем только цифру, не строку. */
.op-cheap { color:var(--dsw-alias-state-success-primary); font-weight:600; }
/* Провайдер без картинок: крестик у имени и зачёркнутые цены. */
.op-row-noimg .op-num, .op-row-noimg .op-total { text-decoration:line-through; color:var(--dsw-alias-label-tertiary); }
.op-row-noimg .op-cheap { color:inherit; font-weight:400; }
.op-noimg { margin-left:6px; color:var(--dsw-alias-state-error-primary); font-size:10px; font-weight:600; white-space:nowrap; }
.op-row-noimg .op-name { color:var(--dsw-alias-label-secondary); }
.op-slow { color:var(--dsw-alias-state-warning-primary); }
/* Проверка связи: зелёное - ответил, красное - отказ, серое - не дождались. */
.op-live-ok { color:var(--dsw-alias-state-success-primary); }
.op-live-warn { color:var(--dsw-alias-state-warning-primary); }
.op-live-bad { color:var(--dsw-alias-state-error-primary); }
.op-live-unknown { color:var(--dsw-alias-label-tertiary); }
/* Результат старше 10 минут: цветов не показываем - данные устарели,
   а новая проверка запускается только кнопкой. */
.op-live-stale { color:var(--dsw-alias-label-tertiary); opacity:.7; }
/* Провайдер, который час назад не отвечал: приглушаем, но не выкидываем -
   он может ожить. Отказ виден в колонке «связь» и в подсказке. */
.op-row-down { opacity:.62; }
.op-row-down .op-name { color:var(--dsw-alias-label-secondary); }
.op-row-down .op-cheap { color:inherit; }
.op-dang { color:var(--dsw-alias-state-error-primary); }
.op-err { margin:10px 12px; padding:8px 10px; border-radius:var(--dsw-radius-sm); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); color:var(--dsw-alias-state-error-primary); font-size:11px; line-height:16px; }
.op-note { padding:9px 14px; color:var(--dsw-alias-label-tertiary); font-size:10px; line-height:15px; border-top:1px solid var(--dsw-alias-border-l1); }
/* Длинная инструкция не нужна постоянно: она разворачивается по клику. */
.op-note > summary { cursor:pointer; color:var(--dsw-alias-label-secondary); font-size:10.5px; outline:none; }
.op-note > summary:hover { color:var(--dsw-alias-label-primary); }
.op-note-text { padding-top:7px; }
/* Счёт OpenRouter: остаток денег и траты. Стоит в шапке рядом с профилем,
   чтобы было видно, пора пополнять или ещё рано. */
.op-account { display:flex; flex-direction:column; gap:7px; padding:10px 11px; border-radius:10px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-specific-menu); font-size:11px; line-height:16px; }
.op-acc-head { display:flex; align-items:baseline; gap:8px; min-width:0; flex-wrap:wrap; }
.op-acc-big { font-family:var(--dsw-font-mono); font-size:20px; font-weight:650; letter-spacing:-.02em; line-height:1.1; font-variant-numeric:tabular-nums; }
.op-acc-cap { color:var(--dsw-alias-label-tertiary); }
.op-acc-days { margin-left:auto; padding:2px 9px; border-radius:999px; white-space:nowrap; background:var(--dsw-alias-fill-l1); color:var(--dsw-alias-label-secondary); }
.op-acc-low .op-acc-big, .op-acc-low .op-acc-days { color:var(--dsw-alias-state-warning-primary); }
.op-acc-warn .op-acc-big, .op-acc-warn .op-acc-days { color:var(--dsw-alias-state-error-primary); }
.op-acc-warn .op-acc-days { background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); }
.op-acc-row { color:var(--dsw-alias-label-secondary); }
/* Плитки трат: сегодня / неделя / месяц одной строкой, без «табличек». */
.op-tiles { display:grid; grid-template-columns:repeat(4, minmax(0, 1fr)); gap:5px; }
.op-tile { padding:4px 7px; border-radius:8px; background:var(--dsw-alias-fill-l1); min-width:0; }
.op-tile-k { font-size:9.5px; letter-spacing:.05em; text-transform:uppercase; color:var(--dsw-alias-label-tertiary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.op-tile-v { font-family:var(--dsw-font-mono); font-size:12px; font-variant-numeric:tabular-nums; color:var(--dsw-alias-label-primary); }
/* Профиль токенов: три полоски вместо длинной строки цифр. */
.op-prof { display:flex; flex-direction:column; gap:3px; }
.op-prof-title { font-size:9.5px; letter-spacing:.05em; text-transform:uppercase; color:var(--dsw-alias-label-tertiary); }
.op-prof-row { display:flex; align-items:center; gap:7px; font-size:10.5px; color:var(--dsw-alias-label-tertiary); }
.op-prof-k { width:38px; flex:none; }
.op-track { flex:1; height:4px; border-radius:2px; overflow:hidden; background:var(--dsw-alias-fill-l1); }
.op-fill { display:block; height:100%; border-radius:2px; background:var(--dsw-alias-brand-primary); opacity:.8; }
.op-prof-v { width:66px; flex:none; text-align:right; font-family:var(--dsw-font-mono); font-variant-numeric:tabular-nums; }
/* Строка плагина в левой колонке: цена выше официального DeepSeek -
   вся строка красная; подорожал, но ещё дешевле эталона - жёлтая. */
button:has([data-or-sidebar="1"][data-or-over="1"]) { color:var(--dsw-alias-state-error-primary); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 13%, transparent); }
button:has([data-or-sidebar="1"][data-or-rise="1"][data-or-over="0"]) { color:var(--dsw-alias-state-warning-primary); }
/* Свёрнутый рейл шириной 36px: текст модели и цены в нём не помещается,
   поэтому оставляем только иконку. Классы DSH хешированные, поэтому
   проверяем и класс, и атрибут - что найдётся, тем и обрежем. */
.hHd-Xa_collapsed .op-side-text, [data-sidebar-collapsed="true"] .op-side-text { display:none; }
/* Рамка с ценой официального DeepSeek в строке слева: видно, стоит ли
   вообще работать напрямую. В пиковые часы цена удвоена - рамка красная,
   в непиковые - зелёная. Вторая строка - сколько осталось до смены тарифа. */
.op-side-ref { display:inline-flex; flex-direction:column; align-items:flex-start; gap:0; padding:1px 5px; border:1px solid currentColor; border-radius:6px; font-size:9.5px; line-height:12px; font-variant-numeric:tabular-nums; }
.op-side-ref-main { font-weight:600; }
.op-side-ref-left { font-size:9px; font-weight:400; opacity:.9; }
.op-side-ref-peak { color:var(--dsw-alias-state-error-primary); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent); }
.op-side-ref-off { color:var(--dsw-alias-state-success-primary); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent); }
`;

		const TAG_ID = 'dsh-plugin-openrouter-prices/panel.css';
		if (typeof document !== 'undefined') {
			// Тег не просто добавляем, а перезаписываем содержимое: иначе после
			// горячей перезагрузки модуля в браузере остались бы старые стили,
			// и правки в оформлении требовали бы F5.
			let tag = document.querySelector('style[data-plugin-css=' + JSON.stringify(TAG_ID) + ']');
			if (tag === null) {
				tag = document.createElement('style');
				tag.dataset.plugin = 'dsh-plugin-openrouter-prices';
				tag.dataset.pluginCss = TAG_ID;
				document.head.appendChild(tag);
			}
			if (tag.textContent !== css) tag.textContent = css;
		}

		// ------------------------------------------------------------------
		// Компоненты
		// ------------------------------------------------------------------

		/**
		 * Счёт OpenRouter и наш профиль токенов - короткой сводкой.
		 *
		 * Зачем: панель показывает цены за миллион токенов, но не отвечает на
		 * бытовой вопрос «сколько денег осталось и хватит ли». Остаток берём
		 * из /api/v1/credits (total_credits - total_usage, как на сайте), траты
		 * за сутки/неделю/месяц - из /api/v1/key.
		 *
		 * Токены в этой сводке - ВЕСА ПРОФИЛЯ, а не расход по счёту: обычному
		 * ключу OpenRouter суммы токенов не отдаёт (проверено 09.12.2026,
		 * /api/v1/activity -> 403 "Only management keys can fetch activity").
		 * Поэтому подписано «наш профиль», чтобы цифру нельзя было принять за
		 * потраченные токены аккаунта.
		 *
		 * @param {object|null} data - ответ /api/openrouter-prices/account
		 * @returns {object|null} элемент React
		 */
		function accountBlock(data) {
			if (!data) return null;
			if (data.error) {
				return h(
					'div',
					{ className: 'op-account' },
					h('div', { className: 'op-acc-row op-dang' }, 'Счёт OpenRouter: ' + data.error)
				);
			}
			const balance = Number(data.balance) || 0;
			const credits = Number(data.credits) || 0;
			const weekly = Number(data.weekly) || 0;
			// Недельный темп устойчивее дневного: в день без работы он нулевой
			// и «хватит навсегда» - неправда.
			const perDay = weekly > 0 ? weekly / 7 : 0;
			const days = perDay > 0 ? Math.floor(balance / perDay) : null;
			const tone =
				days !== null && days <= 2 ? ' op-acc-warn' : days !== null && days <= 7 ? ' op-acc-low' : '';
			const profileTotal =
				PROFILE.cacheRead + PROFILE.freshInput + PROFILE.output || 1;
			const tile = (key, label, value) =>
				h(
					'div',
					{ key, className: 'op-tile' },
					h('div', { className: 'op-tile-k' }, label),
					h('div', { className: 'op-tile-v' }, value)
				);
			const bar = (key, label, value) =>
				h(
					'div',
					{ key, className: 'op-prof-row' },
					h('span', { className: 'op-prof-k' }, label),
					h(
						'span',
						{ className: 'op-track' },
						h('span', {
							className: 'op-fill',
							style: { width: Math.max(2, Math.round((value / profileTotal) * 100)) + '%' },
						})
					),
					h('span', { className: 'op-prof-v' }, fmtTokens(value))
				);
			return h(
				'div',
				{ className: 'op-account' + tone },
				h(
					'div',
					{ className: 'op-acc-head' },
					h('span', { className: 'op-acc-big' }, fmtMoney(balance)),
					h('span', { className: 'op-acc-cap' }, ` остаток · пополнено ${fmtMoney(credits)}`),
					days !== null
						? h(
								'span',
								{ className: 'op-acc-days' },
								`хватит на ${days} дн` + (days <= 7 ? ' — пора пополнять' : '')
							)
						: null
				),
				h(
					'div',
					{ className: 'op-tiles' },
					tile('used', 'всего', fmtMoney(data.usage)),
					tile('day', 'сегодня', fmtMoney(data.daily)),
					tile('week', 'неделя', fmtMoney(weekly)),
					tile('month', 'месяц', fmtMoney(data.monthly))
				),
				h(
					'div',
					{
						className: 'op-prof',
						title:
							'Это веса нашего профиля, на которых считается колонка «итого». ' +
							'Сумму токенов по счёту OpenRouter обычному ключу не отдаёт — ' +
							'только management-ключом.',
					},
					h('div', { className: 'op-prof-title' }, 'наш профиль токенов'),
					bar('cache', 'кэш', PROFILE.cacheRead),
					bar('input', 'вход', PROFILE.freshInput),
					bar('output', 'выход', PROFILE.output)
				)
			);
		}

		/**
		 * Счёт официального аккаунта DeepSeek - правая половина шапки.
		 *
		 * Зачем: рядом с деньгами OpenRouter нужна вторая точка отсчёта -
		 * сколько лежит на самом DeepSeek и сколько там потрачено. Без неё
		 * непонятно, выгоден ли вообще обход через OpenRouter.
		 *
		 * Откуда: серверная половина читает вход приложения на
		 * platform.deepseek.com (тот же, что в «Настройки → Аккаунт») и
		 * возвращает normal_wallets, bonus_wallets и total_costs. Трат за
		 * сутки/неделю платформа не отдаёт - только за всё время, поэтому
		 * подписано «потрачено».
		 *
		 * @param {object|null} data - ответ /api/openrouter-prices/deepseek
		 * @returns {object} элемент React
		 */
		function deepseekBlock(data) {
			const head = (chip) =>
				h(
					'div',
					{ className: 'op-hero-top' },
					h('span', { className: 'op-brand' }, 'DeepSeek'),
					h('span', { className: 'op-chip' + (chip ? ' op-chip-on' : '') }, 'официальный аккаунт')
				);
			if (!data) {
				return h(
					'div',
					{ className: 'op-hero-col' },
					head(false),
					h(
						'div',
						{ className: 'op-account' },
						h(
							'div',
							{ className: 'op-acc-head' },
							h('span', { className: 'op-acc-big op-dim' }, '—'),
							h('span', { className: 'op-acc-cap' }, ' счёт загружается')
						)
					)
				);
			}
			if (data.error) {
				return h(
					'div',
					{ className: 'op-hero-col' },
					head(false),
					h(
						'div',
						{ className: 'op-account' },
						h('div', { className: 'op-acc-row op-dang' }, String(data.error))
					)
				);
			}
			if (data.signedOut) {
				return h(
					'div',
					{ className: 'op-hero-col' },
					head(false),
					h(
						'div',
						{ className: 'op-account' },
						h(
							'div',
							{ className: 'op-acc-head' },
							h('span', { className: 'op-acc-big op-dim' }, '—'),
							h('span', { className: 'op-acc-cap' }, ' вход не выполнен')
						)
					)
				);
			}
			const wallets = (Array.isArray(data.wallets) ? data.wallets : []).filter((wallet) =>
				Number.isFinite(Number(wallet?.balance))
			);
			const primaryIndex = Math.max(
				0,
				wallets.findIndex((wallet) => Number(wallet.balance) > 0)
			);
			const primary = wallets[primaryIndex] ?? null;
			const rest = wallets.filter((_, index) => index !== primaryIndex);
			const bonus = (Array.isArray(data.bonus) ? data.bonus : []).filter(
				(wallet) => Number(wallet?.balance) > 0
			);
			const spent = (Array.isArray(data.spent) ? data.spent : []).filter(
				(cost) => Number(cost?.amount) > 0
			);
			const low = primary !== null && Number(primary.balance) <= 0;
			const restText = rest
				.map((wallet) => fmtWallet(wallet.balance, wallet.currency))
				.join(' · ');
			const bonusText = bonus
				.map((wallet) => fmtWallet(wallet.balance, wallet.currency))
				.join(' · ');
			// Траты по дням приходят только когда платформа их отдала (иногда
			// отвечает защитой WAF) - тогда рисуем те же плитки, что слева.
			const usage = data.usage && typeof data.usage === 'object' ? data.usage : null;
			const currency = usage?.currency ?? primary?.currency ?? 'USD';
			const spentValue = spent.find((cost) => cost.currency === currency)?.amount;
			const tile = (key, label, value) =>
				h(
					'div',
					{ key, className: 'op-tile' },
					h('div', { className: 'op-tile-k' }, label),
					h('div', { className: 'op-tile-v' }, value)
				);
			const tiles = [
				tile(
					'total',
					'всего',
					spentValue === undefined ? '—' : fmtWallet(spentValue, currency)
				),
			];
			if (usage) {
				tiles.push(tile('today', 'сегодня', fmtWallet(usage.today, currency)));
				tiles.push(tile('week', 'неделя', fmtWallet(usage.week, currency)));
				tiles.push(tile('month', 'месяц', fmtWallet(usage.month, currency)));
			}
			// Прогноз по недельному темпу - как у счёта OpenRouter: дневной
			// слишком дёрганый, в день без работы он нулевой.
			const weekly = Number(usage?.week) || 0;
			const perDay = weekly > 0 ? weekly / 7 : 0;
			const days =
				perDay > 0 && primary !== null && Number(primary.balance) > 0
					? Math.floor(Number(primary.balance) / perDay)
					: null;
			// Тот же тон, что у счёта OpenRouter: меньше 7 дней - жёлтый,
			// меньше 2 - красный.
			const tone = low || (days !== null && days <= 2)
				? ' op-acc-warn'
				: days !== null && days <= 7
					? ' op-acc-low'
					: '';
			return h(
				'div',
				{ className: 'op-hero-col' },
				head(true),
				h(
					'div',
					{ className: 'op-account' + tone },
					h(
						'div',
						{ className: 'op-acc-head' },
						h(
							'span',
							{ className: 'op-acc-big' },
							primary ? fmtWallet(primary.balance, primary.currency) : '—'
						),
						h(
							'span',
							{ className: 'op-acc-cap' },
							' остаток' + (restText ? ` · ${restText}` : '') + (bonusText ? ` · бонус ${bonusText}` : '')
						),
						days !== null
							? h(
									'span',
									{ className: 'op-acc-days' },
									`хватит на ${days} дн` + (days <= 7 ? ' — пора пополнять' : '')
								)
							: null
					),
					h('div', { className: 'op-tiles' }, ...tiles)
				)
			);
		}

		/**
		 * Сама панель: сводка, подсказка и прокручиваемая таблица.
		 * @returns {object} элемент React
		 */
		function PricesPanel() {
			const state = react.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

			react.useEffect(() => {
				// Никаких проверок связи здесь нет: они платные, поэтому только
				// по нажатию «Проверить связь».
				load(false);
				refreshActive();
				const timer = setInterval(() => {
					load(true);
					refreshActive();
				}, REFRESH_MS);
				return () => clearInterval(timer);
			}, []);

			const rows = state.rows ?? [];
			const reference = state.reference;
			const referenceElsewhere = reference && state.referenceFrom !== state.version;
			// Эталон - НЕУДВОЕННАЯ (непиковая) цена официального DeepSeek:
			// это та сумма, выше которой всё помечается красным. В пиковые
			// часы официальный DeepSeek стоит вдвое дороже, но эталон от
			// этого не меняется (владелец, 09.12.2026). Сама строка DeepSeek
			// показывает цену, действующую сейчас, с пометкой фазы.
			const referencePrice = reference ? (reference.totalOff ?? reference.total) : null;
			const referencePeak = reference ? (reference.totalPeak ?? reference.total) : null;
			const referencePhase = reference ? reference.phaseNow : null;
			// Активный маршрут и его переплата против официального DeepSeek.
			// Показываем только переплату: выбор провайдера - решение человека,
			// панель его не оспаривает.
			const activeRow = state.activeTag
				? (rows.find((row) => row.tag === state.activeTag) ?? null)
				: null;
			const overPay =
				activeRow && referencePrice > 0 && activeRow.total > referencePrice
					? activeRow.total - referencePrice
					: 0;
			const clock = state.at
				? new Date(state.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
				: '—';
			const activeLabel = activeRow
				? `${activeRow.provider} · ${fmtTotal(activeRow.total)}`
				: state.activeAuto
					? 'стандартный путь'
					: 'маршрут не выбран';
			const chipTone =
				overPay > 0 ? ' op-chip-bad' : activeRow || state.activeAuto ? ' op-chip-on' : '';
			// Строка состояния в шапке: провайдер и его цена, без описаний —
			// цвет и так показывает, дорого или дёшево (просьба 09.12.2026).
			const chipTitle = activeRow
				? `${activeRow.provider} (${activeRow.quant || '-'}) — ${fmtTotal(activeRow.total)}` +
					(overPay > 0 ? `, переплата ${fmtTotal(overPay)} против официального ${REFERENCE_PROVIDER}` : '')
				: 'Активный маршрут ещё не определён';

			const children = [];

			children.push(
				h(
					'div',
					{ className: 'op-head', key: 'head' },
					h(
						'div',
						{ className: 'op-hero' },
						h(
							'div',
							{ className: 'op-hero-col' },
							h(
								'div',
								{ className: 'op-hero-top' },
								h('span', { className: 'op-brand' }, 'OpenRouter'),
								h('span', { className: 'op-chip' + chipTone, title: chipTitle }, activeLabel)
							),
							accountBlock(state.account)
						),
						deepseekBlock(state.deepseek)
					),
					// Самое важное сообщение панели: маршрут стоит на том, кто
					// не отвечает. Без него красная клетка в колонке «связь»
					// теряется среди сорока зелёных.
					state.activeTag && healthDown(state.activeTag)
						? h(
								'div',
								{ className: 'op-alarm' },
								`Активный маршрут — ${rows.find((r) => r.tag === state.activeTag)?.provider ?? state.activeTag}` +
									` — не отвечает (${healthEntry(state.activeTag)?.note ?? 'отказ'}). ` +
									'Запросы будут падать: переключитесь на любого зелёного.'
							)
						: null,
					// Второе уведомление: маршрут работает, но обходится дороже,
					// чем официальный DeepSeek по непиковому тарифу. Не запрет и
					// не совет - просто цифра на виду, чтобы выбор был осознанным.
					overPay > 0
						? h(
								'div',
								{ className: 'op-alarm' },
								`Цена завышена: ${activeRow.provider} (${activeRow.quant || '-'}) — ` +
									`${fmtTotal(activeRow.total)}, эталон официального ${REFERENCE_PROVIDER} ` +
									`(непиковый) — ${fmtTotal(referencePrice)}. Переплата ${fmtTotal(overPay)} ` +
									`(${Math.max(1, Math.round((overPay / referencePrice) * 100))}%).`
							)
						: null,
					// Подорожание с момента выбора: у OpenRouter акции кончаются
					// молча, и провайдер, выбранный за $3,21, утром стоит $20,56.
					state.rise > 0 && state.chosenHere
						? h(
								'div',
								{ className: 'op-hint' },
								`Цена выросла: ${state.activeRow?.provider ?? 'провайдер'} было ` +
									`${fmtTotal(state.chosenHere.total)} в ` +
									`${new Date(state.chosenHere.at).toLocaleString('ru-RU', {
										day: '2-digit',
										month: '2-digit',
										hour: '2-digit',
										minute: '2-digit',
									})}, сейчас ${fmtTotal((state.activeRow?.total ?? 0))} — ` +
									`на ${fmtTotal(state.rise)} дороже.`
							)
						: null,
					state.activeAuto
						? h(
								'div',
								{ className: 'op-hint' },
								'Стандартный путь OpenRouter: провайдера выбирает сам OpenRouter, ' +
									'цена зависит от того, кого он выберет.'
							)
						: null
				)
			);

			children.push(
				h(
					'div',
					{ className: 'op-bar', key: 'bar' },
					h(
						'select',
						{
							className: 'op-select',
							value: state.version,
							title: 'Модель, чьи провайдеры и цены смотрим',
							onChange: (event) => setVersion(event.currentTarget.value),
						},
						...MODEL_GROUPS.map((group) => {
							const inGroup = versions.filter((v) => v.group === group.key);
							if (inGroup.length === 0) return null;
							return h(
								'optgroup',
								{ key: group.key, label: group.label },
								...inGroup.map((v) =>
									h('option', { key: v.id, value: v.id }, `${v.id} — ${v.note}`)
								)
							);
						})
					),
					h(
						'label',
						{
							className: 'op-auto' + (state.activeAuto ? ' op-auto-on' : ''),
							key: 'auto',
							title:
								'Стандартный путь OpenRouter: маршрут без привязки к провайдеру. ' +
								'OpenRouter сам выбирает живого и подставляет запасного, если первый ' +
								'не отвечает. Выключите - вернётесь к конкретному провайдеру.',
						},
						h('input', {
							type: 'checkbox',
							checked: state.activeAuto === true,
							disabled: state.switchBusy !== null || !modelKeys[state.version],
							onChange: (event) => switchAuto(event.currentTarget.checked),
						}),
						'Стандартный путь OpenRouter'
					),
					reference
						? h(
								'span',
								{
									className: 'op-chip',
									key: 'ref',
									title:
										`Эталон — непиковый (неудвоенный) тариф ${REFERENCE_PROVIDER}: ` +
										`${fmtTotal(referencePrice)}. ` +
										(reference.phased
											? `В пиковые часы он стоит ${fmtTotal(referencePeak)} ` +
												`(сейчас ${referencePhase === 'peak' ? 'как раз пиковые часы' : 'непиковый тариф'}). `
											: '') +
										'Всё, что дороже эталона, отмечено красным.' +
										(referenceElsewhere ? ' Цена взята из другой версии модели.' : ''),
								},
								`эталон ${REFERENCE_PROVIDER} ${fmtTotal(referencePrice)}`
							)
						: null,
					h(
						'button',
						{
							className: 'op-btn',
							type: 'button',
							onClick: () => load(true),
							disabled: state.loading,
						},
						state.loading ? 'Обновляю…' : 'Обновить'
					),
					h(
						'button',
						{
							className: 'op-btn',
							type: 'button',
							onClick: () => probeHealth(),
							disabled: healthBusy || probeBusy || state.loading || rows.length === 0,
							title:
								'Отправить каждому провайдеру по три коротких запроса и проверить, ' +
								'отвечает ли он прямо сейчас. Стоит около $0,00002 за провайдера, ' +
								'весь список — меньше цента.',
						},
						healthBusy ? `проверяю ${healthDone}/${healthTotal}…` : 'Проверить связь'
					),
					h(
						'button',
						{
							className: 'op-btn',
							type: 'button',
							onClick: () => probeImages(),
							disabled:
								probeBusy ||
								healthBusy ||
								state.loading ||
								rows.length === 0 ||
								!versionTakesImages(state.version),
							title:
								versionTakesImages(state.version)
									? 'Отправить каждому провайдеру синий квадрат и проверить, ' +
										'принимает ли он картинки'
									: 'V4 Pro — текстовая модель: картинки не поддерживаются, проверка не нужна',
						},
						probeBusy ? `проверяю ${probeDone}/${probeTotal}…` : 'Проверить фото'
					),
					h('span', { className: 'op-stamp' }, 'обновлено ' + clock)
				)
			);

			// Поле ввода появляется, если OpenRouter не вернул статистику:
			// например, в окружении DSH нет ключа или сохранённый ключ устарел.
			if (state.withStats === 0) {
				children.push(
					h(
						'div',
						{ className: 'op-keybox', key: 'key' },
						h(
							'div',
							{ className: 'op-keynote' },
							'OpenRouter не вернул статистику — ключ не задан или устарел. ' +
								'Вставьте новый ключ с openrouter.ai/settings/keys и нажмите Enter.'
						),
						h('input', {
							className: 'op-input',
							type: 'password',
							placeholder: 'sk-or-...',
							onKeyDown: (event) => {
								if (event.key === 'Enter') setApiKey(event.currentTarget.value);
							},
						})
					)
				);
			}

			if (state.error) {
				children.push(
					h('div', { className: 'op-err', key: 'err' }, 'Не удалось получить цены: ' + state.error)
				);
			}

			const list = [
				h(
					'div',
					{ className: 'op-headrow', key: 'hr' },
					h('div', null, 'Провайдер'),
					h('div', null, 'кэш/1M'),
					h('div', null, 'вход/1M'),
					h('div', null, 'выход/1M'),
					h('div', null, 'итого'),
					h('div', null, 'скидка'),
					h('div', null, 'ток/с'),
					h('div', null, 'p50–p90'),
					h('div', null, 'задерж.'),
					h('div', null, 'связь'),
					h('div', null, 'замеров')
				),
			];

			if (rows.length === 0 && !state.loading) {
				list.push(
					h('div', { className: 'op-note', key: 'empty' }, 'Список пуст. Нажмите «Обновить».')
				);
			}

			// Минимумы по денежным колонкам: подсвечиваем только самые дешёвые
			// цифры в каждой колонке, а не всю строку. Строка целиком больше
			// не выделяется - иначе глаз цепляется за фон вместо цены.
			// Провайдеры без картинок в минимумы не идут: рекомендовать их
			// зелёным нельзя, они хуже, хоть и дешевле.
			// У текстовой V4 Pro проверки фото не применяются: пометки «нет
			// фото» от Flash-версий не должны выбрасывать её провайдеров из
			// минимумов.
			const imagesAllowed = versionTakesImages(state.version);
			const usable = rows.filter(
				(r) => (!imagesAllowed || imageOk(r.tag) !== false) && !healthDown(r.tag)
			);
			const cheapest = {
				cache: Math.min(...usable.filter((r) => r.cache > 0).map((r) => r.cache)),
				input: Math.min(...usable.filter((r) => r.input > 0).map((r) => r.input)),
				output: Math.min(...usable.filter((r) => r.output > 0).map((r) => r.output)),
				total: Math.min(...usable.map((r) => r.total)),
			};
			const isCheap = (value, key) =>
				Number.isFinite(value) && Number.isFinite(cheapest[key]) && value > 0 && value === cheapest[key];

			for (const row of rows) {
				const overReference = referencePrice > 0 && row.total > referencePrice;
				const isSlow = row.speed50 > 0 && row.speed50 < MIN_SPEED;
				const noImages = imagesAllowed && imageOk(row.tag) === false;
				const unknownImages = imagesAllowed && imageOk(row.tag) === undefined;
				const down = healthDown(row.tag);
				const entry = healthEntry(row.tag);

				list.push(
					h(
						'div',
						{
							className:
								'op-row' +
								(row.tag && row.tag === activeTag ? ' op-row-active' : '') +
								(switchBusy && switchBusy === row.tag ? ' op-row-busy' : '') +
								(noImages ? ' op-row-noimg' : '') +
								(down ? ' op-row-down' : ''),
							key: row.tag || row.provider,
							onClick: () => switchTo(row),
							role: 'button',
							tabIndex: 0,
							onKeyDown: (event) => {
								if (event.key === 'Enter' || event.key === ' ') switchTo(row);
							},
							title:
								`${row.provider} (${row.quant})\n` +
								(!imagesAllowed
									? 'картинки: не поддерживаются (V4 Pro — только текст)\n'
									: noImages
										? 'КАРТИНКИ: не принимает - фото отправить не получится\n'
										: unknownImages
											? 'картинки: не проверялись (нажмите «Проверить фото»)\n'
											: 'картинки: принимает\n') +
								`кэш $${fmt(row.cache)} /1M\n` +
								`вход $${fmt(row.input)} /1M\n` +
								`выход $${fmt(row.output)} /1M\n` +
								`доля кэша в затратах: ${row.cacheShare.toFixed(1)}%\n` +
								(row.phased
									? `тариф: сейчас ${row.phaseNow === 'peak' ? 'пиковый' : 'непиковый'}; ` +
										`непик ${fmtTotal(row.totalOff)}, пик ${fmtTotal(row.totalPeak)}\n`
									: '') +
								(row.hasStats
									? `скорость p50 ${Math.round(row.speed50)} / p90 ${Math.round(row.speed90)} / p99 ${Math.round(row.speed99)} ток/с\n` +
										`задержка p50 ${fmtLatency(row.latency50)} / p90 ${fmtLatency(row.latency90)}\n`
									: 'скорость: нет данных (нужен ключ API)\n') +
								`живость 5 мин ${fmtUptime(row.uptime5)} / 30 мин ${fmtUptime(row.uptime30)} / сутки ${fmtUptime(row.uptime1d)}\n` +
								(entry
									? `проверка сейчас: ${entry.ok === true ? 'отвечает' : entry.ok === false ? 'ОТКАЗ' : 'нет ответа'}` +
										`, ${healthSuccess(entry, HEALTH_ATTEMPTS)}/${Number(entry.attempts) || HEALTH_ATTEMPTS} попыток` +
										`${entry.ms ? `, среднее ${entry.ms} мс` : ''}${entry.note ? ` (${entry.note})` : ''}` +
										`, в ${new Date(entry.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}\n`
									: 'проверка сейчас: не проводилась\n') +
								`замеров за 30 мин: ${fmtRequests(row.requests)}`,
						},
						h(
							'div',
							{ className: 'op-name' },
							h('span', { className: 'op-dot ' + healthClass(row.tag) }),
							row.provider,
							noImages
								? h(
										'span',
										{
											className: 'op-noimg',
											title: 'Провайдер не принимает картинки: фото он прочитать не сможет',
										},
										'✕ нет фото'
									)
								: null
						),
						h('div', { className: 'op-num' + (isCheap(row.cache, 'cache') ? ' op-cheap' : '') }, fmt(row.cache)),
						h('div', { className: 'op-num' + (isCheap(row.input, 'input') ? ' op-cheap' : '') }, fmt(row.input)),
						h('div', { className: 'op-num' + (isCheap(row.output, 'output') ? ' op-cheap' : '') }, fmt(row.output)),
						h(
							'div',
							{
								className:
									'op-total' +
									(isCheap(row.total, 'total') ? ' op-cheap' : '') +
									(overReference ? ' op-dang' : ''),
								title: row.phased
									? `сейчас ${row.phaseNow === 'peak' ? 'пиковый тариф' : 'непиковый тариф'}: ` +
										`${fmtTotal(row.total)}; непик ${fmtTotal(row.totalOff)}, ` +
										`пик ${fmtTotal(row.totalPeak)}`
									: undefined,
							},
							fmtTotal(row.total),
							row.phased
								? h(
										'span',
										{
											className:
												'op-phase' +
												(row.phaseNow === 'peak' ? ' op-phase-peak' : ' op-phase-off'),
										},
										row.phaseNow === 'peak' ? 'MAX' : 'MIN'
									)
								: null
						),
						h('div', { className: 'op-num' }, fmtDiscount(row.discount)),
						h('div', { className: 'op-num' + (isSlow ? ' op-slow' : '') }, fmtSpeed(row.speed50)),
						h('div', { className: 'op-num op-dim' }, fmtSpread(row)),
						h('div', { className: 'op-num' }, fmtLatency(row.latency50)),
						h(
							'div',
							{ className: 'op-num ' + healthClass(row.tag) },
							healthLabel(row.tag)
						),
						h('div', { className: 'op-num' }, fmtRequests(row.requests))
					)
				);
			}

			children.push(
				h('div', { className: 'op-scroll', key: 'scroll' }, h('div', { className: 'op-table' }, list))
			);

			if (switchMessage) {
				children.push(
					h(
						'div',
						{
							className: 'op-switch ' + (switchMessage.ok ? 'op-switch-ok' : 'op-switch-bad'),
							key: 'switch',
						},
						switchMessage.text
					)
				);
			}

			if (probeMessage) {
				children.push(
					h(
						'div',
						{
							className: 'op-switch ' + (probeMessage.ok ? 'op-switch-ok' : 'op-switch-bad'),
							key: 'probe',
						},
						probeMessage.text
					)
				);
			}

			if (healthMessage) {
				children.push(
					h(
						'div',
						{
							className: 'op-switch ' + (healthMessage.ok ? 'op-switch-ok' : 'op-switch-bad'),
							key: 'health',
						},
						healthMessage.text
					)
				);
			}

			children.push(
				h(
					'details',
					{ className: 'op-note', key: 'note' },
					h('summary', null, 'как читать таблицу'),
					h(
						'div',
						{ className: 'op-note-text' },
						'Нажмите строку — провайдер станет активным маршрутом: конфиг подставляется ' +
							'и проверяется сборкой, при ошибке правка откатывается. Зелёным — самая ' +
							'дешёвая цифра в своей колонке (кэш, вход, выход, итого). Красным — дороже ' +
							`эталона. Оранжевым — скорость ниже ${MIN_SPEED} ток/с. Столбец «p50–p90» — разброс ` +
							'скорости: широкий значит, что провайдер иногда проседает. «✕ нет фото» — ' +
							'провайдер не принимает картинки: цены зачёркнуты, в зелёные минимумы он не ' +
							'идёт, а переключение спросит подтверждение. Столбец «связь» — настоящие ' +
							`ответы провайдера: каждому уходит ${HEALTH_ATTEMPTS} коротких запроса. «✓ 3/3» — ` +
							'отвечает стабильно, «⚠ 1/3» — через раз (у него лимит), «✕ 429», «✕ баланс», ' +
							'«✕ 404» — отказ с причиной, «? таймаут» — не дождались. Обе проверки платные, ' +
							'поэтому запускаются ТОЛЬКО кнопкой: ни при открытии панели, ни по таймеру ' +
							'ничего не тратится. Весь список стоит меньше цента — измерено по счётчику ' +
							'ключа. Серым — результат старше 10 минут: он ещё виден, но уже не значит ' +
							'«проверено сейчас». «Проверить фото» — отдельная проверка картинок: ' +
							'каждому уходит синий квадрат. Красная строка «Цена завышена» появляется, ' +
							'когда активный маршрут дороже официального DeepSeek по непиковому тарифу: ' +
							'сравниваем с минимумом, а не с дневной надбавкой, и показываем саму ' +
							'переплату. В левой колонке — выбранный провайдер и его настоящая цена: ' +
							'строка красная, если цена выше официального DeepSeek, жёлтая с «↑» — если ' +
							'подорожала после выбора.'
					)
				)
			);

			return h('div', { className: 'op-root' }, children);
		}

		/**
		 * Иконка панели в левой колонке: выбранный провайдер и его настоящая цена.
		 *
		 * Что здесь важно (просьба владельца 09.12.2026):
		 *   - НЕ минимум по таблице, а цена того провайдера, через который
		 *     реально идут запросы: минимум показывал $3,21, даже когда
		 *     маршрут стоял на $20,56, и это вводило в заблуждение;
		 *   - вместо подписи «Цены OpenRouter» - имя провайдера из активного
		 *     маршрута и его цена (сама подпись слота пустая, см. apply ниже);
		 *     модель в строку не ставим, она есть в подсказке;
		 *   - если с момента выбора цена выросла, рядом стоит «↑», а в
		 *     подсказке написано, с какой цены выросла и когда;
		 *   - если цена выше официального DeepSeek, вся строка в левой
		 *     колонке красная - это видно, даже не открывая панель.
		 *
		 * @returns {object} элемент React
		 */
		function PricesIcon() {
			const state = react.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
			react.useEffect(() => {
				load(false);
				refreshActive();
			}, []);

			// Отсчёт до смены тарифа должен идти сам: обновление цен раз в
			// полчаса для «через 12 мин» слишком редкое. Тикер бесплатный -
			// он только перерисовывает строку. Когда отсчёт дошёл до нуля,
			// цены перечитываются один раз, чтобы тариф и цвет сменились.
			const [, tick] = react.useState(0);
			const reloadedFor = react.useRef(null);
			react.useEffect(() => {
				const timer = setInterval(() => {
					tick((n) => n + 1);
					const at = getSnapshot().reference?.nextChangeAt ?? null;
					if (at && Date.now() >= at && reloadedFor.current !== at) {
						reloadedFor.current = at;
						load(true);
					}
				}, 15000);
				return () => clearInterval(timer);
			}, []);

			const activeRow = state.activeRow ?? null;
			const reference = state.reference;
			// Эталон - непиковая (неудвоенная) цена DeepSeek, та самая сумма,
			// выше которой всё красное.
			const referencePrice = reference ? (reference.totalOff ?? reference.total) : null;
			// А в рамочке справа - цена официального DeepSeek СЕЙЧАС: в пик
			// она удвоена, и это и есть ответ на вопрос «можно ли сейчас
			// работать напрямую».
			const referencePriceIcon = reference ? reference.total : null;
			// Сколько осталось до смены тарифа (до порога, не «примерно»).
			const nextChangeAt = reference?.nextChangeAt ?? null;
			const leftMs = nextChangeAt ? nextChangeAt - Date.now() : null;
			const over =
				activeRow && referencePrice > 0 && activeRow.total > referencePrice
					? activeRow.total - referencePrice
					: 0;
			const rise = Number(state.rise) > 0 ? Number(state.rise) : 0;

			// В строке слева - имя провайдера из активного маршрута и его цена.
			// Модель сюда не ставим: владелец просил видеть именно провайдера,
			// которого выбрал конфиг. Модель остаётся в подсказке.
			const routeKey =
				typeof state.activeModel === 'string' && modelKeys[state.activeModel]
					? modelKeys[state.activeModel]
					: typeof state.activeRoute === 'string' && state.activeRoute.startsWith('openrouter-active-')
						? state.activeRoute.slice('openrouter-active-'.length)
						: null;
			const providerName = activeRow
				? activeRow.provider
				: state.activeAuto
					? 'авто'
					: 'провайдер';

			const price = activeRow
				? fmtTotal(activeRow.total)
				: state.activeAuto
					? 'авто'
					: '—';

			const lines = [
				activeRow
					? `${activeRow.provider} (${activeRow.quant || '-'}) — ${fmtTotal(activeRow.total)}`
					: 'активный провайдер ещё не определён',
				routeKey ? `модель: ${routeKey}` : '',
				reference
					? `эталон ${REFERENCE_PROVIDER} (непиковый): ${fmtTotal(referencePrice)}` +
						(reference.phased ? `; в пик ${fmtTotal(reference.totalPeak)}` : '')
					: '',
				over > 0 ? `переплата ${fmtTotal(over)} — выше эталона ${REFERENCE_PROVIDER}` : '',
				rise > 0 && state.chosenHere
					? `подорожал на ${fmtTotal(rise)}: при выборе было ${fmtTotal(state.chosenHere.total)} ` +
						`(${new Date(state.chosenHere.at).toLocaleString('ru-RU', {
							day: '2-digit',
							month: '2-digit',
							hour: '2-digit',
							minute: '2-digit',
						})})`
					: '',
				state.activeAuto ? 'стандартный путь OpenRouter: провайдера выбирает сам OpenRouter' : '',
			].filter(Boolean);

			return h(
				'span',
				{
					'data-or-sidebar': '1',
					'data-or-over': over > 0 ? '1' : '0',
					'data-or-rise': rise > 0 ? '1' : '0',
					title: lines.join('\n'),
					style: {
						display: 'inline-flex',
						alignItems: 'center',
						gap: '5px',
						whiteSpace: 'nowrap',
						minWidth: 0,
					},
				},
				h(
					'svg',
					{ width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
					h('path', {
						d: 'M2 12.5 5.5 7l3 3.5L11 5.5l3 7',
						stroke: 'currentColor',
						'stroke-width': '1.4',
						'stroke-linecap': 'round',
						'stroke-linejoin': 'round',
					})
				),
				h(
					'span',
					{
						className: 'op-side-text',
						style: {
							fontSize: '11px',
							overflow: 'hidden',
							textOverflow: 'ellipsis',
							maxWidth: '76px',
						},
					},
					providerName
				),
				h(
					'span',
					{
						className: 'op-side-text',
						style: {
							fontSize: '11px',
							fontVariantNumeric: 'tabular-nums',
							fontWeight: over > 0 ? 600 : 400,
						},
					},
					price
				),
				rise > 0 ? h('span', { className: 'op-side-text', style: { fontSize: '11px' } }, '↑') : null,
				// Справочная цена официального DeepSeek в рамочке: сразу видно,
				// стоит ли вообще работать напрямую. В пиковые часы она удвоена,
				// и рамка красная, в непиковые - зелёная (владелец, 09.12.2026).
				reference
					? h(
							'span',
							{
								className:
									'op-side-text op-side-ref' +
									(reference.phaseNow === 'peak' ? ' op-side-ref-peak' : ' op-side-ref-off'),
								// Рамка не сжимается: имя провайдера может быть
								// длинным, а цена DeepSeek должна остаться видна.
								style: { flexShrink: 0 },
								title:
									`официальный ${REFERENCE_PROVIDER} сейчас: ${fmtTotal(referencePriceIcon)}` +
									(reference.phaseNow === 'peak'
										? ` (пиковые часы, ×2; в непик — ${fmtTotal(reference.totalOff)})`
										: ` (непиковый тариф; в пик — ${fmtTotal(reference.totalPeak)})`) +
									(over > 0
										? `\nвыбранный провайдер дороже эталона на ${fmtTotal(over)}`
										: '\nвыбранный провайдер не дороже эталона') +
									(leftMs !== null
										? `\nсмена тарифа через ${fmtLeft(leftMs)}` +
											` (в ${new Date(nextChangeAt).toLocaleTimeString('ru-RU', {
												hour: '2-digit',
												minute: '2-digit',
											})})`
										: ''),
							},
							h(
								'span',
								{ className: 'op-side-ref-main' },
								`${REFERENCE_PROVIDER} ${fmtTotal(referencePriceIcon)}`
							),
							leftMs !== null
								? h(
										'span',
										{ className: 'op-side-ref-left' },
										leftMs > 0 ? `через ${fmtLeft(leftMs)}` : 'сейчас сменится'
									)
								: null
						)
					: null
			);
		}

		// ------------------------------------------------------------------
		// Подключение
		// ------------------------------------------------------------------

		/** Нужные сервисы: реестр слотов. */
		const inject = ['slots'];

		/**
		 * Тело плагина: иконка в левой колонке и страница в центре.
		 * @param {object} ctx - клиентский контекст
		 */
		function apply(ctx) {
			const disposeIcon = ctx.slots.inject('sidebar.panellist', () =>
				ctx.slots.register(
					{
						name: 'sidebar.panellist',
						id: PANEL_ID,
						order: 30,
						// Подпись пустая намеренно: в строке слева теперь имя
						// провайдера из активного маршрута и его цена, которые
						// рисует сама иконка (PricesIcon). Раньше
						// тут стояло «Цены OpenRouter», и рядом висела цена самого
						// дешёвого провайдера - к выбранному маршруту она отношения
						// не имела.
						label: '',
					},
					PricesIcon
				)
			);

			const disposePage = ctx.slots.inject('main', () =>
				ctx.slots.register(
					{
						name: 'main',
						key: PANEL_ID,
						label: 'Цены OpenRouter',
					},
					PricesPanel
				)
			);

			ctx.effect(
				() => () => {
					disposePage();
					disposeIcon();
				},
				'openrouter-prices: panel seats'
			);
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
