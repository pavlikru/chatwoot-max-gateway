# certs/

`russian_trusted_root_ca.pem` — корневой сертификат **Russian Trusted Root CA** (Минцифры России).
Им подписаны сертификаты API MAX (`platform-api2.max.ru`) и части его CDN; в хранилище корней
Node.js его нет.

- Источник: <https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt> (ссылка со
  страницы <https://www.gosuslugi.ru/crt>).
- SHA-256 (DER):
  `D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31`
- Действует до: 27 февраля 2032 г. (`notAfter=Feb 27 21:04:15 2032 GMT`).

Проверка: `openssl x509 -in russian_trusted_root_ca.pem -outform DER | shasum -a 256`.

Почему только для MAX (решение D3 в [ARCHITECTURE.md](../docs/ARCHITECTURE.md)): корень
подключается только к отдельному TLS-агенту клиента MAX (`src/max/client.ts`) вместе со
стандартными корнями Node. `NODE_EXTRA_CA_CERTS` не используется: он сделал бы этот УЦ
доверенным для всего процесса, включая запросы к Chatwoot с его токеном.
