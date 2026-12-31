// Lets nearley's parser leave out what the next token rules out. It follows every rule
// that could apply at a token, nearly all of which fail at the next one. A state that is
// dropped here has a next symbol that cannot begin with that token, so it is in no
// result, and the token where a parse fails stays the same.

const starts = new WeakMap(); // the grammar's, by the grammar

// told is what tells a terminal symbol: the type of its token or, of a parenthesis, the
// text. A symbol that is told by something else can be any token.
const told = (symbol) => symbol.type ?? (symbol.literal === undefined ? "*" : `"${symbol.literal}`);

// firsts finds what each nonterminal can begin with, and the ones that can be empty.
function firsts(grammar) {
  let known = starts.get(grammar);
  if (known) return known;
  known = { empty: new Set(), types: new Map() };
  starts.set(grammar, known);
  for (const rule of grammar.rules) if (!known.types.has(rule.name)) known.types.set(rule.name, new Set());
  for (let changed = true; changed; ) {
    changed = false;
    for (const rule of grammar.rules) {
      const types = known.types.get(rule.name);
      const before = types.size;
      let at = 0;
      for (; at < rule.symbols.length; at++) {
        const symbol = rule.symbols[at];
        if (typeof symbol !== "string") {
          types.add(told(symbol));
          break;
        }
        for (const type of known.types.get(symbol)) types.add(type);
        if (!known.empty.has(symbol)) break;
      }
      if (at === rule.symbols.length && !known.empty.has(rule.name)) {
        known.empty.add(rule.name);
        changed = true;
      }
      changed ||= types.size !== before;
    }
  }
  return known;
}

/** Whether what is left of a rule from dot on can go on with a token. */
export function canFollow(grammar, rule, dot, token) {
  if (token === undefined) return true;
  // Each place in a rule is asked about once for each kind of token.
  const type = brackets.has(token.text) ? token.type + token.text : token.type;
  const memo = (rule.follows ??= rule.symbols.map(() => new Map()));
  if (dot >= memo.length) return true;
  let answer = memo[dot].get(type);
  if (answer === undefined) memo[dot].set(type, (answer = follows(firsts(grammar), rule.symbols, dot, token)));
  return answer;
}

// The texts that are symbols of sql-formatter's grammar.
const brackets = new Set(["(", ")", "[", "]", "{", "}"]);

function follows({ empty, types }, symbols, dot, token) {
  const text = `"${token.text}`;
  for (let at = dot; at < symbols.length; at++) {
    const symbol = symbols[at];
    if (typeof symbol !== "string") return ["*", token.type, text].includes(told(symbol));
    const first = types.get(symbol);
    if (first.has(token.type) || first.has(text) || first.has("*")) return true;
    if (!empty.has(symbol)) return false;
  }
  return true;
}

/** nearley.js with the lookahead in it. */
export function withLookahead(source) {
  const change = (from, to) => {
    if (!source.includes(from)) throw new Error(`nearley has changed: ${from}`);
    source = source.replace(from, to);
  };
  change("Column.prototype.process = function(nextColumn) {", "Column.prototype.process = function(lookahead) {\n        this.lookahead = lookahead;");
  change("var r = rules[i];", "var r = rules[i];\n            if (!canFollow(this.grammar, r, 0, this.lookahead)) continue;");
  change("Column.prototype.complete = function(left, right) {", "Column.prototype.complete = function(left, right) {\n        if (!canFollow(this.grammar, left.rule, left.dot + 1, this.lookahead)) return;");
  change("nextColumn.process();", "nextColumn.process(lexer.tokens && lexer.tokens[lexer.index]);");
  return source;
}
