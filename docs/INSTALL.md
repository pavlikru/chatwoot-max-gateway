# Установка и запуск

Пошаговое развёртывание `chatwoot-max-gateway` рядом с вашим Chatwoot.

```
MAX (бот)  ⇄  chatwoot-max-gateway  ⇄  Chatwoot (API-инбокс)
```

## 0. Предварительные требования

- Работающий **Chatwoot** (проверено на 4.20.3) с правами администратора и **публичным** адресом:
  шлюз ходит к нему по `CHATWOOT_URL` (см. [CHATWOOT_SETUP.md](CHATWOOT_SETUP.md)).
- Бот MAX и его токен — [MAX_SETUP.md](MAX_SETUP.md).
- Сервер с **Docker и Docker Compose** либо **Node.js 24** (`>=24 <25`, см. `engines` в
  `package.json`).
- Для продакшена (`MAX_MODE=webhook`): публичный **HTTPS на порту 443** с сертификатом от публичного
  УЦ и полной цепочкой, указывающий на шлюз. Для разработки (`MAX_MODE=longpoll`) публичный адрес
  не нужен.
- С сервера должен быть доступен API MAX (`https://platform-api2.max.ru`). Доступность с боевого
  хоста вживую не проверялась — проверьте командой `npm run max:check` (шаг 5).

## 1. Chatwoot

Создайте API-инбокс, получите токен доступа, id аккаунта, id инбокса и секрет вебхука —
[CHATWOOT_SETUP.md](CHATWOOT_SETUP.md).

## 2. Бот MAX

Создайте бота и получите токен — [MAX_SETUP.md](MAX_SETUP.md).

## 3. Конфигурация

```bash
git clone https://github.com/pavlikru/chatwoot-max-gateway.git
cd chatwoot-max-gateway
cp .env.example .env
```

Минимум для продакшена (все переменные — в [CONFIGURATION.md](CONFIGURATION.md)):

```dotenv
MAX_MODE=webhook
MAX_TOKEN=<token>
MAX_WEBHOOK_SECRET=<5-256 символов A-Z a-z 0-9 _ ->
PUBLIC_URL=https://max-gw.example.com

CHATWOOT_URL=https://chat.example.com
CHATWOOT_ACCOUNT_ID=1
CHATWOOT_TOKEN=<token>
CHATWOOT_INBOX_ID=7
CHATWOOT_WEBHOOK_SECRET=<secret>
```

`MAX_WEBHOOK_SECRET` придумываете вы сами (например, `openssl rand -hex 24`). Шлюз не стартует, если
конфигурация невалидна, и печатает список полей.

## 4. Запуск

### Вариант A — Docker Compose (рекомендуется)

```bash
docker compose up -d --build
docker compose logs -f
```

В Docker шлюз всегда слушает порт 3000 внутри контейнера; `PORT` из `.env` задаёт только порт на
хосте (по умолчанию тоже 3000).

Redis (необязателен; нужен, чтобы после рестарта работали удаление сообщений оператора в MAX и
дедуп, а также при нескольких репликах): раскомментируйте сервис `redis`, `depends_on`, `volumes` в
`docker-compose.yml` и задайте `REDIS_URL=redis://redis:6379` в `.env`. При недоступном Redis
шлюз не стартует.

`stop_grace_period: 40s` в compose больше `SHUTDOWN_TIMEOUT_MS` (30 с): при штатной остановке
шлюз дожидается принятых отправок. Увеличивая `SHUTDOWN_TIMEOUT_MS`, увеличьте и grace period.

### Вариант B — Node.js без Docker

```bash
npm ci
npm run build
npm start          # node dist/index.js
```

Для разработки: `npm run dev` (автоперезагрузка; `NODE_ENV=development` включает читаемые логи).
В продакшене запускайте под менеджером процессов (systemd и т. п.) и пробрасывайте `SIGTERM`
процессу `node`: по нему шлюз завершается штатно.

## 5. Проверка запуска

```bash
curl http://localhost:3000/health          # {"status":"ok"}
npm run max:check                          # токен MAX, доверие к корню Минцифры (нужен MAX_TOKEN в .env)
```

`/health` отвечает 200, пока процесс жив; он не проверяет Chatwoot и MAX. В режиме `webhook` в
логах при старте должно быть `MAX webhook subscription created` (или ничего на уровне `info`, если
подписка уже есть).

## 6. Режимы приёма событий MAX

| Режим      | Где использовать | Публичный URL | Подписка                                                   |
| ---------- | ---------------- | ------------- | ---------------------------------------------------------- |
| `webhook`  | продакшен        | да, HTTPS 443 | шлюз создаёт сам при старте и проверяет раз в 10 минут     |
| `longpoll` | разработка       | нет           | не должна существовать; иначе шлюз отказывается стартовать |

Подробности и отличия по надёжности — [MAX_SETUP.md](MAX_SETUP.md).

## 7. Reverse proxy и HTTPS (webhook)

Шлюзу нужны два публичных пути: `/max/webhook` (для MAX) и `/chatwoot/webhook` (для Chatwoot).
Остальное наружу открывать не нужно. Пример для nginx/Angie:

```nginx
server {
    listen 443 ssl;
    server_name max-gw.example.com;
    # ssl_certificate / ssl_certificate_key: сертификат публичного УЦ с полной цепочкой

    location = /max/webhook      { proxy_pass http://127.0.0.1:3000; }
    location = /chatwoot/webhook { proxy_pass http://127.0.0.1:3000; }

    # общие настройки (поместите в оба location или на уровень server)
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_read_timeout 35s;
    proxy_send_timeout 35s;
}
```

`proxy_read_timeout` должен быть **не меньше 35 с**: шлюз отвечает на вебхук MAX только после того,
как Chatwoot принял сообщение, на это отводится до 25 с (MAX ждёт ответ 30 с). С таймаутом по
умолчанию (60 с в nginx) всё в порядке; не уменьшайте его.

Шлюз ходит к Chatwoot по публичному `CHATWOOT_URL` и шлёт токен в заголовке `api-access-token`
(с дефисами): прокси (nginx/Angie) отбрасывают заголовки с подчёркиванием, поэтому с `api_access_token`
был бы 401. Ничего настраивать не нужно — см. [CHATWOOT_SETUP.md](CHATWOOT_SETUP.md).

### Прокси с инспекцией содержимого (WAF)

Оба вебхука несут произвольный текст пользователей. Если перед шлюзом стоит WAF с правилами вроде
OWASP CRS, сообщение с фрагментом кода, HTML или SQL-подобным текстом получит 403 и молча не дойдёт.
Исключите из инспекции поля с пользовательским текстом: `message.body.text` и
`message.link.message.text` на `/max/webhook`, `content` на `/chatwoot/webhook`. Под инспекцией
останутся имя отправителя и поля вложений (имя файла, заголовок ссылки, данные контакта) — отказы по
ним ищите в журнале WAF. Тело запроса изменять нельзя: подпись Chatwoot считается по сырым байтам.

## 8. Проверка сквозная

1. Откройте бота в MAX и нажмите «Начать», напишите сообщение.
2. В Chatwoot в вашем инбоксе появятся контакт, беседа и входящее сообщение.
3. Ответьте из Chatwoot — сообщение придёт в MAX.
4. Отправьте фото и файл в обе стороны.

Если что-то не работает — [TROUBLESHOOTING.md](TROUBLESHOOTING.md). Помните: сквозной прогон
исходящих, вложений и режима webhook ещё не подтверждён вживую (см. «Статус» в
[README.md](../README.md)).

## 9. Обновление

```bash
git pull
docker compose up -d --build        # или: npm ci && npm run build && npm start
```

На время пересборки шлюз недоступен: MAX повторит недоставленные вебхуки сам (первый повтор через
60 с). Ответы операторов, отправленные в Chatwoot во время простоя, шлюз не получит; повторит ли их
Chatwoot — не проверялось. Подписку MAX шлюз при обновлении не трогает.
