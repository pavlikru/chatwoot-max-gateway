# chatwoot-max-gateway

Шлюз, который связывает личные диалоги бота **MAX** (max.ru, Bot API) с **Chatwoot**
(open-source) через штатный **API-канал**. Не меняет ядро Chatwoot, разворачивается рядом в
Docker. Один экземпляр шлюза = один бот MAX = один API-инбокс.

## Возможности

- Текст и вложения в обе стороны (изображения, файлы, аудио, видео, стикеры; контакт, геопозиция
  и `share` — текстом/ссылкой). Длинные ответы режутся на части по лимиту MAX (4000 символов).
- Markdown в ответах операторов отображается разметкой MAX.
- Контакт с именем и аватаром; одна беседа на контакта в инбоксе.
- Правки и удаления клиента: правка — новое входящее «Изменено: …» со ссылкой на оригинал,
  удаление — приватная заметка; удаление сообщения оператором в Chatwoot — удаление в MAX.
- Индикатор «печатает», приватные заметки о запуске и остановке бота клиентом.
- Недоставленный ответ помечается в Chatwoot как `failed` с причиной.
- Дедупликация событий, проверка секрета вебхука MAX и HMAC-подписи вебхука Chatwoot.
- Два режима приёма событий MAX: **webhook** (продакшен, шлюз сам ведёт подписку) и
  **long polling** (разработка, публичный адрес не нужен). Переключаются `MAX_MODE`.
- Без базы данных: источник истины — Chatwoot; Redis необязателен (дедуп, соответствие id).

## Статус

Подтверждено вживую (Chatwoot 4.20.3, MAX Bot API): поведение API MAX (long polling, идентификаторы,
скачивание вложений, загрузка файлов, markdown, `typing_on`, `chat.denied` после остановки бота)
и API Chatwoot (создание сообщений, `source_id`, статус `failed`, список сообщений). Список — в
[docs/VERIFIED.md](docs/VERIFIED.md).

Реализовано и покрыто юнит-тестами, но **ещё не проверено вживую сквозным прогоном**: исходящие
Chatwoot → MAX, вложения в обе стороны, правки и удаления, «печатает», аватар, заметки о статусе
бота, режим webhook (подписка, повторы, порядок). Не проверялись вовсе (нужен телефон):
голосовые/аудио, геопозиция, контакт, `share`. Подробнее — раздел 5 в
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Как это работает

```
 MAX ── webhook / long polling ──▶ chatwoot-max-gateway ──▶ Chatwoot (создать контакт, беседу, сообщение)
 MAX ◀── POST /messages ────────── chatwoot-max-gateway ◀── Chatwoot (webhook message_created → /chatwoot/webhook)
```

- **Входящее:** событие MAX обрабатывается синхронно; ответ 200 уходит MAX только после того, как
  Chatwoot принял сообщение (на сбой MAX повторит сам).
- **Исходящее:** вебхук Chatwoot проверяется по HMAC, ставится в очередь по адресату, отправляется
  с повторами; при провале агент видит причину в Chatwoot.

Решения и причины — [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Быстрый старт (Docker Compose)

Нужны Docker с Compose, Chatwoot с API-инбоксом и публичный HTTPS-адрес для шлюза.

```bash
git clone <адрес этого репозитория> chatwoot-max-gateway
cd chatwoot-max-gateway
cp .env.example .env     # заполнить: MAX_*, CHATWOOT_*, PUBLIC_URL
docker compose up -d --build
curl http://localhost:3000/health     # {"status":"ok"}
```

Что положить в `.env` и откуда это взять — в [docs/INSTALL.md](docs/INSTALL.md). Для проверки без
публичного адреса: `MAX_MODE=longpoll` (только для разработки, см. [docs/MAX_SETUP.md](docs/MAX_SETUP.md)).

## Документация

| Документ                                           | О чём                                             |
| -------------------------------------------------- | ------------------------------------------------- |
| [docs/INSTALL.md](docs/INSTALL.md)                 | Пошаговая установка, reverse proxy, обновление    |
| [docs/MAX_SETUP.md](docs/MAX_SETUP.md)             | Бот MAX, токен, webhook и long polling, корень УЦ |
| [docs/CHATWOOT_SETUP.md](docs/CHATWOOT_SETUP.md)   | API-инбокс, токен, секрет вебхука                 |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md)     | Все переменные окружения                          |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Симптомы, причины, что делать                     |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)       | Решения и семантика доставки                      |
| [docs/VERIFIED.md](docs/VERIFIED.md)               | Что подтверждено вживую                           |
| [docs/PLAN.md](docs/PLAN.md)                       | Этапы и критерии готовности                       |

## Ограничения

- Только личные диалоги с ботом (`chat_type: dialog`); группы и каналы игнорируются.
- Один шлюз — один бот и один инбокс; для нескольких ботов — несколько контейнеров.
- Очередь исходящих хранится в памяти: если процесс убит (SIGKILL, OOM) посреди отправки, в Chatwoot
  сообщение выглядит отправленным. Без Redis после рестарта не работает удаление в MAX сообщений
  оператора, отправленных до рестарта.
- Правка оператором сообщения в Chatwoot не передаётся в MAX (Chatwoot не поддерживает).
- MAX считает владельца бота оператором персональных данных: политика обработки и согласие
  пользователя — на том, кто разворачивает шлюз.

## Разработка

```bash
npm install
npm run dev                # tsx watch
npm test                   # vitest
npm run lint
npm run typecheck
npm run format:check
npm run build
npm run setup:inbox        # создать API-инбокс в Chatwoot (см. docs/CHATWOOT_SETUP.md)
npm run max:check          # живая проверка клиента MAX и доверия к корню Минцифры
npm run max:unsubscribe    # снять webhook-подписку бота в MAX (только вручную)
npm run probe:max          # живая разведка MAX, данные в .tmp/probe/ (не коммитить)
npm run probe:chatwoot     # живая разведка Chatwoot, данные в .tmp/probe/
```

Правила для агентов и Definition of Done — [AGENTS.md](AGENTS.md); как помочь проекту —
[CONTRIBUTING.md](CONTRIBUTING.md).

## Лицензия

[MIT](LICENSE)
