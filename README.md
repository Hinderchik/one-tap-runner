# One-Tap Code Runner & AI Fixer (XunCode plugin)

Плагин для XunCode 1.3.0 (Plugin API v2.0, sandbox window.xuncode / window.vscode).

## Что делает
- **▶ Run current file** — определяет язык по расширению/языку редактора, сохраняет текущий буфер в файл, запускает команду и показывает stdout/stderr/exit code.
- **AI Fixer** — при ошибке предлагает отправить код + stderr/stdout в настроенный OpenAI-compatible endpoint и применить фикс прямо в редактор (editor.setText).
- **Run in terminal session** — отправляет команду в реальную терминальную сессию плагина (	erminal.create + 	erminal.send, Alpine/proot).
- **Run selection / Run from project** — запуск выделения или выбор файла из workspace.findFiles().
- **Лог** — пишет последний запуск в .xuncode-runner-last.log в корне проекта и открывает его.
- **Диагностика** — проверяет окружение через process.spawn/exec.

## Команды (Command Palette)
- unner.menu — главное меню
- unner.run — запустить текущий файл
- unner.runSelection — запустить выделенный код
- unner.runInTerminal — запустить в терминальной сессии плагина
- unner.runFromProject — выбрать файл из проекта и запустить
- unner.fixLastError — AI-фикс последней ошибки
- unner.configureAI — настроить endpoint/model/key
- unner.toggleAI — вкл/выкл AI
- unner.setCustomCommand — кастомная команда для расширения ({file}, {base})
- unner.showLastLog / unner.showStatus / unner.clearHistory
- unner.diagnoseEnv / unner.httpSmokeTest / unner.apiDemo

## Используемые API
editor, ui, s, workspace, 	erminal, process, http, storage, settings, commands, hooks (onSave/onFileOpen/onEditorChange/onCursorMove/onSettingsChange + workspace onDidSave/Open).

## Установка (локально)
Скопировать папку в плагины XunCode (или установить как локальный плагин) — формат: plugin.json + main.js.

## Примечания
- Для AI нужен свой endpoint/key (хранится в storage плагина). Запросы идут через ctx.http (учитывает прокси приложения).
- 	erminal.run/process.exec захватывают вывод (удобно для AI-фикса); unner.runInTerminal отправляет команду в PTY-сессию терминала.
