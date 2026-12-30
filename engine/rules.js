'use strict';

/**
 * Each rule finds candidates with one of:
 *   calls / methods  - function or ->method() names (regex source)
 *   statement        - a keyword; the rest of the statement becomes args[0]
 *   pattern          - a plain regex over `view` ("code" by default, or "text")
 * then test(match, file) returns a falsy value to drop the candidate, or
 * { severity?, why?, source?, edits?, editTitle? } to report it.
 *
 * `bad` and `good` are shown to the user and also run as tests: every `bad`
 * must be reported by its rule and every `good` must not.
 */

const PHP = ['php'];
const JS = ['javascript'];
const PY = ['python'];
const C = ['c'];

const SQL_WORDS = /\b(?:SELECT\s[\s\S]*\bFROM|INSERT\s+INTO|UPDATE\s[\s\S]*\bSET|DELETE\s+FROM|DROP\s+TABLE|WHERE)\b/i;

/** Reports user input as `hot`, other non-literal values as `warm` (null = don't report). */
function flow(file, arg, { sanitizers, hot = 'critical', warm = null } = {}) {
  if (!arg) return null;
  const source = file.taintedAt(arg, sanitizers);
  if (source >= 0) return { severity: hot, source };
  return warm && file.isDynamic(arg, sanitizers) ? { severity: warm } : null;
}

function firstFlow(file, args, options) {
  for (const a of args) {
    const r = flow(file, a, options);
    if (r) return r;
  }
  return null;
}

/** SQL text built from variables, either inline or via a variable assigned earlier. */
function sql(file, arg, sanitizers) {
  if (!arg) return null;
  const expr = file.resolve(arg);
  if (!SQL_WORDS.test(file.textOf(expr))) return null;
  return flow(file, expr, { sanitizers, hot: 'critical', warm: 'medium' });
}

const replaceName = (m, text, title) => ({ edits: [{ start: m.start, end: m.nameEnd, text }], editTitle: title });

const SECURITY_NAME = /token|passw|secret|session|nonce|otp|csrf|salt|api_?key|reset/i;

const RULES = [
  // ---------------------------------------------------------------- PHP
  {
    id: 'PHP001', title: 'Command injection', severity: 'critical', cwe: 78, langs: PHP,
    calls: 'exec|shell_exec|system|passthru|popen|proc_open|pcntl_exec',
    test: (m, f) => {
      // proc_open() with an array starts the program directly, without a shell.
      if (/^proc_open/i.test(m.name) && m.args[0] && /^(?:\[|array\s*\()/i.test(f.codeOf(f.resolve(m.args[0])).trim())) return null;
      return flow(f, m.args[0], { sanitizers: 'escapeshellarg', warm: 'medium' });
    },
    why: 'a shell command is built from a value that is not fixed, so an attacker may be able to run their own commands.',
    fix: 'Wrap every variable part in escapeshellarg(), or call proc_open() with an array so no shell is involved.',
    bad: `<?php\nsystem("ping " . $_GET['host']);`,
    good: `<?php\nsystem("ping " . escapeshellarg($_GET['host']));`,
  },
  {
    id: 'PHP002', title: 'SQL injection', severity: 'critical', cwe: 89, langs: PHP,
    calls: 'mysqli_query|mysql_query|mysqli_multi_query|pg_query|sqlite_query|mysqli_prepare',
    methods: 'query|exec|prepare|multi_query|real_query',
    test: (m, f) => {
      for (const a of m.args) {
        const r = sql(f, a, 'mysqli_real_escape_string|pg_escape_literal|quote|real_escape_string');
        if (r) return r;
      }
      return null;
    },
    why: 'variables are pasted straight into an SQL query, so input can change what the query does.',
    fix: 'Use a prepared statement with placeholders and pass the values separately.',
    bad: `<?php\n$id = $_GET['id'];\n$sql = "SELECT * FROM users WHERE id = $id";\n$db->query($sql);`,
    good: `<?php\n$stmt = $db->prepare("SELECT * FROM users WHERE id = ?");\n$stmt->execute([$_GET['id']]);`,
  },
  {
    id: 'PHP003', title: 'Cross-site scripting (XSS)', severity: 'high', cwe: 79, langs: PHP,
    statement: /(?:\becho\b|\bprint\b|<\?=)/,
    test: (m, f) => flow(f, m.args[0], { sanitizers: 'htmlspecialchars|htmlentities|urlencode|rawurlencode|strip_tags|json_encode|esc_\\w+', hot: 'high' }),
    why: 'user input is printed into the page without escaping, so it can inject scripts.',
    fix: "Escape on output: htmlspecialchars($value, ENT_QUOTES, 'UTF-8').",
    bad: `<?php\necho "Hello " . $_GET['name'];`,
    good: `<?php\necho "Hello " . htmlspecialchars($_GET['name'], ENT_QUOTES, 'UTF-8');`,
  },
  {
    id: 'PHP004', title: 'File inclusion', severity: 'critical', cwe: 98, langs: PHP,
    statement: /(?<![\w$>:])(?:include|require)(?:_once)?\b/,
    test: (m, f) => flow(f, m.args[0]),
    why: 'user input decides which file is executed as PHP.',
    fix: 'Look the value up in a fixed list of allowed pages and include the mapped path.',
    bad: `<?php\ninclude $_GET['page'] . '.php';`,
    good: `<?php\n$pages = ['home' => 'home.php'];\ninclude 'home.php';`,
  },
  {
    id: 'PHP005', title: 'Code injection', severity: 'high', cwe: 95, langs: PHP,
    calls: 'eval|create_function',
    test: (m, f) => firstFlow(f, m.args, { warm: 'high' }),
    why: 'a runtime value is executed as PHP code.',
    fix: 'Remove the dynamic code. Use a callable, a match expression, or json_decode() for data.',
    bad: `<?php\neval($code);`,
    good: `<?php\n$handler = $handlers['save'];\n$handler();`,
  },
  {
    id: 'PHP006', title: 'Unsafe deserialization', severity: 'high', cwe: 502, langs: PHP,
    calls: 'unserialize',
    test: (m, f) => (m.args.length > 1 && /allowed_classes/.test(f.textOf(m.args[1]))
      ? null : flow(f, m.args[0], { warm: 'medium' })),
    why: 'unserialize() on data someone can alter lets them create arbitrary objects, which can lead to code execution.',
    fix: "Use json_decode(), or pass ['allowed_classes' => false] as the second argument.",
    bad: `<?php\n$prefs = unserialize($_COOKIE['prefs']);`,
    good: `<?php\n$prefs = json_decode($_COOKIE['prefs'], true);`,
  },
  {
    id: 'PHP007', title: 'Path traversal or SSRF', severity: 'high', cwe: 22, langs: PHP,
    calls: 'file_get_contents|file_put_contents|fopen|readfile|file|unlink|copy|rename|rmdir|scandir|curl_init',
    // A fixed path such as 'php://input' is fine even though its contents are not.
    test: (m, f) => firstFlow(f, m.args.slice(0, /^file_put/i.test(m.name) ? 1 : 2).filter((a) => f.isDynamic(a)), { sanitizers: 'basename', hot: 'high' }),
    why: 'user input chooses a file path or URL, so "../" or an internal address can reach things it should not.',
    fix: 'Use basename() plus a fixed directory for files, and an allow-list of hosts for URLs.',
    bad: `<?php\nreadfile('uploads/' . $_GET['f']);`,
    good: `<?php\nreadfile('uploads/' . basename($_GET['f']));`,
  },
  {
    id: 'PHP008', title: 'Unsafe file upload', severity: 'high', cwe: 434, langs: PHP,
    calls: 'move_uploaded_file',
    test: (m, f) => flow(f, m.args[1], { hot: 'high' }),
    why: 'the uploaded file keeps a name chosen by the user, so someone can upload a .php file and run it.',
    fix: 'Generate the name yourself, check the extension against an allow-list, and store uploads outside the web root.',
    bad: `<?php\nmove_uploaded_file($_FILES['f']['tmp_name'], 'up/' . $_FILES['f']['name']);`,
    good: `<?php\n$name = bin2hex(random_bytes(16)) . '.png';\nmove_uploaded_file($_FILES['f']['tmp_name'], '/srv/uploads/' . $name);`,
  },
  {
    id: 'PHP009', title: 'Variables overwritten by user input', severity: 'high', cwe: 621, langs: PHP,
    calls: 'extract|parse_str',
    test: (m, f) => (/^parse_str/i.test(m.name) ? m.args.length === 1 && { severity: 'medium' } : flow(f, m.args[0], { hot: 'high' })),
    why: 'request parameters become local variables and can overwrite ones such as $isAdmin.',
    fix: 'Read the keys you expect one by one. For parse_str(), always pass the result array.',
    bad: `<?php\nextract($_POST);`,
    good: `<?php\nparse_str($query, $result);`,
  },
  {
    id: 'PHP010', title: 'Open redirect', severity: 'medium', cwe: 601, langs: PHP,
    calls: 'header',
    test: (m, f) => (m.args[0] && /location\s*:/i.test(f.textOf(m.args[0]))
      ? flow(f, m.args[0], { sanitizers: 'urlencode|rawurlencode', hot: 'medium' }) : null),
    why: 'user input decides where the browser is sent, which helps phishing.',
    fix: 'Redirect only to local paths or hosts from an allow-list.',
    bad: `<?php\nheader('Location: ' . $_GET['next']);`,
    good: `<?php\nheader('Location: /dashboard');`,
  },
  {
    id: 'PHP011', title: 'Loose comparison of a secret', severity: 'medium', cwe: 697, langs: PHP,
    pattern: /\$\w{0,40}(?:hash|token|passw|signature|hmac|digest)\w{0,40}\s*[!=]=(?!=)\s*(?!\s*(?:null|true|false|\d|''|""))[^\s;)]+/i,
    test: (m, f) => !/==\s*(?:""|'')/.test(f.text.slice(m.start, m.end)),
    why: '== converts types ("0e1" == "0e2" is true) and leaks timing.',
    fix: 'Use hash_equals($known, $given), or password_verify() for passwords.',
    bad: `<?php\nif ($token == $given) { login(); }`,
    good: `<?php\nif (hash_equals($token, $given)) { login(); }`,
  },
  {
    id: 'PHP012', title: 'Debug information exposed', severity: 'low', cwe: 200, langs: PHP,
    calls: 'phpinfo|ini_set',
    test: (m, f) => /^phpinfo/i.test(m.name)
      || (m.args.length === 2 && /display_errors/.test(f.textOf(m.args[0])) && /^['"]?(?:1|on|true)/i.test(f.textOf(m.args[1]))),
    why: 'visitors can see server settings or error details.',
    fix: 'Remove it before deploying; log errors instead of displaying them.',
    bad: `<?php\nini_set('display_errors', '1');`,
    good: `<?php\nini_set('display_errors', '0');`,
  },

  // --------------------------------------------------------- JavaScript / TypeScript
  {
    id: 'JS001', title: 'Code injection', severity: 'high', cwe: 95, langs: JS,
    calls: 'eval|new\\s+Function|Function',
    test: (m, f) => firstFlow(f, m.args, { warm: 'high' }),
    why: 'a runtime value is executed as code.',
    fix: 'Use JSON.parse() for data, or a lookup table of functions for behaviour.',
    bad: 'eval(userCode);',
    good: 'const data = JSON.parse(userCode);',
  },
  {
    id: 'JS002', title: 'Cross-site scripting (DOM)', severity: 'medium', cwe: 79, langs: JS,
    statement: /\.(?:innerHTML|outerHTML)\s*\+?=(?!=)|\bdangerouslySetInnerHTML\s*=(?!=)/,
    calls: 'document\\.write(?:ln)?',
    methods: 'insertAdjacentHTML',
    test: (m, f) => firstFlow(f, /insertAdjacent/.test(m.name) ? m.args.slice(1) : m.args,
      { sanitizers: '(?:DOMPurify\\.)?sanitize\\w*|escapeHtml|encodeURIComponent', hot: 'high', warm: 'medium' }),
    why: 'a runtime value is inserted as HTML, so any script inside it runs.',
    fix: 'Use textContent, or clean the HTML with DOMPurify.sanitize() first.',
    bad: 'box.innerHTML = "<b>" + name + "</b>";',
    good: 'box.textContent = name;',
  },
  {
    id: 'JS003', title: 'Command injection', severity: 'critical', cwe: 78, langs: JS,
    calls: '(?:child_process|cp)\\.exec(?:Sync)?|exec(?:Sync)?',
    test: (m, f) => (/child_process/.test(f.text) ? flow(f, m.args[0], { warm: 'medium' }) : null),
    why: 'a shell command is built from a value that is not fixed.',
    fix: 'Use execFile() or spawn() with an argument array, without shell: true.',
    bad: "const { exec } = require('child_process');\nexec('ls ' + dir);",
    good: "const { execFile } = require('child_process');\nexecFile('ls', [dir]);",
  },
  {
    id: 'JS004', title: 'SQL injection', severity: 'critical', cwe: 89, langs: JS,
    methods: 'query|execute|raw|exec|\\$queryRawUnsafe|\\$executeRawUnsafe',
    test: (m, f) => sql(f, m.args[0], '\\w*\\.?escape(?:Id)?'),
    why: 'variables are pasted straight into an SQL query.',
    fix: "Use placeholders: db.query('... WHERE id = ?', [id]).",
    bad: 'db.query(`SELECT * FROM users WHERE id = ${req.params.id}`);',
    good: "db.query('SELECT * FROM users WHERE id = ?', [req.params.id]);",
  },
  {
    id: 'JS005', title: 'Path traversal', severity: 'high', cwe: 22, langs: JS,
    calls: '(?:fs|fsp|fs\\.promises)\\.(?:readFile|writeFile|appendFile|unlink|rm|readdir|createReadStream|createWriteStream)(?:Sync)?',
    methods: 'sendFile|download',
    test: (m, f) => flow(f, m.args[0], { sanitizers: '(?:path\\.)?basename', hot: 'high' }),
    why: 'user input chooses a file path, so "../" can reach files outside the intended folder.',
    fix: 'Use path.basename(), or resolve the path and check it still starts with your base directory.',
    bad: "fs.readFile('files/' + req.query.name, cb);",
    good: "fs.readFile('files/' + path.basename(req.query.name), cb);",
  },
  {
    id: 'JS006', title: 'SSRF or open redirect', severity: 'medium', cwe: 918, langs: JS,
    calls: 'fetch|axios(?:\\.\\w+)?|got|res\\.redirect|https?\\.get',
    test: (m, f) => flow(f, m.args[m.args.length > 1 && /redirect/.test(m.name) ? 1 : 0], { sanitizers: 'encodeURIComponent', hot: 'medium' }),
    why: 'user input decides which address is contacted or redirected to.',
    fix: 'Check the host against an allow-list, or accept only relative paths.',
    bad: 'res.redirect(req.query.next);',
    good: "res.redirect('/home');",
  },
  {
    id: 'JS007', title: 'Cross-site scripting (response)', severity: 'high', cwe: 79, langs: JS,
    calls: 'res\\.(?:send|write|end)',
    test: (m, f) => (m.args[0] && f.codeOf(m.args[0])[0] !== '{'
      ? flow(f, m.args[0], { sanitizers: '\\w*escape\\w*|JSON\\.stringify|encodeURIComponent|\\w*sanitize\\w*', hot: 'high' }) : null),
    why: 'user input is returned as HTML without escaping.',
    fix: 'Escape it, render it through a template engine that escapes by default, or use res.json().',
    bad: "res.send('<h1>' + req.query.name + '</h1>');",
    good: 'res.json({ name: req.query.name });',
  },

  // ------------------------------------------------------------- Python
  {
    id: 'PY001', title: 'Code injection', severity: 'high', cwe: 95, langs: PY,
    calls: 'eval|exec',
    test: (m, f) => flow(f, m.args[0], { warm: 'high' }),
    why: 'a runtime value is executed as Python code.',
    fix: 'Use ast.literal_eval() or json.loads() for data.',
    bad: 'eval(expr)',
    good: 'import ast\nast.literal_eval(expr)',
  },
  {
    id: 'PY002', title: 'Command injection', severity: 'critical', cwe: 78, langs: PY,
    calls: 'os\\.(?:system|popen)|subprocess\\.(?:run|call|Popen|check_output|check_call|getoutput)',
    test: (m, f) => {
      const usesShell = /^os\.|getoutput/.test(m.name) || m.args.some((a) => /^shell\s*=\s*True$/.test(f.codeOf(a)));
      return usesShell ? flow(f, m.args[0], { sanitizers: 'shlex\\.quote|quote', warm: 'medium' }) : null;
    },
    why: 'a value that is not fixed is passed to a shell.',
    fix: "Pass a list without shell=True: subprocess.run(['ls', path]).",
    bad: "subprocess.run('ls ' + path, shell=True)",
    good: "subprocess.run(['ls', path])",
  },
  {
    id: 'PY003', title: 'Unsafe deserialization', severity: 'high', cwe: 502, langs: PY,
    calls: 'c?[pP]ickle\\.loads?|marshal\\.loads?|yaml\\.load',
    test: (m, f) => {
      if (!m.name.startsWith('yaml')) return { severity: 'medium' };
      if (m.args.slice(1).some((a) => /Safe|BaseLoader/.test(f.codeOf(a)))) return null;
      return m.args.length === 1 ? replaceName(m, 'yaml.safe_load', 'Use yaml.safe_load()') : {};
    },
    why: 'loading data from an untrusted source this way can execute code.',
    fix: 'Use json.loads() or yaml.safe_load().',
    bad: 'cfg = yaml.load(data)',
    good: 'cfg = yaml.safe_load(data)',
  },
  {
    id: 'PY004', title: 'SQL injection', severity: 'critical', cwe: 89, langs: PY,
    methods: 'execute|executemany|executescript|raw',
    test: (m, f) => sql(f, m.args[0]),
    why: 'variables are pasted straight into an SQL query.',
    fix: 'Pass values as the second argument: cur.execute("... WHERE id = %s", (id,)).',
    bad: 'cur.execute(f"SELECT * FROM users WHERE id = {uid}")',
    good: 'cur.execute("SELECT * FROM users WHERE id = %s", (uid,))',
  },
  {
    id: 'PY005', title: 'Path traversal', severity: 'high', cwe: 22, langs: PY,
    calls: 'open|send_file|os\\.(?:remove|unlink|listdir)|shutil\\.\\w+',
    test: (m, f) => flow(f, m.args[0], { sanitizers: 'secure_filename|(?:os\\.path\\.)?basename', hot: 'high' }),
    why: 'user input chooses a file path, so "../" can reach files outside the intended folder.',
    fix: 'Use secure_filename() or send_from_directory().',
    bad: "open('files/' + request.args['name'])",
    good: "open('files/' + secure_filename(request.args['name']))",
  },
  {
    id: 'PY006', title: 'Debug mode enabled', severity: 'medium', cwe: 489, langs: PY,
    pattern: /\bdebug\s*=\s*True\b|^DEBUG\s*=\s*True\b/im,
    test: (m, f) => (/\.run\s*\(/.test(f.lineCode(m.start)) || m.name.startsWith('DEBUG')
      ? { edits: [{ start: m.end - 4, end: m.end, text: 'False' }], editTitle: 'Turn debug mode off' } : null),
    why: 'debug pages reveal source code, and the Flask/Werkzeug debugger can run commands.',
    fix: 'Turn it off, or read the setting from the environment.',
    bad: 'app.run(debug=True)',
    good: 'app.run(debug=False)',
  },
  {
    id: 'PY007', title: 'Server-side request forgery', severity: 'high', cwe: 918, langs: PY,
    calls: '(?:requests|httpx)\\.(?:get|post|put|delete|head|request)|(?:urllib\\.request\\.)?urlopen',
    test: (m, f) => firstFlow(f, m.args.slice(0, /\.request$/.test(m.name) ? 2 : 1), { hot: 'high' }),
    why: 'user input decides which address the server contacts, including internal ones.',
    fix: 'Check the host against an allow-list before the request.',
    bad: "requests.get(request.args['url'])",
    good: "requests.get('https://api.example.com/status')",
  },
  {
    id: 'PY008', title: 'Template injection', severity: 'high', cwe: 1336, langs: PY,
    calls: 'render_template_string',
    test: (m, f) => flow(f, f.resolve(m.args[0]), { warm: 'medium' }),
    why: 'a runtime value becomes part of the template source and can execute code.',
    fix: 'Keep the template fixed and pass values as variables.',
    bad: "render_template_string('Hi ' + name)",
    good: "render_template_string('Hi {{ name }}', name=name)",
  },

  // -------------------------------------------------------------- C / C++
  {
    id: 'C001', title: 'gets() cannot be used safely', severity: 'critical', cwe: 242, langs: C,
    calls: '(?:std::)?gets',
    test: (m, f) => {
      if (m.args.length !== 1) return null;
      const buf = f.codeOf(m.args[0]);
      return f.isLocalCharArray(buf, m.start)
        ? { edits: [{ start: m.start, end: m.end, text: `fgets(${buf}, sizeof(${buf}), stdin)` }], editTitle: 'Use fgets() (note: keeps the newline)' }
        : {};
    },
    why: 'it has no length limit, so long input always overflows the buffer.',
    fix: 'Use fgets(buf, sizeof(buf), stdin).',
    bad: 'void f(void) {\n  char buf[32];\n  gets(buf);\n}',
    good: 'void f(void) {\n  char buf[32];\n  fgets(buf, sizeof(buf), stdin);\n}',
  },
  {
    id: 'C002', title: 'Unbounded string copy', severity: 'high', cwe: 120, langs: C,
    calls: '(?:std::)?(?:strcpy|strcat|sprintf|vsprintf|stpcpy)',
    test: (m, f) => {
      if (m.args.length < 2) return null;
      const dest = f.textOf(m.args[0]);
      const second = f.textOf(m.args[1]);
      const printf = /printf$/.test(m.name);
      const literal = /^"/.test(second);
      const result = {};
      // A fixed source, or a format with only numbers, has a known maximum size.
      if (literal && (!printf || !/%[-+ #\d.*]*(?:l*s|\[)/.test(second))) result.severity = 'low';
      if (!printf && !f.isDynamic(m.args[1])) result.severity = 'low';
      if (f.isLocalCharArray(dest, m.start)) {
        if (/^(?:std::)?sprintf$/.test(m.name)) {
          result.edits = [
            { start: m.start, end: m.nameEnd, text: 'snprintf' },
            { start: m.args[0].end, end: m.args[0].end, text: `, sizeof(${dest})` },
          ];
          result.editTitle = 'Use snprintf() with the buffer size';
        } else if (/^(?:std::)?strcpy$/.test(m.name)) {
          const statement = /[;{}]\s*$/.test(f.code.slice(Math.max(0, m.start - 200), m.start));
          if (statement) {
            result.edits = [{ start: m.start, end: m.end, text: `snprintf(${dest}, sizeof(${dest}), "%s", ${second})` }];
            result.editTitle = 'Use snprintf() with the buffer size';
          }
        }
      }
      return result;
    },
    why: 'nothing limits how much is written, so a long value overflows the destination.',
    fix: 'Use snprintf(dst, sizeof(dst), ...) or strlcpy(), and check for truncation.',
    bad: 'void f(const char *s) {\n  char buf[16];\n  strcpy(buf, s);\n}',
    good: 'void f(const char *s) {\n  char buf[16];\n  snprintf(buf, sizeof(buf), "%s", s);\n}',
  },
  {
    id: 'C003', title: 'Format string is not a constant', severity: 'high', cwe: 134, langs: C,
    calls: '(?:std::)?(?:printf|fprintf|sprintf|snprintf|syslog)',
    test: (m, f) => {
      const index = /snprintf$/.test(m.name) ? 2 : /^(?:std::)?printf$/.test(m.name) ? 0 : 1;
      const arg = m.args[index];
      // With further arguments the format is normally a chosen constant.
      if (!arg || m.args.length > index + 1) return null;
      const code = f.codeOf(arg);
      if (/"|__VA_ARGS__/.test(code) || !f.isDynamic(arg)) return null;
      return { edits: [{ start: arg.start, end: arg.start, text: '"%s", ' }], editTitle: 'Print it with "%s"' };
    },
    why: 'if the text contains % sequences, printf reads or writes memory it should not.',
    fix: 'Pass a fixed format: printf("%s", text).',
    bad: 'void f(char *msg) { printf(msg); }',
    good: 'void f(char *msg) { printf("%s", msg); }',
  },
  {
    id: 'C004', title: 'scanf %s without a width', severity: 'high', cwe: 120, langs: C,
    calls: '(?:std::)?(?:scanf|fscanf|sscanf)',
    test: (m, f) => m.args.some((a) => /^"/.test(f.textOf(a)) && /%l?(?:s|\[)/.test(f.textOf(a).replace(/%%/g, ''))),
    why: 'the input length is not limited, so it can overflow the buffer.',
    fix: 'Give the maximum length, e.g. "%31s" for char buf[32].',
    bad: 'void f(void) { char b[32]; scanf("%s", b); }',
    good: 'void f(void) { char b[32]; scanf("%31s", b); }',
  },
  {
    id: 'C005', title: 'Command injection', severity: 'critical', cwe: 78, langs: C,
    calls: '(?:std::)?(?:system|popen)',
    test: (m, f) => flow(f, m.args[0], { warm: 'medium' }),
    why: 'a value that is not fixed is passed to a shell.',
    fix: 'Use execve() or posix_spawn() with an argument array.',
    bad: 'void f(char *cmd) { system(cmd); }',
    good: 'void f(void) { system("clear"); }',
  },
  {
    id: 'C006', title: 'Integer overflow in allocation size', severity: 'medium', cwe: 190, langs: C,
    calls: '(?:std::)?(?:malloc|alloca)',
    test: (m, f) => {
      if (m.args.length !== 1) return null;
      if (/\bsizeof\s*\(\s*(?:unsigned\s+)?(?:char|u?int8_t)\s*\)/.test(f.codeOf(m.args[0]))) return null;
      const code = f.codeOf(m.args[0]).replace(/\bsizeof\s*(?:\([^()]*\)|\w+)/g, '1');
      const factor = /\s*\*\s*/;
      if (!/[\w)\]]\s*\*\s*[\w(]/.test(code) || /^\(\s*\w+\s*\*\s*\)/.test(code)) return null;
      const dynamic = code.split(factor).filter((p) => /[a-z]/.test(p));
      return dynamic.length ? {} : null;
    },
    why: 'if the multiplication wraps around, the buffer is smaller than the code expects.',
    fix: 'Use calloc(n, size), which checks this, or check n against SIZE_MAX / size first.',
    bad: 'int *f(size_t n) { return malloc(n * sizeof(int)); }',
    good: 'int *f(size_t n) { return calloc(n, sizeof(int)); }',
  },
  {
    id: 'C007', title: 'Copy length taken from the source', severity: 'medium', cwe: 806, langs: C,
    calls: '(?:std::)?(?:strncpy|strncat)',
    test: (m, f) => {
      if (m.args.length !== 3) return null;
      const [dst, src, len] = m.args.map((a) => f.codeOf(a).replace(/\s+/g, ''));
      return len.startsWith(`strlen(${src})`) || (/strncat$/.test(m.name) && len === `sizeof(${dst})`);
    },
    why: 'the limit does not reflect the free space in the destination, so it does not prevent an overflow.',
    fix: 'Base the limit on the destination, leaving room for the terminator.',
    bad: 'void f(char *d, char *s) { strncpy(d, s, strlen(s)); }',
    good: 'void f(char *s) { char d[8]; strncpy(d, s, sizeof(d) - 1); }',
  },
  {
    id: 'C008', title: 'realloc() overwrites its own pointer', severity: 'low', cwe: 401, langs: C,
    pattern: /(?<![\w.>])(\w+(?:(?:->|\.)\w+)*)\s*=\s*(?:\([^()]*\)\s*)?realloc\s*\(\s*\1\s*,/,
    why: 'if realloc() fails it returns NULL and the original memory is lost.',
    fix: 'Store the result in a temporary pointer and check it before assigning.',
    bad: 'void f(char *p) { p = realloc(p, 10); }',
    good: 'void f(char *p) { char *t = realloc(p, 10); if (t) p = t; }',
  },
  {
    id: 'C009', title: 'Possible use after free', severity: 'high', cwe: 416, langs: C,
    pattern: /(?<=[;{}]\s*)\bfree\s*\(\s*(\w+(?:(?:->|\.)\w+)*)\s*\)\s*;/,
    test: (m, f) => {
      // Only follows straight-line code: stops at a block end, label or #directive.
      const rest = f.code.slice(m.end, m.end + 1500).split(/[}#]|\bcase\b|\bdefault\b|^\s*\w+\s*:/m)[0];
      const name = m.match[1].replace(/\./g, '\\.');
      const use = new RegExp(`(?<![\\w.>])${name}(?!\\w)`).exec(rest);
      if (!use) return null;
      if (/\b(?:return|goto|break|continue|exit)\b[^;]*;/.test(rest.slice(0, use.index))) return null;
      const after = rest.slice(use.index + use[0].length);
      if (/^\s*=(?!=)/.test(after)) { // it is given a new value, which may still be read from the freed memory: n = n->next
        const value = /^[^;]*/.exec(after)[0];
        const read = new RegExp(`(?<![\\w.>])${name}\\s*(?:->|\\[)`).exec(value);
        if (!read) return null;
        const from = m.end + use.index + use[0].length + read.index;
        return { start: from, end: from + m.match[1].length };
      }
      if ( /(?:&|sizeof\s*\(?)\s*$/.test(rest.slice(0, use.index))) return null;
      const start = m.end + use.index;
      return { start, end: start + use[0].length };
    },
    why: 'the pointer is used again after it was passed to free().',
    fix: 'Move the free() after the last use, and set the pointer to NULL.',
    bad: 'void f(char *p) { free(p); puts(p); }',
    good: 'void f(char *p) { puts(p); free(p); p = NULL; }',
  },
  {
    id: 'C010', title: 'Insecure temporary file', severity: 'medium', cwe: 377, langs: [...C, ...PY],
    calls: '(?:std::)?(?:mktemp|tmpnam|tempnam)|tempfile\\.mktemp',
    why: 'another program can create the file between choosing the name and opening it.',
    fix: 'Use mkstemp() in C, or tempfile.NamedTemporaryFile() in Python.',
    bad: 'void f(char *t) { mktemp(t); }',
    good: 'void f(char *t) { mkstemp(t); }',
  },

  // --------------------------------------------------------- Several languages
  {
    id: 'GEN001', title: 'Hard-coded secret', severity: 'high', cwe: 798, redact: true,
    langs: [...PHP, ...JS, ...PY, ...C, 'config'], view: 'text',
    pattern: /\b[\w-]{0,40}(?:passw(?:or)?d|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)[\w-]{0,40}["']?\]?\s{0,20}(?:=>|=|:|,)\s{0,20}(["'])([^"'\s]{8,200})\1/i,
    test: (m) => {
      const value = m.match[2];
      if (!/\d|[!@#^&*]/.test(value) || !/[a-z]/i.test(value)) return null;
      if (/^(?:https?:|\/|\.|\$|%|<|\{|#)|\$\{|\{\{|your|example|placeholder|xxx|\*\*\*|process\.env|sha\d+-|^(?:argon2|bcrypt|scrypt|pbkdf2|hmac|sha\d|md5|aes)[\w-]*$/i.test(value)) return null;
      return {};
    },
    why: 'anyone who can read the code can read this credential, and it stays in the Git history.',
    fix: 'Load it from an environment variable or secret manager, and replace the exposed value.',
    bad: `<?php\n$db_password = 'Tr0ub4dor&3';`,
    good: `<?php\n$db_password = getenv('DB_PASSWORD');`,
  },
  {
    id: 'GEN002', title: 'Credential or private key in file', severity: 'critical', cwe: 798, redact: true,
    langs: [...PHP, ...JS, ...PY, ...C, 'config'], view: 'text',
    pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36}\b|\bgithub_pat_\w{60,90}\b|\bsk_live_[A-Za-z0-9]{20,99}\b|\bxox[abprs]-[\w-]{20,200}\b|\bAIza[\w-]{35}\b|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----(?=\s|\\n)/,
    test: (m) => !/EXAMPLE/.test(m.name),
    why: 'this has the format of a real access key or private key.',
    fix: 'Revoke it now, then load the new one from outside the code.',
    bad: `const id = "AKIA${'Q'.repeat(16)}";`,
    good: 'const id = process.env.AWS_KEY;',
  },
  {
    id: 'GEN003', title: 'TLS certificate check disabled', severity: 'high', cwe: 295,
    langs: [...PHP, ...JS, ...PY],
    pattern: /CURLOPT_SSL_VERIFY(?:PEER|HOST)\s*(?:,|=>)\s*(?:false|0)\b|\bverify\s*=\s*False\b|\brejectUnauthorized\s*:\s*false\b|\bssl\._create_unverified_context\b/i,
    test: (m) => {
      const value = /(false|0)$/i.exec(m.name);
      if (!value) return {};
      const text = /VERIFYHOST/i.test(m.name) ? '2' : /^verify/.test(m.name) ? 'True' : 'true';
      return { edits: [{ start: m.end - value[1].length, end: m.end, text }], editTitle: 'Turn certificate checking back on' };
    },
    why: 'anyone on the network can impersonate the server and read or change the traffic.',
    fix: 'Keep verification on, and add the right CA certificate if one is missing.',
    bad: `<?php\ncurl_setopt($ch, CURLOPT_SSL_VERIFYPEER, false);`,
    good: `<?php\ncurl_setopt($ch, CURLOPT_SSL_VERIFYPEER, true);`,
  },
  {
    id: 'GEN004', title: 'Weak hash', severity: 'low', cwe: 328, langs: [...PHP, ...JS, ...PY],
    calls: 'md5|sha1|hashlib\\.(?:md5|sha1)|(?:crypto\\.)?createHash',
    test: (m, f) => {
      if (!m.args.length) return null;
      if (/createHash$/.test(m.name) && !/^['"](?:md5|sha1)['"]$/i.test(f.textOf(m.args[0]))) return null;
      if (/passw|pwd/i.test(f.lineCode(m.start))) {
        return { severity: 'high', why: 'MD5 and SHA-1 are far too fast for passwords; leaked hashes can be cracked quickly.' };
      }
      return {};
    },
    why: 'MD5 and SHA-1 are broken for security use. (Fine for cache keys or checksums.)',
    fix: 'Use password_hash(), bcrypt or Argon2 for passwords, and SHA-256 elsewhere.',
    bad: `<?php\n$stored = md5($password);`,
    good: `<?php\n$stored = password_hash($password, PASSWORD_DEFAULT);`,
  },
  {
    id: 'GEN005', title: 'Predictable random value', severity: 'high', cwe: 338, langs: [...PHP, ...JS, ...PY],
    calls: 'rand|mt_rand|uniqid|lcg_value|Math\\.random|random\\.(?:random|randint|choice|choices|randrange)',
    test: (m, f) => {
      if (!SECURITY_NAME.test(f.lineCode(m.start))) return null;
      return f.lang === 'php' && /rand$/i.test(m.name) && m.args.length === 2
        ? replaceName(m, 'random_int', 'Use random_int()') : {};
    },
    why: 'this generator can be predicted, so it must not produce tokens, passwords or keys.',
    fix: 'Use random_bytes()/random_int() in PHP, crypto.randomBytes() in Node, or the secrets module in Python.',
    bad: `<?php\n$token = mt_rand(1000, 9999);`,
    good: `<?php\n$token = random_int(1000, 9999);`,
  },
  {
    id: 'GEN006', title: 'Weak encryption', severity: 'high', cwe: 327, langs: [...PHP, ...JS, ...PY], view: 'text',
    pattern: /["'](?:aes-(?:128|192|256)-ecb|des-[\w-]{2,20}|rc4|bf-ecb)["']|\bAES\.MODE_ECB\b|\b(?:ARC4|DES)\.new\b/i,
    why: 'ECB mode shows patterns in the data, and DES and RC4 can be broken.',
    fix: "Use 'aes-256-gcm' with a new random nonce for each message.",
    bad: `<?php\nopenssl_encrypt($d, 'aes-256-ecb', $k);`,
    good: `<?php\nopenssl_encrypt($d, 'aes-256-gcm', $k, 0, $iv, $tag);`,
  },
  {
    id: 'GEN007', title: 'Error silently ignored', severity: 'low', cwe: 390, langs: [...PHP, ...JS, ...PY],
    pattern: /\bcatch\s*(?:\([^()]{0,200}\)\s*)?\{\s*\}|^[ \t]*except(?:[ \t]+(?:Base)?Exception)?[ \t]*:\s*pass\b/m,
    test: (m, f) => {
      // A comment inside the block counts as an explanation.
      if (f.src.slice(m.start, m.end) !== f.code.slice(m.start, m.end)) return null;
      return { start: m.start + /^\s*/.exec(m.name)[0].length };
    },
    why: 'failures, including security ones, disappear without a trace.',
    fix: 'Handle or log the error, or add a comment saying why it is safe to ignore.',
    bad: 'try { save(); } catch (e) {}',
    good: 'try { save(); } catch (e) { log(e); }',
  },
];

/** What `when` says (see rules-more.js), as a test. */
function testOf(when) {
  const text = (where, m, f) => (where === 'call' ? f.text.slice(m.start, m.end) : m.args[where] ? f.textOf(m.args[where]) : '');
  return (m, f) => {
    if (when.file && !when.file.test(f.src)) return null;
    if (when.without && when.without.test(f.src)) return null;
    if (when.line && !when.line.test(f.lineCode(m.start))) return null;
    if (when.maxArgs !== undefined && m.args.length > when.maxArgs) return null;
    if (when.explained && f.src.slice(m.start, m.end) !== f.code.slice(m.start, m.end)) return null;
    if ((when.has || []).some(([where, re]) => !re.test(text(where, m, f)))) return null;
    if ((when.lacks || []).some(([where, re]) => re.test(text(where, m, f)))) return null;
    if (when.arg === undefined) return {};
    const args = when.arg === 'all' ? m.args : [].concat(when.arg).map((i) => m.args[i]).filter(Boolean);
    return firstFlow(f, args, { sanitizers: when.safe, hot: when.hot, warm: when.warm });
  };
}
for (const rule of require('./rules-more')) RULES.push(rule.when ? { ...rule, test: testOf(rule.when) } : rule);

// More examples for each rule, shown and tested like `bad` and `good`.
const EXAMPLES = require('./examples.json');
for (const rule of RULES) rule.more = EXAMPLES[rule.id] || [];

module.exports = { RULES };
