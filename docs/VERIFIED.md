# Что проверено вживую

Дата проверки: **2026-12-08**. Chatwoot **4.20.3** (API-инбокс), MAX Bot API (`platform-api2.max.ru`).
Формат пункта: вопрос → ответ → чем подтверждено (эксперимент из `npm run probe:max` /
`npm run probe:chatwoot`). Реальные payload'ы (очищенные) — в `test/fixtures/max/`.

## MAX

### Отправка и остановка бота

- Можно ли писать после `bot_stopped`? Нет: `POST /messages` → HTTP 403, `code: chat.denied`
  (`item1.send_by_user_id_after_bot_stopped`, дважды).
- Можно ли писать пользователю, который не нажимал «Начать»? **Не проверено** — шлюзу не нужно, он
  только отвечает. Эксперимент `item1.send_by_user_id` шёл с пользователем, уже нажавшим «Начать».

### Идентификаторы

- Входящее в диалоге: `recipient.chat_id` есть, не равен `sender.user_id` и `bot_id`;
  `recipient.user_id` — бот (`item2.ids`).
- `chat_id` диалога после остановки бота и после удаления диалога с повторным стартом тот же
  (`item2.chat_id_after_restart`, дважды; в потоке между ними пришёл `dialog_removed`).
- `GET /chats/{chat_id}` для диалога работает: `type: dialog`, `dialog_with_user` с ключами
  `user_id, first_name, last_name, name, is_bot, last_activity_time, avatar_url, full_avatar_url`
  (`item3.getChat.raw`, `.typed`).
- Аватар: `avatar_url` / `full_avatar_url` на хосте `i.oneme.ru`, скачивается без авторизации
  (`item3.avatar_download`: 200, image/jpeg).

### Скачивание вложений

- Нужна ли авторизация? Нет: `payload.url` скачивается без заголовков (`item4.*.global_fetch`).
- Хосты CDN: `i.oneme.ru` (фото, стикеры, аватар), `fd.oneme.ru` (файлы), `*.okcdn.ru` (видео);
  отдаются с публичным УЦ — скачивание проходит и с хранилищем Node по умолчанию
  (`item4.*.global_fetch`) и с dispatcher'ом MAX (`item4.*.headers_max_trust`).
- Срок жизни ссылок: у файлов и видео в URL параметры подписи/срока (`rq`, `expires`; `sig`,
  `expires`); у фото — только `r`. Ссылки работали спустя 3–5 минут
  (`item4.*.redownload_at_exit`); реальный срок неизвестен.
- Типы: фото приходят как `image/webp`, стикеры — `image/png`; файл — `application/octet-stream`
  с `Content-Disposition`; видео — `video/mp4` (`item4.*.client_download`).
- Видео: `payload.url` скачивается напрямую, `GET /videos/{token}` не нужен
  (`item4.video.payload.client_download`; `item4.video.getVideo` отдаёт те же mp4).
- Формы вложений: image `payload{photo_id, token, url}`; file `payload{url, token, fileId}` +
  `filename`, `size`; video `payload{url, token, id}` + `thumbnail`, `duration`; sticker
  `payload{code, url}` + `width`, `height` (`attachment.*.shape`).

### Получение событий

- `GET /updates` без `marker`: первый вызов вернул накопленные события, немедленный второй —
  пусто. Полученные события повторно не отдаются (`item5.updates_without_marker`).
- Типы событий сверх ожидаемых: `bot_stopped`, `dialog_removed`. `message_edited` и
  `message_removed` приходят как описано (чек-лист summary).
- Собственные сообщения бота не приходят как `message_created`: 0 из 9 успешных отправок
  (`item10`).

### Отправка

- Серия из 6 сообщений в один диалог за ~1,6 с: все приняты, 429 не получен
  (`item6.burst`). Формат `Retry-After` неизвестен. Одновременно отправленные сообщения клиент
  показал не по порядку (наблюдение владельца, в summary не фиксировалось).
- `typing_on` принимается (`action.typing_on`); недокументированный `mark_seen` — тоже,
  `success: true` (`action.mark_seen.raw`).

### Загрузка (`item8.*`)

| Тип     | `POST /uploads?type=` | Ответ загрузки                      | Источник токена вложения |
| ------- | --------------------- | ----------------------------------- | ------------------------ |
| `image` | `{url}`               | JSON `{photos: …}`                  | объект `photos` ответа   |
| `file`  | `{url}`               | JSON `{fileId, token}`              | `token` ответа загрузки  |
| `video` | `{url, token}`        | не JSON (18 байт, без content-type) | `token` из `/uploads`    |

- `attachment.not.ready` — HTTP 400 с этим `code`; проходит за ~3 с (file — 1 повтор, 1,6 с;
  video — 2 повтора, 2,9 с; image — без повторов).
- Аудио не проверялось.

### Markdown (`item9.markdown`)

- `format: "markdown"`: применяются заголовок, `**жирный**`, `*курсив*` и `_курсив_`,
  `~~зачёркнутый~~`, `` `код` ``, блок кода, ссылка (в `markup`: `heading`, `strong`,
  `emphasized` ×2, `strikethrough`, `monospaced` ×2, `link`). Специальные символы не искажаются.
- Списки (`-`, `1.`) остаются буквальным текстом.
- Цитата `>`: маркер `>` убирается, но в `markup` записи для цитаты нет; что цитата поглощает
  следующую строку без пустой строки, — наблюдение владельца в клиенте, не API.
- Без `format` текст остаётся как есть, `markup` только для ссылки.

### Доступ к API

- Авторизация — заголовок `Authorization: <token>`; база `https://platform-api2.max.ru`.
  Корень Минцифры нужен только для `platform-api2.max.ru`: `npm run max:check` проверяет, что
  клиент MAX доверяет цепочке, а хранилище Node по умолчанию — нет (D3). Результат запуска
  в `.tmp/probe` не сохранялся.

## Chatwoot 4.20.3

- Заголовок авторизации: `api_access_token` даёт 401, `api-access-token` работает — reverse proxy
  (nginx/Angie) отбрасывает заголовки с подчёркиванием. Шлюз шлёт форму с дефисами. Подтверждение:
  в первом запуске `probe:chatwoot` запрос инбокса вернул 401 (`inbox`), в следующем — 200;
  причина — вывод владельца, отдельного эксперимента нет.
- `source_id` при создании сообщения принимается и возвращается в списке
  (`item1.source_id`). Chatwoot **не дедуплицирует** по нему: тот же `source_id` дважды — два
  сообщения (`item1.duplicate_source_id`).
- `content_attributes.in_reply_to` сохраняется для входящего и для приватной заметки;
  `in_reply_to_external_id` заполняется автоматически и равен `source_id` оригинала
  (`item4.in_reply_to.incoming`, `.private_note`).
- `PATCH …/messages/{id}` со `status: failed` и `external_error` работает для API-инбокса,
  `external_error` сохраняется; `delivered` и `read` тоже принимаются (`item2.status.*`).
- Список сообщений: 20 последних на страницу, внутри страницы по возрастанию; `before=<id>`
  отдаёт более старые. Поля: `id, content, inbox_id, conversation_id, message_type,
content_type, status, content_attributes, created_at, private, source_id, sender`
  (`item6.list`).
- `GET /contacts/search?q=<identifier>` находит контакт по `identifier` (`max:<id>`);
  беседы контакта содержат `inbox_id` (`item7.*`).
- `GET /inboxes/{id}` для API-инбокса отдаёт администратору поле `secret` (24 символа) — секрет
  вебхука из настроек инбокса; рядом лежит `hmac_token` — это другое (проверка личности контакта).

## Не проверено

- Нужен публичный HTTPS-адрес: повторы, дубли и порядок вебхука MAX; повторный
  `POST /subscriptions`; вебхук инбокса Chatwoot — доставка `message_updated` (удаление) и
  `conversation_typing_on`, схема подписи на 4.20.3.
- Нужен телефон (веб-клиент не умеет): голосовые/аудио, геопозиция, контакт, `share`, пустой
  `message_created`.
- Нужна боевая площадка: доступность API MAX с хоста, где будет стоять шлюз.
- Прочее: формат `Retry-After` в 429 (лимит не достигнут); запись пользователю, не нажимавшему
  «Начать»; загрузка аудио.
