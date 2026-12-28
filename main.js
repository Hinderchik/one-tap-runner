// One-Tap Code Runner & AI Fixer for XunCode 1.3.0
// Uses real Rust PTY terminal (terminal.create/send). No host-exec for running user code.

exports.activate = (ctx) => {
  const { editor, ui, fs, workspace, terminal, process, http, storage, settings, commands, hooks } = ctx;

  const PLUGIN_ID = 'com.xuncode.one_tap_runner';
  const LOG_NAME = '.xuncode-runner-last.log';
  const STATUS_NAME = '.xuncode-runner-status.json';
  const HISTORY_KEY = 'history';
  const CFG_KEY = 'ai_config';
  const CUSTOM_CMD_KEY = 'custom_cmd_map';
  const TERM_ID = 'runner';

  const state = {
    activeFile: null,
    activeLanguage: 'plaintext',
    lastRun: null,      // { file, cmd, stdout, stderr, exitCode, at, logPath, source }
    dirty: false,
    runs: 0,
    running: false,
    ai: { endpoint: '', apiKey: '', model: 'gpt-4o-mini', enabled: false },
    customCmdByExt: {},
  };

  // ------------------------- utils -------------------------
  const nowIso = () => new Date().toISOString();
  const baseName = (p) => (p || '').split('/').pop() || p || 'untitled';
  const extOf = (p) => { const n = baseName(p); const i = n.lastIndexOf('.'); return i >= 0 ? n.slice(i).toLowerCase() : ''; };
  const dirOf = (p) => { if (!p) return null; const i = p.lastIndexOf('/'); return i > 0 ? p.slice(0, i) : '/'; };
  const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
  const trimBig = (s, max) => { s = String(s || ''); return s.length > max ? s.slice(0, max) + '\n...[truncated]...' : s; };
  const sleepHost = async (ms) => { try { await process.exec('sh -c ' + q('sleep ' + (Math.max(0, ms) / 1000))); } catch (_) {} };

  const loadJson = async (key, fallback) => { try { const raw = await storage.get(key); return raw ? JSON.parse(raw) : fallback; } catch (_) { return fallback; } };
  const saveJson = async (key, value) => { try { await storage.set(key, JSON.stringify(value)); } catch (_) {} };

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

  const detectLang = async () => { try { state.activeLanguage = (await editor.getLanguage()) || state.activeLanguage; } catch (_) {} return state.activeLanguage; };

  const runnerFor = (filePath, language) => {
    const ext = extOf(filePath);
    if (state.customCmdByExt[ext]) return state.customCmdByExt[ext].replace(/\{file\}/g, q(filePath)).replace(/\{base\}/g, q(baseName(filePath))).replace(/\{dir\}/g, q(dirOf(filePath) || '.'));
    const base = baseName(filePath);
    const noExt = base.replace(/\.[^.]+$/, '');
    const map = {
      '.py': `python3 ${q(filePath)}`,
      '.js': `node ${q(filePath)}`,
      '.mjs': `node ${q(filePath)}`,
      '.cjs': `node ${q(filePath)}`,
      '.ts': `npx -y tsx ${q(filePath)}`,
      '.sh': `sh ${q(filePath)}`,
      '.bash': `bash ${q(filePath)}`,
      '.zsh': `zsh ${q(filePath)}`,
      '.rb': `ruby ${q(filePath)}`,
      '.php': `php ${q(filePath)}`,
      '.go': `go run ${q(filePath)}`,
      '.rs': `if [ -f Cargo.toml ]; then cargo run; else rustc ${q(base)} -o /tmp/xuncode-run && /tmp/xuncode-run; fi`,
      '.java': `javac ${q(base)} && java ${q(noExt)}`,
      '.kt': `kotlinc ${q(base)} -include-runtime -d /tmp/xuncode-run.jar && java -jar /tmp/xuncode-run.jar`,
      '.c': `gcc ${q(base)} -o /tmp/xuncode-run && /tmp/xuncode-run`,
      '.cpp': `g++ ${q(base)} -o /tmp/xuncode-run && /tmp/xuncode-run`,
      '.cc': `g++ ${q(base)} -o /tmp/xuncode-run && /tmp/xuncode-run`,
      '.lua': `lua ${q(filePath)}`,
      '.pl': `perl ${q(filePath)}`,
      '.r': `Rscript ${q(filePath)}`,
      '.dart': `dart run ${q(filePath)}`,
      '.swift': `swift ${q(filePath)}`,
      '.hs': `runhaskell ${q(filePath)}`,
      '.exs': `elixir ${q(filePath)}`,
      '.groovy': `groovy ${q(filePath)}`,
      '.zig': `zig run ${q(filePath)}`,
    };
    if (map[ext]) return map[ext];
    const byLang = {
      python: `python3 ${q(filePath)}`, javascript: `node ${q(filePath)}`, typescript: `npx -y tsx ${q(filePath)}`,
      shellscript: `sh ${q(filePath)}`, shell: `sh ${q(filePath)}`, ruby: `ruby ${q(filePath)}`, php: `php ${q(filePath)}`,
      go: `go run ${q(filePath)}`, rust: 'cargo run', lua: `lua ${q(filePath)}`, r: `Rscript ${q(filePath)}`, dart: `dart run ${q(filePath)}`,
      c: `gcc ${q(base)} -o /tmp/xuncode-run && /tmp/xuncode-run`, cpp: `g++ ${q(base)} -o /tmp/xuncode-run && /tmp/xuncode-run`,
    };
    return byLang[(language || '').toLowerCase()] || null;
  };

  const ensureFilePath = async () => {
    if (state.activeFile) return state.activeFile;
    const pick = await ui.showQuickPick(['Выбрать файл из проекта...', 'Указать путь вручную...'], { title: 'Файл не выбран' });
    if (!pick) return null;
    if (pick.startsWith('Выбрать')) {
      const root = await workspace.getRoot();
      const files = await workspace.findFiles('**/*');
      if (!files || !files.length) { ui.showWarning('В проекте нет файлов: ' + root); return null; }
      const short = files.slice(0, 300).map(p => p.replace(root + '/', ''));
      const chosen = await ui.showQuickPick(short, { title: 'Выбери файл для запуска' });
      if (!chosen) return null;
      state.activeFile = chosen.startsWith('/') ? chosen : (root + '/' + chosen);
      return state.activeFile;
    }
    const manual = await ui.showInputBox({ title: 'Путь к файлу', placeholder: (await workspace.getRoot()) + '/main.py', value: (await workspace.getRoot()) + '/' });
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

  const getRootSafe = async () => { try { return await workspace.getRoot(); } catch (_) { return '/storage/emulated/0'; } };

  const logPathFor = async () => (await getRootSafe()) + '/' + LOG_NAME;
  const statusPathFor = async () => (await getRootSafe()) + '/' + STATUS_NAME;

  // ------------------------- PTY terminal run -------------------------
  const ensureTerminal = async () => {
    try { await terminal.create(TERM_ID); } catch (_) { /* already exists */ }
  };

  const sendToTerminal = async (cmd) => {
    await ensureTerminal();
    if (!terminal || typeof terminal.send !== 'function') {
      throw new Error('Terminal API недоступен в этом окружении плагина');
    }
    await terminal.send(cmd.endsWith('\n') ? cmd : (cmd + '\n'));
  };

  const buildWrappedCommand = (cmd, cwd, logPath, statusPath) => {
    // Запуск в реальном PTY shell. Вывод пишем в лог + показываем в терминале через tee-подобный приём.
    // Используем sh -c внутри PTY, чтобы сохранить exit code.
    const inner = [
      'cd ' + q(cwd),
      'echo "▶ ' + cmd.replace(/"/g, '\\"').replace(/'/g, '') + '"',
      '(' + cmd + ')',
      '__XC_CODE__=$?',
      'echo ""',
      'echo "__XUNCODE_EXIT__=$__XC_CODE__"',
      'exit $__XC_CODE__',
    ].join(' && ');
    // Оборачиваем: пишем в лог и статус; сам вывод пользователь видит в PTY.
    return [
      'cd ' + q(cwd) + ' && ' +
      '{ echo "# XunCode Runner"; echo "time: ' + nowIso().replace(/"/g, '') + '"; echo "cwd: ' + cwd.replace(/"/g, '') + '"; echo "cmd: ' + cmd.replace(/"/g, '\\"') + '"; echo "--- OUTPUT ---"; ' +
      '(' + cmd + ') 2>&1; __XC_CODE__=$?; echo ""; echo "__XUNCODE_EXIT__=$__XC_CODE__"; ' +
      'printf "{\\"exitCode\\":%s,\\"at\\":\\"' + nowIso() + '\\"}" "$__XC_CODE__" > ' + q(statusPath) + '; ' +
      'exit $__XC_CODE__; } | tee ' + q(logPath),
    ].join('');
  };

  const runInPtyCaptured = async (cmd, cwd, filePath, source) => {
    const logPath = await logPathFor();
    const statusPath = await statusPathFor();
    // очистим старый статус
    try { await fs.writeFile(statusPath, ''); } catch (_) {}
    try { await fs.writeFile(logPath, '# running...\ncmd: ' + cmd + '\n'); } catch (_) {}

    const wrapped = buildWrappedCommand(cmd, cwd, logPath, statusPath);
    await sendToTerminal(wrapped);
    ui.showMessage('▶ Запущено в терминале (Rust PTY): ' + baseName(filePath));

    // Ждём маркер завершения в статус-файле (poll через host sleep).
    let exitCode = null;
    for (let i = 0; i < 120; i++) { // до ~120 сек
      await sleepHost(1000);
      try {
        const st = await fs.readFile(statusPath);
        if (st && st.indexOf('"exitCode"') >= 0) {
          const m = st.match(/"exitCode"\s*:\s*(-?\d+)/);
          if (m) { exitCode = Number(m[1]); break; }
        }
      } catch (_) {}
      // fallback: ищем маркер в логе
      try {
        const log = await fs.readFile(logPath);
        const mm = String(log || '').match(/__XUNCODE_EXIT__=(-?\d+)/);
        if (mm) { exitCode = Number(mm[1]); break; }
      } catch (_) {}
    }

    let logText = '';
    try { logText = await fs.readFile(logPath) || ''; } catch (_) {}
    const out = String(logText || '');
    // грубо отделим stderr не можем (PTY объединён), но для AI-фикса достаточно полного вывода
    const stderrGuess = exitCode === 0 ? '' : out;
    return { stdout: out, stderr: stderrGuess, exitCode: exitCode == null ? -1 : exitCode, logPath, statusPath };
  };

  const runActiveFile = async (opts) => {
    opts = opts || {};
    if (state.running) { ui.showWarning('Уже выполняется запуск. Дождись завершения или открой терминал.'); return; }
    const filePath = await ensureFilePath();
    if (!filePath) return;
    const lang = await detectLang();
    const cmd = opts.cmdOverride || runnerFor(filePath, lang);
    if (!cmd) { ui.showError('Не знаю как запускать: ' + baseName(filePath) + ' (' + lang + '). Задай команду: Runner: Set custom command'); return; }

    state.running = true;
    const started = Date.now();
    try {
      let source = '';
      try { source = await saveBufferToFile(filePath); }
      catch (e) { ui.showWarning('Не удалось сохранить перед запуском: ' + e.message); try { source = await editor.getText(); } catch (_) { source = ''; } }

      const cwd = dirOf(filePath) || await getRootSafe();
      const result = await runInPtyCaptured(cmd, cwd, filePath, source);
      const durationMs = Date.now() - started;
      const code = Number(result.exitCode);
      const out = String(result.stdout || '');
      const err = String(result.stderr || '');

      state.lastRun = { file: filePath, cmd, stdout: out, stderr: err, exitCode: code, at: nowIso(), logPath: result.logPath, source };
      await pushHistory({ at: state.lastRun.at, file: filePath, cmd, exitCode: code, ms: durationMs });
      try { await storage.set('last_run', JSON.stringify({ file: filePath, exitCode: code, at: state.lastRun.at })); } catch (_) {}

      if (code === 0) {
        ui.showMessage('✅ OK (' + durationMs + 'ms): ' + baseName(filePath));
      } else {
        ui.showError('❌ Exit ' + code + ': ' + baseName(filePath));
        const tail = trimBig((err || out || '').trim(), 600);
        if (tail) ui.showWarning(tail);
        await offerAiFix(state.lastRun);
      }
    } finally {
      state.running = false;
    }
  };

  const runInTerminalPlain = async () => {
    const filePath = await ensureFilePath();
    if (!filePath) return;
    const lang = await detectLang();
    const cmd = runnerFor(filePath, lang);
    if (!cmd) { ui.showError('Не знаю как запускать: ' + baseName(filePath)); return; }
    try { await saveBufferToFile(filePath); } catch (_) {}
    const cwd = dirOf(filePath) || await getRootSafe();
    await sendToTerminal('cd ' + q(cwd) + ' && ' + cmd);
    ui.showMessage('▶ Отправлено в Rust PTY терминал: ' + cmd);
  };

  const runSelection = async () => {
    const sel = await editor.getSelection();
    const text = (sel && (sel.text || sel)) || '';
    if (!String(text).trim()) { ui.showWarning('Нет выделения. Выдели код и запусти снова.'); return; }
    const lang = await detectLang();
    const root = await getRootSafe();
    const extByLang = { python: '.py', javascript: '.js', typescript: '.ts', shellscript: '.sh', shell: '.sh', ruby: '.rb', php: '.php', go: '.go', rust: '.rs', lua: '.lua', c: '.c', cpp: '.cpp' };
    const ext = extByLang[(lang || '').toLowerCase()] || '.sh';
    const tmp = root + '/.xuncode-run-selection' + ext;
    await fs.writeFile(tmp, String(text));
    const old = state.activeFile;
    state.activeFile = tmp;
    try { await runActiveFile(); } finally { state.activeFile = old; }
  };

  // ------------------------- AI fixer -------------------------
  const configureAi = async () => {
    const endpoint = await ui.showInputBox({ title: 'AI endpoint (OpenAI-compatible /chat/completions)', placeholder: 'https://api.openai.com/v1/chat/completions', value: state.ai.endpoint || '' });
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
      'OUTPUT/ERROR:',
      trimBig(run.stderr || run.stdout || '', 5000),
      '',
      'SOURCE:',
      trimBig(source || '', 12000),
    ].join('\n');

    const body = { model: state.ai.model || 'gpt-4o-mini', messages: [{ role: 'system', content: 'Return only corrected source code. No markdown fences unless necessary.' }, { role: 'user', content: prompt }], temperature: 0.2 };
    const headers = { 'Content-Type': 'application/json' };
    if (state.ai.apiKey) headers['Authorization'] = 'Bearer ' + state.ai.apiKey;

    let res;
    try { res = await http.post(state.ai.endpoint, body, headers); }
    catch (e) { ui.showError('AI запрос не удался: ' + e.message); return; }
    if (!res || res.status >= 400) { ui.showError('AI HTTP ' + (res && res.status) + ': ' + trimBig(res && res.body || '', 300)); return; }

    let fixed = '';
    try { const parsed = JSON.parse(res.body || '{}'); fixed = (((parsed.choices || [])[0] || {}).message || {}).content || ''; }
    catch (_) { fixed = res.body || ''; }
    fixed = extractCode(fixed);
    if (!fixed.trim()) { ui.showError('AI вернул пустой ответ'); return; }

    const choice = await ui.showQuickPick(['Применить фикс в редакторе', 'Показать diff (UI) и применить', 'Сохранить фикс в .xuncode-ai-fix', 'Отмена'], { title: 'AI предложил исправление' });
    if (!choice || choice === 'Отмена') return;
    if (choice.startsWith('Показать diff')) { try { await ui.showDiff({ original: source || '', modified: fixed }); } catch (_) {} }
    if (choice.startsWith('Сохранить фикс')) {
      const fixPath = (run.file || (await getRootSafe()) + '/untitled') + '.ai-fix';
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
    const action = await ui.showQuickPick(['🤖 Исправить через AI', 'Показать лог', 'Игнорировать'], { title: 'Запуск завершился с ошибкой (exit ' + run.exitCode + ')' });
    if (!action) return;
    if (action.startsWith('🤖')) return aiFix(run);
    if (action.startsWith('Показать')) return showLastLog();
  };

  // ------------------------- extra commands -------------------------
  const showLastLog = async () => {
    const logPath = state.lastRun && state.lastRun.logPath ? state.lastRun.logPath : await logPathFor();
    const exists = await fs.exists(logPath);
    if (!exists) await fs.writeFile(logPath, state.lastRun ? JSON.stringify(state.lastRun, null, 2) : 'No runs yet.');
    await workspace.openFile(logPath);
    ui.showMessage('Лог открыт: ' + baseName(logPath));
  };

  const setCustomCommand = async () => {
    const filePath = state.activeFile || await ensureFilePath();
    if (!filePath) return;
    const ext = extOf(filePath) || '.file';
    const current = state.customCmdByExt[ext] || runnerFor(filePath, state.activeLanguage) || '';
    const cmd = await ui.showInputBox({ title: 'Команда запуска для ' + ext + ' ({file} {base} {dir})', placeholder: 'python3 {file}', value: current });
    if (cmd === null) return;
    state.customCmdByExt[ext] = String(cmd).trim();
    await persistCustom();
    ui.showMessage('Команда для ' + ext + ' сохранена.');
  };

  const showStatus = async () => {
    const lang = await detectLang();
    const root = await getRootSafe();
    const allSettings = await settings.getAll();
    const cursor = await editor.getCursorPosition();
    const lines = await editor.getLines();
    const files = await workspace.findFiles('**/*');
    const msg = [
      'file: ' + (state.activeFile || '(не выбран)'),
      'lang: ' + lang,
      'cursor: L' + (cursor && cursor.line) + ':C' + (cursor && cursor.column),
      'lines: ' + (lines ? lines.length : 0),
      'project files: ' + (files ? files.length : 0),
      'runs: ' + state.runs,
      'running: ' + state.running,
      'theme: ' + (allSettings && allSettings.theme),
      'AI: ' + (state.ai.enabled ? ('on/' + state.ai.model) : 'off'),
    ].join(' | ');
    ui.showMessage(trimBig(msg, 500));
  };

  const pickAndRunFromProject = async () => {
    const root = await getRootSafe();
    const files = await workspace.findFiles('**/*');
    if (!files || !files.length) { ui.showWarning('Нет файлов в ' + root); return; }
    const short = files.slice(0, 300).map(p => p.replace(root + '/', ''));
    const chosen = await ui.showQuickPick(short, { title: '▶ Run: выбери файл' });
    if (!chosen) return;
    state.activeFile = chosen.startsWith('/') ? chosen : (root + '/' + chosen);
    await workspace.openFile(state.activeFile);
    await runActiveFile();
  };

  const diagnoseEnv = async () => {
    ui.showMessage('Диагностика окружения (в PTY терминале)...');
    const root = await getRootSafe();
    const diagPath = root + '/.xuncode-runner-diagnose.txt';
    // Диагностика через реальный PTY: команда пишет в файл.
    const cmd = [
      'echo "=== XunCode Runner Diagnose ==="',
      'echo "date: $(date 2>/dev/null || echo unknown)"',
      'echo "pwd: $(pwd)"',
      'echo "user: $(whoami 2>/dev/null || echo unknown)"',
      'echo "shell: $SHELL"',
      'echo "PATH: $PATH"',
      'echo "--- tools ---"',
      'for t in python3 python node npm go cargo rustc gcc g++ java javac ruby php lua dart git busybox; do if command -v $t >/dev/null 2>&1; then echo "ok: $t -> $(command -v $t)"; fi; done',
      'echo "--- uname ---"',
      'uname -a 2>/dev/null || true',
    ].join('; ');
    await sendToTerminal('cd ' + q(root) + ' && (' + cmd + ') > ' + q(diagPath) + ' 2>&1; echo "__XUNCODE_DIAG_DONE__" >> ' + q(diagPath));
    // ждём результат
    for (let i = 0; i < 15; i++) {
      await sleepHost(1000);
      try { const t = await fs.readFile(diagPath); if (t && t.indexOf('__XUNCODE_DIAG_DONE__') >= 0) break; } catch (_) {}
    }
    try {
      let t = await fs.readFile(diagPath) || '';
      t = t.replace('__XUNCODE_DIAG_DONE__', '').trim();
      await fs.writeFile(diagPath, t);
    } catch (_) {}
    await workspace.openFile(diagPath);
    ui.showMessage('Диагностика сохранена: ' + baseName(diagPath));
  };

  const installLangInPty = async () => {
    // Плюс: установка языка прямо через Rust PTY терминал (wget/curl + tar), без Dart OOM.
    const root = await getRootSafe();
    const langsDir = root.replace(/\/$/, '') + '/languages';
    const pick = await ui.showQuickPick(['Python 3.12', 'Node.js 20', 'Go 1.22', 'OpenJDK 21', 'Rust 1.78', 'Ввести URL вручную...'], { title: 'Установить язык через PTY терминал' });
    if (!pick) return;
    const presets = {
      'Python 3.12': { id: 'python', url: 'https://github.com/indygreg/python-build-standalone/releases/download/20240415/cpython-3.12.3+20240415-aarch64-unknown-linux-gnu-install_only.tar.gz', ext: '.tar.gz' },
      'Node.js 20': { id: 'nodejs', url: 'https://nodejs.org/dist/v20.18.0/node-v20.18.0-linux-arm64.tar.gz', ext: '.tar.gz' },
      'Go 1.22': { id: 'go', url: 'https://go.dev/dl/go1.22.3.linux-arm64.tar.gz', ext: '.tar.gz' },
      'OpenJDK 21': { id: 'java', url: 'https://download.java.net/java/GA/jdk21.0.3/fa2202b3a4244742b1d7da8f15e7d1da/9/GPL/openjdk-21.0.3_linux-aarch64_bin.tar.gz', ext: '.tar.gz' },
      'Rust 1.78': { id: 'rust', url: 'https://static.rust-lang.org/dist/rust-1.78.0-aarch64-unknown-linux-gnu.tar.gz', ext: '.tar.gz' },
    };
    let cfg = presets[pick];
    if (!cfg) {
      const url = await ui.showInputBox({ title: 'URL архива языка (.tar.gz/.tar.xz/.zip)', placeholder: 'https://...' });
      if (!url) return;
      const id = await ui.showInputBox({ title: 'ID языка (папка)', placeholder: 'mylang', value: 'custom-lang' });
      if (!id) return;
      cfg = { id: String(id).trim(), url: String(url).trim(), ext: String(url).toLowerCase().endsWith('.zip') ? '.zip' : (String(url).toLowerCase().includes('.xz') ? '.tar.xz' : '.tar.gz') };
    }
    const target = langsDir + '/' + cfg.id;
    const archive = (await getRootSafe()) + '/.xuncode-lang-download' + cfg.ext;
    const cmd = [
      'set -e',
      'mkdir -p ' + q(langsDir),
      'rm -rf ' + q(target),
      'mkdir -p ' + q(target),
      'echo "[1/3] Downloading ' + cfg.id + '..."',
      'if command -v wget >/dev/null 2>&1; then wget -O ' + q(archive) + ' ' + q(cfg.url) + '; ' +
      'elif command -v curl >/dev/null 2>&1; then curl -L --fail -o ' + q(archive) + ' ' + q(cfg.url) + '; ' +
      'elif command -v busybox >/dev/null 2>&1; then busybox wget -O ' + q(archive) + ' ' + q(cfg.url) + '; ' +
      'else echo "No wget/curl/busybox found"; exit 127; fi',
      'echo "[2/3] Extracting..."',
      (cfg.ext === '.zip'
        ? 'unzip -o ' + q(archive) + ' -d ' + q(target)
        : (cfg.ext === '.tar.xz' ? 'tar -xJf ' + q(archive) + ' -C ' + q(target) : 'tar -xzf ' + q(archive) + ' -C ' + q(target))),
      'rm -f ' + q(archive),
      'echo "[3/3] Done: ' + target + '"',
      'ls -la ' + q(target) + ' | head -20',
    ].join(' && ');
    await sendToTerminal(cmd);
    ui.showMessage('⬇ Установка ' + cfg.id + ' запущена в Rust PTY терминале. Прогресс виден в терминале.');
  };

  const clearHistory = async () => { await saveJson(HISTORY_KEY, []); await storage.delete('last_run'); state.runs = 0; ui.showMessage('История запусков очищена.'); };
  const toggleAi = async () => { state.ai.enabled = !state.ai.enabled; await persistAi(); ui.showMessage('AI Fixer: ' + (state.ai.enabled ? 'включён' : 'выключен')); };

  const httpSmokeTest = async () => {
    const url = await ui.showInputBox({ title: 'URL для проверки (http.get, через прокси приложения)', placeholder: 'https://httpbin.org/get', value: 'https://httpbin.org/get' });
    if (!url) return;
    try {
      const res = await http.get(String(url).trim());
      ui.showMessage('HTTP ' + res.status + ' (' + String(res.body || '').length + ' bytes)');
      const root = await getRootSafe();
      const p = root + '/.xuncode-http-response.txt';
      await fs.writeFile(p, String(res.body || ''));
      await workspace.openFile(p);
    } catch (e) { ui.showError('HTTP ошибка: ' + e.message); }
  };

  const showApiDemo = async () => {
    const root = await getRootSafe();
    const current = await fs.getCurrent();
    const listing = await fs.readDir(root);
    const samplePath = root + '/.xuncode-runner-api-demo.txt';
    await fs.writeFile(samplePath, 'XunCode API demo\nroot=' + root + '\ncurrent=' + current + '\nfiles=' + (listing ? listing.length : 0) + '\n');
    await fs.appendFile(samplePath, 'appended=yes\n');
    const stat = await fs.stat(samplePath);
    const copyPath = root + '/.xuncode-runner-api-demo.copy.txt';
    await fs.copy(samplePath, copyPath);
    const movedPath = root + '/.xuncode-runner-api-demo.moved.txt';
    await fs.move(copyPath, movedPath);
    const movedExists = await fs.exists(movedPath);
    const binKey = 'demo_bin';
    await storage.setBinary(binKey, [88, 117, 110, 67, 111, 100, 101]);
    const bin = await storage.getBinary(binKey);
    const gotSettingsTheme = await settings.get('theme');
    const all = await settings.getAll();
    ui.showMessage('API demo: stat=' + (stat && stat.size) + ' moved=' + movedExists + ' bin=' + (bin ? bin.length : 0) + ' theme=' + gotSettingsTheme + ' settingsKeys=' + Object.keys(all || {}).length);
    await editor.openFile(movedPath);
    await fs.delete(movedPath);
    await storage.delete(binKey);
  };

  // ------------------------- commands -------------------------
  commands.registerCommand('runner.run', () => runActiveFile());
  commands.registerCommand('runner.runSelection', () => runSelection());
  commands.registerCommand('runner.runInTerminal', () => runInTerminalPlain());
  commands.registerCommand('runner.runFromProject', () => pickAndRunFromProject());
  commands.registerCommand('runner.installLangInPty', () => installLangInPty());
  commands.registerCommand('runner.configureAI', () => configureAi());
  commands.registerCommand('runner.toggleAI', () => toggleAi());
  commands.registerCommand('runner.setCustomCommand', () => setCustomCommand());
  commands.registerCommand('runner.showLastLog', () => showLastLog());
  commands.registerCommand('runner.showStatus', () => showStatus());
  commands.registerCommand('runner.clearHistory', () => clearHistory());
  commands.registerCommand('runner.diagnoseEnv', () => diagnoseEnv());
  commands.registerCommand('runner.httpSmokeTest', () => httpSmokeTest());
  commands.registerCommand('runner.apiDemo', () => showApiDemo());
  commands.registerCommand('runner.fixLastError', async () => { if (!state.lastRun || state.lastRun.exitCode === 0) { ui.showWarning('Нет последней ошибки для фикса.'); return; } await aiFix(state.lastRun); });

  commands.registerCommand('runner.menu', async () => {
    const pick = await ui.showQuickPick([
      '▶ Run current file (Rust PTY)',
      '▶ Run selection (Rust PTY)',
      '▶ Run from project...',
      '▶ Send to terminal (без захвата)',
      '⬇ Install language via PTY terminal',
      '🤖 Fix last error (AI)',
      '⚙ Configure AI Fixer',
      '⚙ Set custom command for this extension',
      '📄 Show last log',
      'ℹ Status',
      '🧪 Diagnose environment (PTY)',
      '🌐 HTTP smoke test (proxy)',
      '🧰 API demo (fs/storage/settings)',
      '🧹 Clear history',
    ], { title: 'One-Tap Runner' });
    if (!pick) return;
    if (pick.includes('Run current')) return runActiveFile();
    if (pick.includes('Run selection')) return runSelection();
    if (pick.includes('from project')) return pickAndRunFromProject();
    if (pick.includes('Send to terminal')) return runInTerminalPlain();
    if (pick.includes('Install language')) return installLangInPty();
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
  hooks.onFileOpen((path) => { if (typeof path === 'string') state.activeFile = path; else if (path && path.path) state.activeFile = path.path; detectLang().catch(() => {}); });
  hooks.onSave((path) => { if (typeof path === 'string') state.activeFile = path; else if (path && path.path) state.activeFile = path.path; state.dirty = false; });
  hooks.onEditorChange(() => { state.dirty = true; });
  hooks.onCursorMove(() => { /* hook used for API coverage; no UI spam */ });
  hooks.onSettingsChange((s) => { if (s && s.theme) ui.showMessage('Runner: тема изменилась на ' + s.theme); });
  workspace.onDidSaveFile((path) => { if (typeof path === 'string') state.activeFile = path; });
  workspace.onDidOpenFile((path) => { if (typeof path === 'string') state.activeFile = path; });

  // ------------------------- status bar / panel -------------------------
  try { ui.addStatusBarItem({ id: 'runner.run', text: '▶ Run', tooltip: 'Run current file', onClick: () => runActiveFile() }); } catch (_) {}
  try { const p = ui.createWebViewPanel({ title: 'Runner', html: '<h3>One-Tap Runner ready</h3>' }); if (p && p.dispose) p.dispose(); } catch (_) {}

  // ------------------------- activate -------------------------
  (async () => {
    await loadState();
    await detectLang();
    try {
      const root = await getRootSafe();
      await fs.createDir(root + '/.xuncode');
      await storage.set('activated_at', nowIso());
      await storage.setBinary('marker', [1, 3, 0]);
    } catch (_) {}
    ui.showMessage('▶ One-Tap Runner готов. Запуск идёт через Rust PTY терминал (runner.menu).');
  })().catch((e) => ui.showError('Runner activate error: ' + (e && e.message || e)));
};
