# Настройка Chatwoot

Шлюз использует **API-канал** Chatwoot (инбокс типа «API») и Application API. Проверено на
Chatwoot **4.20.3**.

## 1. API-инбокс

1. **Settings → Inboxes → Add Inbox → API**.
2. Имя, например `MAX`.
3. **Webhook URL** = `https://max-gw.example.com/chatwoot/webhook` — адрес шлюза;
   сюда Chatwoot шлёт события, в том числе ответы агентов. Можно указать позже.
4. Добавьте агентов, которые будут отвечать.

Номер инбокса — `CHATWOOT_INBOX_ID`: он виден в адресе настроек инбокса
(`/accounts/<acc>/settings/inboxes/<inbox_id>`).

Альтернатива — создать инбокс скриптом `scripts/setup-chatwoot-inbox.ts`:

```bash
npm run setup:inbox -- "MAX" "https://max-gw.example.com/chatwoot/webhook"
# или: INBOX_NAME=MAX INBOX_WEBHOOK_URL=... npm run setup:inbox
```

Скрипт создаёт инбокс через API и печатает ответ: `id` — это `CHATWOOT_INBOX_ID`, `secret` —
`CHATWOOT_WEBHOOK_SECRET`. Без второго аргумента адрес берётся из `PUBLIC_URL` +
`/chatwoot/webhook`. Скрипту нужны только `CHATWOOT_URL`, `CHATWOOT_ACCOUNT_ID` и `CHATWOOT_TOKEN`
(из окружения или `.env`). Ответ содержит секрет — не сохраняйте вывод в логи.

## 2. Токен доступа (`CHATWOOT_TOKEN`)

**Profile settings → Access Token** пользователя (администратора или агента с доступом к аккаунту
и инбоксу). Шлюз шлёт его в заголовке **`api-access-token`** (с дефисами).

> Reverse proxy (nginx/Angie) по умолчанию отбрасывает заголовки с подчёркиванием, поэтому
> `api_access_token` за прокси даёт 401 (подтверждено на 4.20.3). Шлюз использует форму с дефисами;
> вам ничего менять не нужно, но если вы сами пробуете API через `curl`, пользуйтесь той же формой.

## 3. Account ID и адрес

- `CHATWOOT_ACCOUNT_ID` — число после `/accounts/` в адресе интерфейса, например в
  `https://chat.example.com/app/accounts/1/...` это `1`.
- `CHATWOOT_URL` — корень установки без слэша на конце: `https://chat.example.com`.

**`CHATWOOT_URL` должен быть публичным адресом Chatwoot** — тем же, который Chatwoot подставляет в
ссылки на файлы (`data_url`). Шлюз скачивает вложения операторов только с origin `CHATWOOT_URL`
(защита от подмены адреса, D8); редиректы на хранилище (S3 и т. п.) допускаются. Если адреса
различаются (внутренний хост против публичного), вложения не отправятся: в Chatwoot у сообщения
будет причина «недопустимый адрес файла». Отдельный внутренний адрес не поддерживается — шлюз
ходит к Chatwoot по публичному.

## 4. Секрет вебхука (`CHATWOOT_WEBHOOK_SECRET`)

Шлюз принимает `/chatwoot/webhook` только с верной HMAC-подписью: заголовки `X-Chatwoot-Timestamp`
и `X-Chatwoot-Signature` (`sha256=<hex>`, HMAC-SHA256 от `"<timestamp>.<тело>"`). Метка времени не
должна отличаться от текущей больше чем на 5 минут. Значение `CHATWOOT_WEBHOOK_SECRET` должно
совпадать с секретом API-инбокса: он показан в настройках инбокса, а через API это поле `secret`
в ответе `GET /api/v1/accounts/<acc>/inboxes/<inbox_id>` (доступно администратору).

> Сама подпись вебхука на Chatwoot 4.20.3 вживую ещё не проверена (см. «Не проверено» в
> [VERIFIED.md](VERIFIED.md)). Если запросы получают 401 `invalid signature`, см.
> [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## 5. Что делает шлюз через API

| Действие                                    | Endpoint (`/api/v1/accounts/{acc}/…`)    |
| ------------------------------------------- | ---------------------------------------- |
| Поиск контакта по `identifier` (`max:<id>`) | `GET contacts/search?q=`                 |
| Создание контакта, беседы                   | `POST contacts`, `POST conversations`    |
| Входящее сообщение, приватные заметки       | `POST conversations/{id}/messages`       |
| Пометка недоставленного (`failed`)          | `PATCH conversations/{id}/messages/{id}` |
| Список сообщений (для правок и удалений)    | `GET conversations/{id}/messages`        |

Хранение: `contact.identifier = "max:<user_id>"` (префикс нужен, чтобы не пересекаться с другими
каналами), `contact_inbox.source_id = "<user_id>"`; `message.source_id` входящего = `mid` сообщения
MAX. Chatwoot **не дедуплицирует** сообщения по `source_id`, дедуп делает шлюз.

## 6. Какие события шлюз пересылает в MAX

Только сообщения `outgoing` и `template` с типом `text`, не приватные, из вашего инбокса. Формы и
опросы (CSAT) не пересылаются. Приватные заметки в MAX не уходят.
