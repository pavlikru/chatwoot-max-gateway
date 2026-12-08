# chatwoot-max-gateway

Шлюз между мессенджером MAX (max.ru, Bot API) и Chatwoot через API-канал.

**Статус:** в разработке.

Документация:

- [Архитектура](docs/ARCHITECTURE.md)
- [План](docs/PLAN.md)

## Команды разработки

```bash
npm install
cp .env.example .env        # заполнить значения
npm run dev                 # запуск с автоперезагрузкой
npm run setup:inbox         # создать API-инбокс в Chatwoot
npm run max:check           # живая проверка клиента MAX и доверия к корню Минцифры
npm run max:unsubscribe     # снять webhook-подписку бота в MAX (только вручную; шлюз сам не снимает)
npm run probe:max           # M1: живая разведка MAX (long polling, данные в .tmp/probe/)
npm run probe:chatwoot      # M1: живая разведка API Chatwoot (данные в .tmp/probe/)
npm run format:check        # проверка форматирования
npm run lint                # ESLint
npm run typecheck           # tsc --noEmit
npm test                    # vitest
npm run build               # сборка в dist/
npm start                   # запуск собранной версии
```
