// Lightweight syntax tokenizer for Gruvbox Cockpit diff viewer.
// Produces per-line spans [{ s, e, k }] cached once per diff model.

const EXT_LANG = {
  js: "js", mjs: "js", cjs: "js", jsx: "js",
  ts: "ts", mts: "ts", cts: "ts", tsx: "ts",
  java: "java", kt: "java", kts: "java", scala: "java", groovy: "java", gradle: "java",
  py: "py", pyi: "py",
  go: "go",
  rs: "rust",
  c: "c", h: "c", cc: "c", cpp: "c", cxx: "c", hpp: "c", cs: "c", swift: "c",
  rb: "rb",
  json: "json", jsonc: "json",
  yml: "yaml", yaml: "yaml",
  toml: "toml", ini: "toml", properties: "toml", conf: "toml", cfg: "toml", env: "toml",
  sh: "sh", bash: "sh", zsh: "sh", fish: "sh",
  sql: "sql",
  html: "xml", htm: "xml", xml: "xml", svg: "xml", plist: "xml",
  css: "css", scss: "css", sass: "css", less: "css",
  md: "md", mdx: "md", markdown: "md",
  tf: "hcl", tfvars: "hcl", hcl: "hcl",
  graphql: "gql", gql: "gql",
};

const NAME_LANG = {
  dockerfile: "sh",
  makefile: "sh",
  ".zshrc": "sh",
  ".zprofile": "sh",
  ".zshenv": "sh",
  ".bashrc": "sh",
  ".bash_profile": "sh",
  ".profile": "sh",
  ".gitignore": "sh",
  "cargo.toml": "toml",
  "pom.xml": "xml",
  "build.gradle": "java",
};

export function langFromPath(path) {
  if (!path) return null;
  const base = path.split("/").pop().toLowerCase();
  if (NAME_LANG[base]) return NAME_LANG[base];
  if (base.startsWith("dockerfile.")) return "sh";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return null;
  return EXT_LANG[base.slice(dot + 1)] ?? null;
}

const KEYWORDS = {
  js: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
    "default", "delete", "do", "else", "export", "extends", "finally", "for", "from",
    "function", "if", "import", "in", "instanceof", "let", "new", "of", "return", "static",
    "super", "switch", "this", "throw", "try", "typeof", "var", "void", "while", "with", "yield",
  ]),
  ts: new Set([
    "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
    "declare", "default", "delete", "do", "else", "enum", "export", "extends", "finally", "for",
    "from", "function", "if", "implements", "import", "in", "infer", "instanceof", "interface",
    "is", "keyof", "let", "module", "namespace", "new", "of", "override", "private", "protected",
    "public", "readonly", "return", "satisfies", "static", "super", "switch", "this", "throw",
    "try", "type", "typeof", "var", "void", "while", "yield",
  ]),
  java: new Set([
    "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
    "continue", "data", "default", "do", "double", "else", "enum", "extends", "final", "finally",
    "float", "for", "fun", "if", "implements", "import", "in", "instanceof", "int", "interface",
    "internal", "is", "lateinit", "long", "native", "new", "object", "open", "override", "package",
    "private", "protected", "public", "record", "return", "sealed", "short", "static", "super",
    "suspend", "switch", "synchronized", "this", "throw", "throws", "transient", "try", "val",
    "var", "void", "volatile", "when", "while", "yield",
  ]),
  py: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif",
    "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda",
    "match", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
  ]),
  go: new Set([
    "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for",
    "func", "go", "goto", "if", "import", "interface", "map", "package", "range", "return",
    "select", "struct", "switch", "type", "var",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern",
    "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref",
    "return", "self", "Self", "static", "struct", "super", "trait", "type", "unsafe", "use",
    "where", "while",
  ]),
  c: new Set([
    "auto", "break", "case", "catch", "class", "const", "constexpr", "continue", "default",
    "delete", "do", "else", "enum", "explicit", "extern", "final", "for", "func", "goto", "guard",
    "if", "import", "in", "inline", "let", "namespace", "new", "operator", "override", "private",
    "protected", "public", "return", "sizeof", "static", "struct", "switch", "template", "this",
    "throw", "try", "typedef", "typename", "union", "using", "var", "virtual", "void", "volatile",
    "while",
  ]),
  rb: new Set([
    "alias", "and", "begin", "break", "case", "class", "def", "do", "else", "elsif", "end",
    "ensure", "for", "if", "in", "module", "next", "not", "or", "redo", "rescue", "retry",
    "return", "self", "super", "then", "unless", "until", "when", "while", "yield",
  ]),
  sh: new Set([
    "alias", "builtin", "case", "do", "done", "elif", "else", "esac", "eval", "exec", "exit",
    "export", "fi", "for", "function", "if", "in", "local", "readonly", "return", "set", "shift",
    "source", "then", "typeset", "unset", "until", "while",
    "FROM", "RUN", "CMD", "COPY", "ADD", "ENV", "ARG", "WORKDIR", "EXPOSE", "ENTRYPOINT", "USER", "LABEL",
  ]),
  sql: new Set([
    "select", "from", "where", "and", "or", "not", "in", "is", "as", "join", "left", "right",
    "inner", "outer", "full", "on", "group", "by", "order", "asc", "desc", "limit", "offset",
    "insert", "into", "values", "update", "set", "delete", "create", "alter", "drop", "table",
    "index", "view", "having", "union", "all", "distinct", "case", "when", "then", "else", "end",
    "coalesce", "with", "returning", "primary", "key", "foreign", "references", "constraint",
  ]),
  hcl: new Set([
    "resource", "data", "variable", "output", "locals", "module", "provider", "terraform",
    "for_each", "count", "depends_on", "lifecycle", "dynamic", "for", "in", "if",
  ]),
  gql: new Set([
    "type", "input", "interface", "enum", "union", "scalar", "query", "mutation", "subscription",
    "fragment", "on", "implements", "extend", "schema", "directive",
  ]),
};

const CONSTANTS = new Set([
  "true", "false", "null", "undefined", "NaN", "Infinity",
  "True", "False", "None", "nil", "NULL", "TRUE", "FALSE",
]);

const BUILTIN_TYPES = new Set([
  "string", "number", "boolean", "any", "unknown", "never", "object", "symbol", "bigint",
  "i8", "i16", "i32", "i64", "i128", "isize", "u8", "u16", "u32", "u64", "u128", "usize", "f32", "f64", "bool", "str",
  "int", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64", "float32", "float64", "byte", "rune", "error",
  "char", "short", "long", "float", "double", "void",
]);

// Gruvbox Dark Hard syntax colors
export function tokenColor(kind, t) {
  switch (kind) {
    case "kw": return "#fb4934";   // bright red
    case "type": return "#fabd2f"; // bright yellow
    case "str": return "#b8bb26";  // bright green
    case "num": return "#d3869b";  // bright purple
    case "fn": return "#8ec07c";   // bright aqua
    case "prop": return "#83a598"; // bright blue
    case "cmt": return "#928374";  // gruvbox gray
    default: return null;
  }
}

const MAX_TOK_LEN = 600;

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdent(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}

function isDigit(ch) {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function readString(line, i, quote) {
  const n = line.length;
  let j = i + 1;
  while (j < n) {
    const c = line[j];
    if (c === "\\") { j += 2; continue; }
    if (c === quote) return j + 1;
    j++;
  }
  return n;
}

// Tokenize one line. Returns { tokens: [{s,e,k}] | null, inBlock: boolean }.
export function tokenizeLine(line, lang, inBlock = false) {
  if (!lang || !line || line.length > MAX_TOK_LEN) {
    return { tokens: null, inBlock };
  }

  const n = line.length;
  const out = [];
  const push = (s, e, k) => {
    if (e > s && k) out.push({ s, e, k });
  };

  // Markdown
  if (lang === "md") {
    const trimmed = line.trimStart();
    if (/^#{1,6}\s/.test(trimmed)) {
      push(0, n, "prop");
      return { tokens: out, inBlock: false };
    }
    if (trimmed.startsWith("```")) {
      push(0, n, "cmt");
      return { tokens: out, inBlock: !inBlock };
    }
    if (inBlock) {
      push(0, n, "str");
      return { tokens: out, inBlock: true };
    }
    if (trimmed.startsWith(">")) {
      push(0, n, "cmt");
      return { tokens: out, inBlock: false };
    }
    // Inline code spans `...` and bold **...**
    let i = 0;
    while (i < n) {
      if (line[i] === "`") {
        const end = line.indexOf("`", i + 1);
        if (end > i) { push(i, end + 1, "str"); i = end + 1; continue; }
      }
      if (line[i] === "*" && line[i + 1] === "*") {
        const end = line.indexOf("**", i + 2);
        if (end > i) { push(i, end + 2, "type"); i = end + 2; continue; }
      }
      i++;
    }
    return { tokens: out.length ? out : null, inBlock: false };
  }

  // XML / HTML / SVG
  if (lang === "xml") {
    let i = 0;
    if (inBlock) {
      const end = line.indexOf("-->");
      if (end < 0) { push(0, n, "cmt"); return { tokens: out, inBlock: true }; }
      push(0, end + 3, "cmt");
      i = end + 3;
      inBlock = false;
    }
    while (i < n) {
      if (line.startsWith("<!--", i)) {
        const end = line.indexOf("-->", i + 4);
        if (end < 0) { push(i, n, "cmt"); return { tokens: out, inBlock: true }; }
        push(i, end + 3, "cmt");
        i = end + 3;
        continue;
      }
      if (line[i] === "<") {
        let j = i + 1;
        if (line[j] === "/" || line[j] === "?" || line[j] === "!") j++;
        const nameStart = j;
        while (j < n && /[A-Za-z0-9:_-]/.test(line[j])) j++;
        if (j > nameStart) push(nameStart, j, "kw");
        while (j < n && line[j] !== ">") {
          if (line[j] === '"' || line[j] === "'") {
            const se = readString(line, j, line[j]);
            push(j, se, "str");
            j = se;
          } else if (/[A-Za-z_:]/.test(line[j])) {
            const as = j;
            while (j < n && /[A-Za-z0-9:_.-]/.test(line[j])) j++;
            push(as, j, "prop");
          } else {
            j++;
          }
        }
        i = j < n ? j + 1 : n;
        continue;
      }
      i++;
    }
    return { tokens: out.length ? out : null, inBlock };
  }

  // JSON
  if (lang === "json") {
    let i = 0;
    while (i < n) {
      const c = line[i];
      if (c === "/" && line[i + 1] === "/") { push(i, n, "cmt"); break; }
      if (c === '"') {
        const e = readString(line, i, '"');
        let k = e;
        while (k < n && (line[k] === " " || line[k] === "\t")) k++;
        push(i, e, line[k] === ":" ? "prop" : "str");
        i = e;
        continue;
      }
      if (isDigit(c) || (c === "-" && i + 1 < n && isDigit(line[i + 1]))) {
        let j = i + 1;
        while (j < n && /[0-9.eE+-]/.test(line[j])) j++;
        push(i, j, "num");
        i = j;
        continue;
      }
      if (isIdentStart(c)) {
        let j = i + 1;
        while (j < n && isIdent(line[j])) j++;
        const w = line.slice(i, j);
        if (CONSTANTS.has(w)) push(i, j, "num");
        i = j;
        continue;
      }
      i++;
    }
    return { tokens: out.length ? out : null, inBlock: false };
  }

  // YAML / TOML / Properties
  if (lang === "yaml" || lang === "toml") {
    const trimmed = line.trimStart();
    const lead = n - trimmed.length;
    if (trimmed.startsWith("#") || (lang === "toml" && trimmed.startsWith(";"))) {
      push(lead, n, "cmt");
      return { tokens: out, inBlock: false };
    }
    if (lang === "toml" && trimmed.startsWith("[")) {
      push(lead, n, "type");
      return { tokens: out, inBlock: false };
    }
    const sepRe = lang === "yaml" ? /^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*:)(\s*)/ : /^(\s*)([A-Za-z0-9_.-]+)(\s*=)(\s*)/;
    const m = sepRe.exec(line);
    let i = 0;
    if (m) {
      const ks = m[1].length;
      const ke = ks + m[2].length;
      push(ks, ke, "prop");
      i = m[0].length;
    }
    while (i < n) {
      const c = line[i];
      if (c === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
        push(i, n, "cmt");
        break;
      }
      if (c === '"' || c === "'") {
        const e = readString(line, i, c);
        push(i, e, "str");
        i = e;
        continue;
      }
      if (isDigit(c) && (i === 0 || !isIdent(line[i - 1]))) {
        let j = i;
        while (j < n && /[0-9._eE+-]/.test(line[j])) j++;
        push(i, j, "num");
        i = j;
        continue;
      }
      if (isIdentStart(c)) {
        let j = i + 1;
        while (j < n && isIdent(line[j])) j++;
        const w = line.slice(i, j);
        if (CONSTANTS.has(w)) push(i, j, "num");
        i = j;
        continue;
      }
      i++;
    }
    return { tokens: out.length ? out : null, inBlock: false };
  }

  // CSS / SCSS
  if (lang === "css") {
    let i = 0;
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end < 0) { push(0, n, "cmt"); return { tokens: out, inBlock: true }; }
      push(0, end + 2, "cmt");
      i = end + 2;
      inBlock = false;
    }
    while (i < n) {
      const c = line[i];
      if (c === "/" && line[i + 1] === "*") {
        const end = line.indexOf("*/", i + 2);
        if (end < 0) { push(i, n, "cmt"); return { tokens: out, inBlock: true }; }
        push(i, end + 2, "cmt");
        i = end + 2;
        continue;
      }
      if (c === "/" && line[i + 1] === "/") { push(i, n, "cmt"); break; }
      if (c === '"' || c === "'") {
        const e = readString(line, i, c);
        push(i, e, "str");
        i = e;
        continue;
      }
      if (c === "#") {
        let j = i + 1;
        while (j < n && /[0-9a-fA-F]/.test(line[j])) j++;
        if (j > i + 1) { push(i, j, "num"); i = j; continue; }
      }
      if (c === "@") {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_-]/.test(line[j])) j++;
        push(i, j, "kw");
        i = j;
        continue;
      }
      if (isDigit(c)) {
        let j = i + 1;
        while (j < n && /[0-9.a-zA-Z%]/.test(line[j])) j++;
        push(i, j, "num");
        i = j;
        continue;
      }
      if (/[A-Za-z_-]/.test(c)) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_-]/.test(line[j])) j++;
        let k = j;
        while (k < n && line[k] === " ") k++;
        if (line[k] === ":" && line[k + 1] !== ":") push(i, j, "prop");
        else if (line[k] === "(") push(i, j, "fn");
        i = j;
        continue;
      }
      i++;
    }
    return { tokens: out.length ? out : null, inBlock };
  }

  // General programming languages (JS, TS, Java, Python, Go, Rust, C, Ruby, Shell, SQL, HCL, GraphQL)
  const hasSlashCmt = lang !== "py" && lang !== "rb" && lang !== "sh" && lang !== "sql" && lang !== "gql";
  const hasHashCmt = lang === "py" || lang === "rb" || lang === "sh" || lang === "hcl" || lang === "gql";
  const hasDashCmt = lang === "sql";
  const hasBlockCmt = hasSlashCmt || lang === "sql";
  const kwSet = KEYWORDS[lang] ?? KEYWORDS.js;
  const caseInsensitiveKw = lang === "sql";

  let i = 0;
  if (inBlock && hasBlockCmt) {
    const end = line.indexOf("*/");
    if (end < 0) {
      push(0, n, "cmt");
      return { tokens: out, inBlock: true };
    }
    push(0, end + 2, "cmt");
    i = end + 2;
    inBlock = false;
  }

  while (i < n) {
    const c = line[i];

    // Comments
    if (hasSlashCmt && c === "/" && line[i + 1] === "/") {
      push(i, n, "cmt");
      break;
    }
    if (hasBlockCmt && c === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) {
        push(i, n, "cmt");
        return { tokens: out, inBlock: true };
      }
      push(i, end + 2, "cmt");
      i = end + 2;
      continue;
    }
    if (hasHashCmt && c === "#") {
      push(i, n, "cmt");
      break;
    }
    if (hasDashCmt && c === "-" && line[i + 1] === "-") {
      push(i, n, "cmt");
      break;
    }

    // Annotations / decorators (@Override, @Component, @decorator)
    if (c === "@" && (lang === "java" || lang === "ts" || lang === "js" || lang === "py" || lang === "gql") && i + 1 < n && isIdentStart(line[i + 1])) {
      let j = i + 2;
      while (j < n && isIdent(line[j])) j++;
      push(i, j, "type");
      i = j;
      continue;
    }

    // Shell variables ($FOO, ${BAR})
    if (lang === "sh" && c === "$") {
      let j = i + 1;
      if (line[j] === "{") {
        const close = line.indexOf("}", j + 1);
        j = close > j ? close + 1 : n;
      } else {
        while (j < n && /[A-Za-z0-9_?@#*-]/.test(line[j])) j++;
      }
      if (j > i + 1) {
        push(i, j, "prop");
        i = j;
        continue;
      }
    }

    // Strings (single, double, backtick)
    if (c === '"' || c === "'" || (c === "`" && (lang === "js" || lang === "ts" || lang === "go" || lang === "sh"))) {
      // Rust lifetimes like 'a shouldn't swallow the whole line
      if (lang === "rust" && c === "'" && i + 1 < n && isIdentStart(line[i + 1]) && line[i + 2] !== "'") {
        let j = i + 2;
        while (j < n && isIdent(line[j])) j++;
        push(i, j, "type");
        i = j;
        continue;
      }
      const e = readString(line, i, c);
      push(i, e, "str");
      i = e;
      continue;
    }

    // Numbers
    if (isDigit(c) && (i === 0 || !isIdent(line[i - 1]))) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObB._eE]/.test(line[j])) j++;
      push(i, j, "num");
      i = j;
      continue;
    }

    // Identifiers, keywords, types, functions
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < n && isIdent(line[j])) j++;
      const word = line.slice(i, j);
      const lookup = caseInsensitiveKw ? word.toLowerCase() : word;
      if (kwSet.has(lookup)) {
        push(i, j, "kw");
      } else if (CONSTANTS.has(word)) {
        push(i, j, "num");
      } else if (BUILTIN_TYPES.has(word)) {
        push(i, j, "type");
      } else if (line[j] === "(") {
        push(i, j, "fn");
      } else if (word.length > 1 && word[0] >= "A" && word[0] <= "Z" && /[a-z]/.test(word)) {
        push(i, j, "type");
      }
      i = j;
      continue;
    }

    i++;
  }

  return { tokens: out.length ? out : null, inBlock };
}
