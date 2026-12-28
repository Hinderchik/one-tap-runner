// One-Tap Code Runner & AI Fixer for XunCode 1.3.0
// Uses: editor, ui, storage, http, fs, workspace, terminal, process, settings, commands, hooks

exports.activate = (ctx) => {
  const { editor, ui, fs, workspace, terminal, process, http, storage, settings, commands, hooks } = ctx;

  const PLUGIN_ID = 'com.xuncode.one_tap_runner';
  const LOG_NAME = '.xuncode-runner-last.log';
  const HISTORY_KEY = 'history';
  const CFG_KEY = 'ai_config';
  const CUSTOM_CMD_KEY = 'custom_cmd_map';

  const state = {
    activeFile: null,
    activeLanguage: 'plaintext',
    lastRun: null,      // { file, cmd, stdout, stderr, exitCode, at }
    lastError: '',
    dirty: false,
    runs: 0,
    ai: {
      endpoint: '',     // e.g. https://api.openai.com/v1/chat/completions
      apiKey: '',
      model: 'gpt-4o-mini',
      enabled: false,
    },
    customCmdByExt: {}, // { ".py": "python3 {file}" }
  };

  // ------------------------- utils -------------------------
  const nowIso = () => new Date().toISOString();
  const baseName = (p) => (p || '').split('/').pop() || p || 'untitled';
  const extOf = (p) => {
    const n = baseName(p);
    const i = n.lastIndexOf('.');
    return i >= 0 ? n.slice(i).toLowerCase() : '';
  };
  const dirOf = (p) => {
    if (!p) return null;
    const i = p.lastIndexOf('/');
    return i > 0 ? p.slice(0, i) : '/';
  };
  const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
  const trimBig = (s, max) => {
    s = String(s || '');
    return s.length > max ? s.slice(0, max) + '\n...[truncated]...' : s;
  };

  const loadJson = async (key, fallback) => {
    try {
      const raw = await storage.get(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch (_) {
      return fallback;
    }
  };
  const saveJson = async (key, value) => {
    try { await storage.set(key, JSON.stringify(value)); } catch (_) {}
  };

  const loadState = async () => {
    state.ai = Object.assign(state.ai, await loadJson(CFG_KEY, {}));
    state.customCmdByExt = await loadJson(CUSTOM_CMD_KEY, {});
    const hist = await loadJson(HISTORY_KEY, []);
    state.runs = Array.isArray(hist) ? hist.length : 0;
  };

  const persistAi = () => saveJson(CFG_KEY, state.ai);
  const persistCustom = () => saveJson(CUSTOM_CMD_KEY, state.customCmdByExt);

  const pushHistory = async (entry) => {
    const hist = await loadJson(HISTORY_KEY, []);
    hist.unshift(entry);
    if (hist.length > 30) hist.length = 30;
    await saveJson(HISTORY_KEY, hist);
    state.runs = hist.length;
  };

  const detectLang = async () => {
    try { state.activeLanguage = (await editor.getLanguage()) || state.activeLanguage; } catch (_) {}
    return state.activeLanguage;
  };

  const runnerFor = (filePath, language) => {
    const ext = extOf(filePath);
    if (state.customCmdByExt[ext]) {
      return state.customCmdByExt[ext].replace(/\{file\}/g, q(filePath)).replace(/\{base\}/g, q(baseName(filePath)));
    }
    const map = {
      '.py':   `python3 ${q(filePath)}`,
      '.js':   `node ${q(filePath)}`,
      '.mjs':  `node ${q(filePath)}`,
      '.cjs':  `node ${q(filePath)}`,
      '.ts':   `npx -y tsx ${q(filePath)}`,
      '.sh':   `sh ${q(filePath)}`,
      '.bash': `bash ${q(filePath)}`,
      '.rb':   `ruby ${q(filePath)}`,
      '.php':  `php ${q(filePath)}`,
      '.go':   `go run ${q(filePath)}`,
      '.rs':   `cargo run`,
      '.java': `javac ${q(baseName(filePath))} && java ${q(baseName(filePath).replace(/\.java$/, ''))}`,
      '.kt':   `kotlinc ${q(baseName(filePath))} -include-runtime -d /tmp/xuncode-run.jar && java -jar /tmp/xuncode-run.jar`,
      '.c':    `gcc ${q(baseName(filePath))} -o /tmp/xuncode-run && /tmp/xuncode-run`,
      '.cpp':  `g++ ${q(baseName(filePath))} -o /tmp/xuncode-run && /tmp/xuncode-run`,
      '.lua':  `lua ${q(filePath)}`,
      '.pl':   `perl ${q(filePath)}`,
      '.r':    `Rscript ${q(filePath)}`,
      '.dart': `dart run ${q(filePath)}`,
    };
    if (map[ext]) return map[ext];

    const byLang = {
      python: `python3 ${q(filePath)}`,
      javascript: `node ${q(filePath)}`,
      typescript: `npx -y tsx ${q(filePath)}`,
      shell: `sh ${q(filePath)}`,
      ruby: `ruby ${q(filePath)}`,
      php: `php ${q(filePath)}`,
      go: `go run ${q(filePath)}`,
      rust: 'cargo run',
      lua: `lua ${q(filePath)}`,
      r: `Rscript ${q(filePath)}`,
      dart: `dart run ${q(filePath)}`,
    };
    return byLang[(language || '').toLowerCase()] || null;
  };

  const ensureFilePath = async () => {
    if (state.activeFile) return state.activeFile;
    // Попробуем спросить путь/выбрать из workspace.
    const pick = await ui.showQuickPick(
      ['Выбрать файл из проекта...', 'Указать путь вручную...'],
      { title: 'Файл не известен (открой файл или выбери)' }
    );
    if (!pick) return null;
    if (pick.startsWith('Выбрать')) {
      const root = await workspace.getRoot();
      const files = await workspace.findFiles('**/*');
      if (!files || !files.length) {
        ui.showWarning('В проекте нет файлов: ' + root);
        return null;
      }
      const short = files.slice(0, 200).map(p => p.replace(root + '/', ''));
      const chosen = await ui.showQuickPick(short, { title: 'Выбери файл для запуска' });
      if (!chosen) return null;
      state.activeFile = chosen.startsWith('/') ? chosen : (root + '/' + chosen);
      return state.activeFile;
    }
    const manual = await ui.showInputBox({ title: 'Путь к файлу', placeholder: '/storage/.../main.py', value: (await workspace.getRoot()) + '/' });
    if (!manual) return null;
    state.activeFile = manual.trim();
    return state.activeFile;
  };

  const saveBufferToFile = async (filePath) => {
    const text = await editor.getText();
    await fs.writeFile(filePath, text ?? '');
    state.dirty = false;
    return text ?? '';
  };

  const writeLog = async (content) => {
    try {
      const root = await workspace.getRoot();
      const logPath = root + '/' + LOG_NAME;
      await fs.writeFile(logPath, content);
      return logPath;
    } catch (_) {
      return null;
    }
  };

  // ------------------------- core: run -------------------------
  const runActiveFile = async (opts) => {
    opts = opts || {};
    const filePath = await ensureFilePath();
    if (!filePath) return;

    const lang = await detectLang();
    const cmd = opts.cmdOverride || runnerFor(filePath, lang);
    if (!cmd) {
      ui.showError('Не знаю как запускать: ' + baseName(filePath) + ' (' + lang + '). Задай команду: Runner: Set custom command');
      return;
    }

    ui.showMessage('▶ Run: ' + baseName(filePath));
    const started = Date.now();

    // Сохраняем текущий буфер в файл перед запуском (чтобы запускался актуальный код).
    let source = '';
    try {
      source = await saveBufferToFile(filePath);
    } catch (e) {
      ui.showWarning('Не удалось сохранить перед запуском: ' + e.message + ' (запускаю как есть)');
      try { source = await editor.getText(); } catch (_) { source = ''; }
    }

    const cwd = dirOf(filePath) || await workspace.getRoot();
    let result;
    try {
      // terminal.run (host shell) — даёт захват stdout/stderr/exitCode для AI-фикса.
      result = await terminal.run(cmd, cwd);
    } catch (e) {
      result = { stdout: '', stderr: String(e && e.message || e), exitCode: -1 };
    }

    const durationMs = Date.now() - started;
    const out = String(result && result.stdout || '');
    const err = String(result && result.stderr || '');
    const code = Number(result && result.exitCode != null ? result.exitCode : -1);
    const report = [
      '# XunCode Runner log',
      'time: ' + nowIso(),
      'file: ' + filePath,
      'lang: ' + lang,
      'cwd:  ' + cwd,
      'cmd:  ' + cmd,
      'exit: ' + code,
      'ms:   ' + durationMs,
      '',
      '--- STDOUT ---',
      out || '(empty)',
      '',
      '--- STDERR ---',
      err || '(empty)',
      '',
    ].join('\n');

    const logPath = await writeLog(report);
    state.lastRun = { file: filePath, cmd, stdout: out, stderr: err, exitCode: code, at: nowIso(), logPath, source };
    state.lastError = code === 0 ? '' : (err || out || ('exit ' + code));

    await pushHistory({ at: state.lastRun.at, file: filePath, cmd, exitCode: code, ms: durationMs });
    try { await storage.set('last_run', JSON.stringify({ file: filePath, exitCode: code, at: state.lastRun.at })); } catch (_) {}

    if (code === 0) {
      ui.showMessage('✅ OK (' + durationMs + 'ms): ' + baseName(filePath));
      if (out.trim()) {
        // Покажем хвост вывода, чтобы было видно результат без переключения.
        ui.showMessage('stdout: ' + trimBig(out.trim(), 220));
      }
      return;
    }

    ui.showError('❌ Exit ' + code + ': ' + baseName(filePath));
    const tail = trimBig((err || out || '').trim(), 500);
    if (tail) ui.showWarning(tail);

    await offerAiFix(state.lastRun);
  };

  const runSelection = async () => {
    const sel = await editor.getSelection();
    const text = (sel && (sel.text || sel)) || '';
    if (!String(text).trim()) {
      ui.showWarning('Нет выделения. Выдели код и запусти снова.');
      return;
    }
    const lang = await detectLang();
    const root = await workspace.getRoot();
    const extByLang = { python: '.py', javascript: '.js', typescript: '.ts', shell: '.sh', ruby: '.rb', php: '.php', go: '.go', rust: '.rs', lua: '.lua' };
    const ext = extByLang[(lang || '').toLowerCase()] || '.txt';
    const tmp = root + '/.xuncode-run-selection' + ext;
    await fs.writeFile(tmp, String(text));
    const old = state.activeFile;
    state.activeFile = tmp;
    try {
      await runActiveFile();
    } finally {
      // Восстанавливаем активный файл, временный оставляем как артефакт (полезно для отладки).
      state.activeFile = old;
    }
  };

  // Запуск в реальной терминальной сессии плагина (Alpine/PRoot через TerminalBridge).
  const runInTerminalSession = async () => {
    const filePath = await ensureFilePath();
    if (!filePath) return;
    const lang = await detectLang();
    const cmd = runnerFor(filePath, lang);
    if (!cmd) { ui.showError('Не знаю как запускать: ' + baseName(filePath)); return; }
    try { await saveBufferToFile(filePath); } catch (_) {}
    try {
      await terminal.create('runner');
    } catch (_) { /* может уже существовать */ }
    const cwd = dirOf(filePath) || await workspace.getRoot();
    const full = 'cd ' + q(cwd) + ' && ' + cmd + '\n';
    await terminal.send(full);
    ui.showMessage('▶ Отправлено в терминал (сессия плагина): ' + cmd);
  };

  // ------------------------- AI fixer -------------------------
  const configureAi = async () => {
    const endpoint = await ui.showInputBox({
      title: 'AI endpoint (OpenAI-compatible /chat/completions)',
      placeholder: 'https://api.openai.com/v1/chat/completions',
      value: state.ai.endpoint || '',
    });
    if (endpoint === null) return;
    const model = await ui.showInputBox({ title: 'Модель', placeholder: 'gpt-4o-mini', value: state.ai.model || 'gpt-4o-mini' });
    if (model === null) return;
    const key = await ui.showInputBox({ title: 'API key (хранится локально в storage плагина)', placeholder: 'sk-...', value: state.ai.apiKey || '' });
    if (key === null) return;
    const enable = await ui.showQuickPick(['Включить AI-фикс', 'Выключить AI-фикс'], { title: 'AI Fixer' });

    state.ai.endpoint = String(endpoint).trim();
    state.ai.model = String(model).trim() || 'gpt-4o-mini';
    state.ai.apiKey = String(key).trim();
    if (enable) state.ai.enabled = enable.startsWith('Включить');
    await persistAi();
    ui.showMessage('AI Fixer: ' + (state.ai.enabled ? 'включён' : 'выключен') + ' (' + state.ai.model + ')');
  };

  const extractCode = (text) => {
    const m = String(text || '').match(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/);
    return m ? m[1] : String(text || '').trim();
  };

  const aiFix = async (run) => {
    if (!state.ai.enabled || !state.ai.endpoint) {
      const want = await ui.showQuickPick(['Настроить AI Fixer', 'Отмена'], { title: 'AI Fixer не настроен' });
      if (want && want.startsWith('Настроить')) await configureAi();
      if (!state.ai.enabled || !state.ai.endpoint) return;
    }

    ui.showMessage('🤖 AI Fixer: анализирую ошибку...');
    const source = run.source || await editor.getText();
    const prompt = [
      'You are a code-fixing assistant. Fix the error in the file.',
      'Return ONLY the full corrected file content, no explanations.',
      '',
      'File: ' + run.file,
      'Command: ' + run.cmd,
      'Exit code: ' + run.exitCode,
      '',
      'STDERR:',
      trimBig(run.stderr || '', 4000),
      '',
      'STDOUT:',
      trimBig(run.stdout || '', 2000),
      '',
      'SOURCE:',
      trimBig(source || '', 12000),
    ].join('\n');

    const body = {
      model: state.ai.model || 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'Return only corrected source code. No markdown fences unless necessary.' },
        { role: 'user', content: prompt },
      ],
      temperature: 0.2,
    };
    const headers = { 'Content-Type': 'application/json' };
    if (state.ai.apiKey) headers['Authorization'] = 'Bearer ' + state.ai.apiKey;

    let res;
    try {
      res = await http.post(state.ai.endpoint, body, headers);
    } catch (e) {
      ui.showError('AI запрос не удался: ' + e.message);
      return;
    }
    if (!res || res.status >= 400) {
      ui.showError('AI HTTP ' + (res && res.status) + ': ' + trimBig(res && res.body || '', 300));
      return;
    }

    let fixed = '';
    try {
      const parsed = JSON.parse(res.body || '{}');
      fixed = (((parsed.choices || [])[0] || {}).message || {}).content || '';
    } catch (_) {
      fixed = res.body || '';
    }
    fixed = extractCode(fixed);
    if (!fixed.trim()) { ui.showError('AI вернул пустой ответ'); return; }

    const choice = await ui.showQuickPick(
      ['Применить фикс в редакторе', 'Показать diff (UI) и применить', 'Сохранить фикс в .xuncode-ai-fix', 'Отмена'],
      { title: 'AI предложил исправление' }
    );
    if (!choice || choice === 'Отмена') return;

    if (choice.startsWith('Показать diff')) {
      try { await ui.showDiff({ original: source || '', modified: fixed }); } catch (_) {}
    }
    if (choice.startsWith('Сохранить фикс')) {
      const fixPath = (run.file || (await workspace.getRoot()) + '/untitled') + '.ai-fix';
      await fs.writeFile(fixPath, fixed);
      ui.showMessage('Фикс сохранён: ' + fixPath);
      await workspace.openFile(fixPath);
      return;
    }

    await editor.setText(fixed);
    try { await saveBufferToFile(run.file); } catch (_) {}
    ui.showMessage('✅ Фикс применён. Можно запускать снова (Runner: Run file).');
  };

  const offerAiFix = async (run) => {
    const action = await ui.showQuickPick(
      ['🤖 Исправить через AI', 'Показать лог', 'Игнорировать'],
      { title: 'Запуск завершился с ошибкой (exit ' + run.exitCode + ')' }
    );
    if (!action) return;
    if (action.startsWith('🤖')) return aiFix(run);
    if (action.startsWith('Показать')) return showLastLog();
  };

  // ------------------------- extra API-surface commands -------------------------
  const showLastLog = async () => {
    if (!state.lastRun) { ui.showWarning('Ещё не было запусков.'); return; }
    const logPath = state.lastRun.logPath || ((await workspace.getRoot()) + '/' + LOG_NAME);
    const exists = await fs.exists(logPath);
    if (!exists) {
      // пересоздадим лог
      await writeLog('No log. Last run: ' + JSON.stringify(state.lastRun, null, 2));
    }
    await workspace.openFile(logPath);
    ui.showMessage('Лог открыт: ' + baseName(logPath));
  };

  const setCustomCommand = async () => {
    const filePath = state.activeFile || await ensureFilePath();
    if (!filePath) return;
    const ext = extOf(filePath) || '.file';
    const current = state.customCmdByExt[ext] || runnerFor(filePath, state.activeLanguage) || '';
    const cmd = await ui.showInputBox({
      title: 'Команда запуска для ' + ext + ' (плейсхолдеры: {file} {base})',
      placeholder: 'python3 {file}',
      value: current,
    });
    if (cmd === null) return;
    state.customCmdByExt[ext] = String(cmd).trim();
    await persistCustom();
    ui.showMessage('Команда для ' + ext + ' сохранена.');
  };

  const showStatus = async () => {
    const lang = await detectLang();
    const root = await workspace.getRoot();
    const allSettings = await settings.getAll();
    const cursor = await editor.getCursorPosition();
    const lines = await editor.getLines();
    const files = await workspace.findFiles('**/*');
    const rootStat = await fs.stat(root).catch(() => null);
    const msg = [
      'file: ' + (state.activeFile || '(не выбран)'),
      'lang: ' + lang,
      'cursor: L' + (cursor && cursor.line) + ':C' + (cursor && cursor.column),
      'lines: ' + (lines ? lines.length : 0),
      'project files: ' + (files ? files.length : 0),
      'runs: ' + state.runs,
      'theme: ' + (allSettings && allSettings.theme),
      'font: ' + (allSettings && allSettings.fontSize) + ' / ' + (allSettings && allSettings.fontFamily),
      'root exists: ' + (rootStat ? 'yes' : 'no'),
      'AI: ' + (state.ai.enabled ? ('on/' + state.ai.model) : 'off'),
    ].join(' | ');
    ui.showMessage(trimBig(msg, 500));
  };

  const pickAndRunFromProject = async () => {
    const root = await workspace.getRoot();
    const files = await workspace.findFiles('**/*');
    if (!files || !files.length) { ui.showWarning('Нет файлов в ' + root); return; }
    const short = files.slice(0, 200).map(p => p.replace(root + '/', ''));
    const chosen = await ui.showQuickPick(short, { title: '▶ Run: выбери файл' });
    if (!chosen) return;
    state.activeFile = chosen.startsWith('/') ? chosen : (root + '/' + chosen);
    await workspace.openFile(state.activeFile);
    await runActiveFile();
  };

  const diagnoseEnv = async () => {
    // Используем process.spawn/exec + terminal.run чтобы показать окружение.
    ui.showMessage('Диагностика окружения...');
    const checks = [
      ['sh', ['-c', 'echo shell=ok; uname -a || true']],
      ['sh', ['-c', 'which python3 node ruby php go cargo gcc dart lua 2>/dev/null | head -20 || true']],
    ];
    let out = '';
    for (const [cmd, args] of checks) {
      try {
        const r = await process.spawn(cmd, args, { cwd: await workspace.getRoot() });
        out += '$ ' + cmd + ' ' + args.join(' ') + '\n' + (r.stdout || '') + (r.stderr || '') + '\nexit=' + r.exitCode + '\n\n';
      } catch (e) {
        out += 'spawn error: ' + e.message + '\n';
      }
    }
    // Дополнительно process.exec
    try {
      const r2 = await process.exec('echo PWD=$(pwd); echo USER=$(whoami 2>/dev/null || echo unknown)', { cwd: await workspace.getRoot() });
      out += '$ exec pwd/whoami\n' + (r2.stdout || '') + (r2.stderr || '') + '\n';
    } catch (e) {
      out += 'exec error: ' + e.message + '\n';
    }
    const root = await workspace.getRoot();
    const diagPath = root + '/.xuncode-runner-diagnose.txt';
    await fs.writeFile(diagPath, out);
    await workspace.openFile(diagPath);
    ui.showMessage('Диагностика сохранена: ' + baseName(diagPath));
  };

  const clearHistory = async () => {
    await saveJson(HISTORY_KEY, []);
    await storage.delete('last_run');
    state.runs = 0;
    ui.showMessage('История запусков очищена.');
  };

  const toggleAi = async () => {
    state.ai.enabled = !state.ai.enabled;
    await persistAi();
    ui.showMessage('AI Fixer: ' + (state.ai.enabled ? 'включён' : 'выключен'));
  };

  const httpSmokeTest = async () => {
    // Демонстрация http.get + (опционально) AI endpoint.
    const url = await ui.showInputBox({
      title: 'URL для проверки (http.get, через прокси приложения)',
      placeholder: 'https://httpbin.org/get',
      value: 'https://httpbin.org/get',
    });
    if (!url) return;
    try {
      const res = await http.get(String(url).trim());
      ui.showMessage('HTTP ' + res.status + ' (' + String(res.body || '').length + ' bytes)');
      const root = await workspace.getRoot();
      const p = root + '/.xuncode-http-response.txt';
      await fs.writeFile(p, String(res.body || ''));
      await workspace.openFile(p);
    } catch (e) {
      ui.showError('HTTP ошибка: ' + e.message);
    }
  };

  const showApiDemo = async () => {
    // Небольшой проход по API, чтобы показать живую интеграцию.
    const root = await workspace.getRoot();
    const current = await fs.getCurrent();
    const listing = await fs.readDir(root);
    const samplePath = root + '/.xuncode-runner-api-demo.txt';
    const payload = 'XunCode API demo\nroot=' + root + '\ncurrent=' + current + '\nfiles=' + (listing ? listing.length : 0) + '\n';
    await fs.writeFile(samplePath, payload);
    await fs.appendFile(samplePath, 'appended=yes\n');
    const stat = await fs.stat(samplePath);
    const copyPath = root + '/.xuncode-runner-api-demo.copy.txt';
    await fs.copy(samplePath, copyPath);
    const movedPath = root + '/.xuncode-runner-api-demo.moved.txt';
    await fs.move(copyPath, movedPath);
    const movedExists = await fs.exists(movedPath);
    const binKey = 'demo_bin';
    await storage.setBinary(binKey, [88, 117, 110, 67, 111, 100, 101]); // "XunCode"
    const bin = await storage.getBinary(binKey);
    const got = await storage.get('last_run');
    const gotSettingsTheme = await settings.get('theme');
    const all = await settings.getAll();
    ui.showMessage('API demo: stat=' + (stat && stat.size) + ' moved=' + movedExists + ' bin=' + (bin ? bin.length : 0) + ' theme=' + gotSettingsTheme + ' settingsKeys=' + Object.keys(all || {}).length);
    await editor.openFile(movedPath);
    // cleanup демонстрирует delete
    await fs.delete(movedPath);
    await storage.delete(binKey);
  };

  // ------------------------- commands -------------------------
  commands.registerCommand('runner.run', () => runActiveFile());
  commands.registerCommand('runner.runSelection', () => runSelection());
  commands.registerCommand('runner.runInTerminal', () => runInTerminalSession());
  commands.registerCommand('runner.runFromProject', () => pickAndRunFromProject());
  commands.registerCommand('runner.configureAI', () => configureAi());
  commands.registerCommand('runner.toggleAI', () => toggleAi());
  commands.registerCommand('runner.setCustomCommand', () => setCustomCommand());
  commands.registerCommand('runner.showLastLog', () => showLastLog());
  commands.registerCommand('runner.showStatus', () => showStatus());
  commands.registerCommand('runner.clearHistory', () => clearHistory());
  commands.registerCommand('runner.diagnoseEnv', () => diagnoseEnv());
  commands.registerCommand('runner.httpSmokeTest', () => httpSmokeTest());
  commands.registerCommand('runner.apiDemo', () => showApiDemo());
  commands.registerCommand('runner.fixLastError', async () => {
    if (!state.lastRun || state.lastRun.exitCode === 0) { ui.showWarning('Нет последней ошибки для фикса.'); return; }
    await aiFix(state.lastRun);
  });

  // Быстрое меню (одна точка входа).
  commands.registerCommand('runner.menu', async () => {
    const pick = await ui.showQuickPick([
      '▶ Run current file',
      '▶ Run selection',
      '▶ Run from project...',
      '▶ Run in terminal session',
      '🤖 Fix last error (AI)',
      '⚙ Configure AI Fixer',
      '⚙ Set custom command for this extension',
      '📄 Show last log',
      'ℹ Status / env info',
      '🧪 Diagnose environment',
      '🌐 HTTP smoke test (proxy)',
      '🧰 API demo (fs/storage/settings)',
      '🧹 Clear history',
    ], { title: 'One-Tap Runner' });
    if (!pick) return;
    if (pick.includes('Run current')) return runActiveFile();
    if (pick.includes('Run selection')) return runSelection();
    if (pick.includes('from project')) return pickAndRunFromProject();
    if (pick.includes('terminal session')) return runInTerminalSession();
    if (pick.includes('Fix last error')) return commands.executeCommand('runner.fixLastError');
    if (pick.includes('Configure AI')) return configureAi();
    if (pick.includes('custom command')) return setCustomCommand();
    if (pick.includes('last log')) return showLastLog();
    if (pick.includes('Status')) return showStatus();
    if (pick.includes('Diagnose')) return diagnoseEnv();
    if (pick.includes('HTTP smoke')) return httpSmokeTest();
    if (pick.includes('API demo')) return showApiDemo();
    if (pick.includes('Clear history')) return clearHistory();
  });

  // ------------------------- hooks -------------------------
  hooks.onFileOpen((path) => {
    if (typeof path === 'string') state.activeFile = path;
    else if (path && path.path) state.activeFile = path.path;
    detectLang().catch(() => {});
  });

  hooks.onSave((path) => {
    if (typeof path === 'string') state.activeFile = path;
    else if (path && path.path) state.activeFile = path.path;
    state.dirty = false;
  });

  hooks.onEditorChange(() => { state.dirty = true; });
  hooks.onCursorMove(() => { /* лёгкий хук для "max API"; без спама UI */ });
  hooks.onSettingsChange((s) => {
    // Если пользователь меняет тему/шрифт — можем подстроить поведение (демо hooks+settings).
    if (s && s.theme) ui.showMessage('Runner: тема изменилась на ' + s.theme);
  });

  workspace.onDidSaveFile((path) => {
    // Дублируем через workspace API для полноты.
    if (typeof path === 'string') state.activeFile = path;
  });
  workspace.onDidOpenFile((path) => {
    if (typeof path === 'string') state.activeFile = path;
  });

  // ------------------------- status bar / panel (API usage) -------------------------
  try {
    const item = ui.addStatusBarItem({ id: 'runner.run', text: '▶ Run', tooltip: 'Run current file', onClick: () => runActiveFile() });
    if (item && typeof item.setText === 'function') item.setText('▶ Run');
  } catch (_) {}
  try {
    const item2 = ui.createStatusBarItem();
    if (item2 && typeof item2.setText === 'function') item2.setText('AI Fix');
  } catch (_) {}
  try {
    // createWebViewPanel/createPanel — задействуем API (в текущем sandbox это заглушка).
    const panel = ui.createWebViewPanel({ title: 'Runner', html: '<h3>One-Tap Runner ready</h3>' });
    if (panel && panel.postMessage) panel.postMessage({ type: 'ready' });
    if (panel && panel.dispose) panel.dispose();
  } catch (_) {}

  // ------------------------- activate -------------------------
  (async () => {
    await loadState();
    await detectLang();
    try {
      const root = await workspace.getRoot();
      await fs.createDir(root + '/.xuncode');
      await storage.set('activated_at', nowIso());
      // маленький бинарный маркер (демо binary storage)
      await storage.setBinary('marker', [1, 3, 0]);
    } catch (_) {}

    ui.showMessage('▶ One-Tap Runner готов. Команды: runner.menu / runner.run / runner.configureAI');
  })().catch((e) => ui.showError('Runner activate error: ' + (e && e.message || e)));
};
