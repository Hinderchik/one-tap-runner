# One-Tap Code Runner & AI Fixer (XunCode plugin)

Плагин для XunCode 1.3.0 (Plugin API v2.0, sandbox `window.xuncode` / `window.vscode`).

## Что делает
- **▶ Run current file** — определяет язык по расширению/языку редактора, сохраняет текущий буфер в файл, запускает команду в **реальном Rust PTY терминале** (`terminal.create` + `terminal.send`), пишет лог `.xuncode-runner-last.log` и предлагает AI-фикс при ошибке.
- **AI Fixer** — при ошибке предлагает отправить код + вывод в настроенный OpenAI-compatible endpoint и применить фикс прямо в редактор (`editor.setText`).
- **Run selection / Run from project** — запуск выделения или выбор файла из `workspace.findFiles()`.
- **Install language via PTY** — скачивание/распаковка языка через команды в PTY терминале (wget/curl/busybox + tar), без Dart OOM.
- **Диагностика** — проверяет окружение командами в PTY и сохраняет отчёт.

## Команды (Command Palette)
- `runner.menu` — главное меню
- `runner.run` — запустить текущий файл (Rust PTY)
- `runner.runSelection` — запустить выделенный код (Rust PTY)
- `runner.runInTerminal` — отправить команду в PTY без захвата
- `runner.runFromProject` — выбрать файл из проекта и запустить
- `runner.installLangInPty` — установить язык через PTY терминал
- `runner.fixLastError` — AI-фикс последней ошибки
- `runner.configureAI` / `runner.toggleAI`
- `runner.setCustomCommand` — кастомная команда для расширения (`{file}`, `{base}`, `{dir}`)
- `runner.showLastLog` / `runner.showStatus` / `runner.clearHistory`
- `runner.diagnoseEnv` / `runner.httpSmokeTest` / `runner.apiDemo`

## Используемые API
`editor`, `ui`, `fs`, `workspace`, `terminal`, `process`, `http`, `storage`, `settings`, `commands`, `hooks`.

## Примечания
- Запуск пользовательского кода идёт через **Rust PTY** (`terminal.create/send`), а не через host `process.exec/terminal.run`.
- Для AI нужен свой endpoint/key (хранится в storage плагина). Запросы идут через `ctx.http` (учитывает прокси приложения).
