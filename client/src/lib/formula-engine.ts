/**
 * QuickScope Formula Engine
 * Evaluates math expressions against channel data.
 *
 * Supports:
 *   - Standard operators: +, -, *, /, ^, ()
 *   - The functions in FUNCTIONS: math (abs, sqrt, pow, min, max, ...) and
 *     signal (diff, smooth, mavg, delay)
 *   - Channel names (resolved to sample arrays)
 *   - Scalar constants (pi, e)
 */
import { upperBound } from './binary-search';
import type { ChannelData } from './xrk-parser';

export type ChannelMap = Record<string, ChannelData>;

// ─── Interpolation helper ─────────────────────────────────────────────────────

function interpolateAt(ch: ChannelData, t: number): number {
  if (ch.timestamps.length === 0) return 0;
  if (t <= ch.timestamps[0]) return ch.values[0];
  if (t >= ch.timestamps[ch.timestamps.length - 1]) return ch.values[ch.timestamps.length - 1];

  // The guards above put t strictly inside the range, so 1 <= hi <= length - 1.
  const hi = upperBound(ch.timestamps, t);
  const lo = hi - 1;
  const t0 = ch.timestamps[lo];
  const t1 = ch.timestamps[hi];
  const frac = t1 === t0 ? 0 : (t - t0) / (t1 - t0);
  return ch.values[lo] + frac * (ch.values[hi] - ch.values[lo]);
}

/** Merge multiple timestamp arrays into a single sorted unique array */
function mergeTimestamps(arrays: number[][]): number[] {
  const set = new Set<number>();
  for (const arr of arrays) for (const t of arr) set.add(t);
  return Array.from(set).sort((a, b) => a - b);
}

// ─── Signal processing functions ──────────────────────────────────────────────

function applyDiff(ch: ChannelData): ChannelData {
  if (ch.timestamps.length < 2) return { timestamps: [], values: [] };
  const timestamps: number[] = [];
  const values: number[] = [];
  for (let i = 1; i < ch.timestamps.length; i++) {
    const dt = ch.timestamps[i] - ch.timestamps[i - 1];
    if (dt === 0) continue;
    timestamps.push(ch.timestamps[i]);
    values.push((ch.values[i] - ch.values[i - 1]) / (dt / 1000)); // per second
  }
  return { timestamps, values };
}

function applySmooth(ch: ChannelData, window: number): ChannelData {
  const n = ch.values.length;
  if (n === 0) return ch;
  const half = Math.floor(window / 2);
  const values = new Array<number>(n);
  // Sliding window: maintain running sum
  let sum = 0;
  for (let i = 0; i < Math.min(half + 1, n); i++) sum += ch.values[i];
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - half);
    const hi = Math.min(n - 1, i + half);
    // Expand window right
    if (i + half < n && i > 0) sum += ch.values[i + half];
    // Shrink window left
    if (i - half - 1 >= 0) sum -= ch.values[i - half - 1];
    values[i] = sum / (hi - lo + 1);
  }
  return { timestamps: ch.timestamps, values };
}

function applyMavg(ch: ChannelData, windowMs: number): ChannelData {
  const n = ch.timestamps.length;
  if (n === 0 || windowMs <= 0) return ch;

  // Time-weighted average over the trailing window [t - windowMs, t]: the
  // trapezoidal integral of the signal divided by the window length. Time
  // before the channel's first sample counts as 0, so the average ramps up
  // from 0 at the start of the session (FSAE EV.3.4.1.a: before the session
  // starts, power = 0). Integrating over time rather than counting samples
  // keeps the result correct when the sample rate varies or the log pauses.
  const ts = ch.timestamps;
  const vs = ch.values;
  // prefix[i] = integral of the signal from ts[0] to ts[i]
  const prefix = new Array<number>(n);
  prefix[0] = 0;
  for (let i = 1; i < n; i++) {
    prefix[i] = prefix[i - 1] + ((vs[i] + vs[i - 1]) / 2) * (ts[i] - ts[i - 1]);
  }

  const values = new Array<number>(n);
  let k = 0; // last index with ts[k] <= window start
  for (let i = 0; i < n; i++) {
    const start = ts[i] - windowMs;
    let integral: number;
    if (start <= ts[0]) {
      integral = prefix[i];
    } else {
      while (k + 1 < i && ts[k + 1] <= start) k++;
      const t0 = ts[k];
      const t1 = ts[k + 1];
      const vAtStart = t1 === t0 ? vs[k] : vs[k] + ((start - t0) / (t1 - t0)) * (vs[k + 1] - vs[k]);
      // Integral from ts[k] to the window start, removed from the prefix.
      const head = ((vs[k] + vAtStart) / 2) * (start - t0);
      integral = prefix[i] - prefix[k] - head;
    }
    values[i] = integral / windowMs;
  }
  return { timestamps: ts, values };
}

function applyDelay(ch: ChannelData, samples: number): ChannelData {
  const s = Math.floor(samples);
  const n = ch.timestamps.length;
  if (s === 0 || Math.abs(s) >= n) return ch;
  if (s > 0) {
    // Delay: value[i] shifts forward in time to timestamp[i + s]
    return {
      timestamps: ch.timestamps.slice(s),
      values: ch.values.slice(0, n - s),
    };
  } else {
    // Lead (negative delay): value[i] shifts backward in time to timestamp[i - |s|]
    const absS = Math.abs(s);
    return {
      timestamps: ch.timestamps.slice(0, n - absS),
      values: ch.values.slice(absS),
    };
  }
}

// ─── Tokenizer ────────────────────────────────────────────────────────────────

type TokenType =
  | 'number'
  | 'ident'
  | 'op'
  | 'lparen'
  | 'rparen'
  | 'comma'
  | 'eof';

interface Token {
  type: TokenType;
  value: string;
  pos: number;
  /** Index just past the token's last character in the source text. */
  end: number;
  /** True for a `[bracket quoted]` channel name. */
  quoted?: boolean;
}

/** A syntax error that also carries a plain-language message and the
 *  character range it refers to (for the formula editor's diagnostics).
 *  `message` keeps the original technical wording used by evaluateFormula. */
class ParseError extends Error {
  constructor(message: string, readonly friendly: string, readonly start: number, readonly end: number) {
    super(message);
  }
}

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  const push = (type: TokenType, value: string, pos: number, end: number, quoted?: boolean) =>
    tokens.push(quoted ? { type, value, pos, end, quoted } : { type, value, pos, end });
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i++; continue; }
    if (ch === '(') { push('lparen', '(', i, i + 1); i++; continue; }
    if (ch === ')') { push('rparen', ')', i, i + 1); i++; continue; }
    if (ch === ',') { push('comma', ',', i, i + 1); i++; continue; }
    if ('+-*/^'.includes(ch)) { push('op', ch, i, i + 1); i++; continue; }
    if (ch === '[') {
      // [Channel Name] — lets channels with spaces or symbols be referenced.
      const close = expr.indexOf(']', i + 1);
      if (close < 0) throw new ParseError(`Unclosed '[' at position ${i}`, "A '[' is never closed", i, expr.length);
      push('ident', expr.slice(i + 1, close), i, close + 1, true);
      i = close + 1;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      // number literal
      let j = i;
      while (j < expr.length && (expr[j] >= '0' && expr[j] <= '9' || expr[j] === '.')) j++;
      push('number', expr.slice(i, j), i, j);
      i = j;
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      let j = i;
      while (j < expr.length && (
        (expr[j] >= 'a' && expr[j] <= 'z') ||
        (expr[j] >= 'A' && expr[j] <= 'Z') ||
        (expr[j] >= '0' && expr[j] <= '9') ||
        expr[j] === '_'
      )) j++;
      push('ident', expr.slice(i, j), i, j);
      i = j;
      continue;
    }
    throw new ParseError(`Unexpected character '${ch}' at position ${i}`, `'${ch}' can't be used in a formula`, i, i + 1);
  }
  push('eof', '', expr.length, expr.length);
  return tokens;
}

// ─── AST types ────────────────────────────────────────────────────────────────

type ASTNode =
  | { kind: 'number'; value: number }
  | { kind: 'channel'; name: string; quoted?: boolean; start: number; end: number }
  | { kind: 'binop'; op: string; left: ASTNode; right: ASTNode }
  | { kind: 'unary'; op: string; arg: ASTNode }
  | { kind: 'call'; name: string; args: ASTNode[]; start: number; end: number };

// ─── Parser (recursive descent) ───────────────────────────────────────────────

class Parser {
  private tokens: Token[];
  private pos = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(): Token { return this.tokens[this.pos]; }
  private consume(): Token { return this.tokens[this.pos++]; }

  private prev(): Token | undefined { return this.tokens[this.pos - 1]; }

  /** Text of a token as the user would recognise it. */
  private static show(t: Token): string { return t.quoted ? `[${t.value}]` : t.value; }

  /** Two values sit next to each other with nothing joining them. */
  private missingOperator(next: Token): ParseError | null {
    const p = this.prev();
    const startsValue = next.type === 'ident' || next.type === 'number' || next.type === 'lparen';
    if (!p || !startsValue || !(p.type === 'ident' || p.type === 'number' || p.type === 'rparen')) return null;
    return new ParseError(
      `Unexpected token '${next.value}'`,
      `Add an operator (+ − × ÷) between ${Parser.show(p)} and ${Parser.show(next)}`,
      p.pos, next.end,
    );
  }

  private expectClose(open: Token): Token {
    const t = this.peek();
    if (t.type === 'rparen') return this.consume();
    const missing = this.missingOperator(t);
    if (missing) throw missing;
    if (t.type === 'eof') {
      throw new ParseError(`Expected rparen but got '' (eof)`, "A '(' is never closed", open.pos, open.end);
    }
    throw new ParseError(`Expected rparen but got '${t.value}' (${t.type})`, `Unexpected '${t.value}'`, t.pos, t.end);
  }

  parse(): ASTNode {
    const node = this.parseExpr();
    const t = this.peek();
    if (t.type !== 'eof') {
      const missing = this.missingOperator(t);
      if (missing) throw missing;
      const friendly = t.type === 'rparen' ? "There's an extra ')'" : `Unexpected '${t.value}'`;
      throw new ParseError(`Unexpected token '${t.value}'`, friendly, t.pos, t.end);
    }
    return node;
  }

  private parseExpr(): ASTNode { return this.parseAddSub(); }

  private parseAddSub(): ASTNode {
    let left = this.parseMulDiv();
    while (this.peek().type === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.consume().value;
      const right = this.parseMulDiv();
      left = { kind: 'binop', op, left, right };
    }
    return left;
  }

  private parseMulDiv(): ASTNode {
    let left = this.parseUnary();
    while (this.peek().type === 'op' && (this.peek().value === '*' || this.peek().value === '/')) {
      const op = this.consume().value;
      const right = this.parseUnary();
      left = { kind: 'binop', op, left, right };
    }
    return left;
  }

  /** Unary +/- binds looser than ^, as in math and Python: -2^2 = -(2^2). */
  private parseUnary(): ASTNode {
    if (this.peek().type === 'op' && this.peek().value === '-') {
      this.consume();
      return { kind: 'unary', op: '-', arg: this.parseUnary() };
    }
    if (this.peek().type === 'op' && this.peek().value === '+') {
      this.consume();
      return this.parseUnary();
    }
    return this.parsePow();
  }

  /** Parse ^ as right-associative: a^b^c = a^(b^c). The exponent may carry a sign: 2^-1. */
  private parsePow(): ASTNode {
    const base = this.parseAtom();
    if (this.peek().type === 'op' && this.peek().value === '^') {
      this.consume();
      const exponent = this.parseUnary();
      return { kind: 'binop', op: '^', left: base, right: exponent };
    }
    return base;
  }

  private parseAtom(): ASTNode {
    const t = this.peek();

    if (t.type === 'number') {
      this.consume();
      return { kind: 'number', value: parseFloat(t.value) };
    }

    if (t.type === 'lparen') {
      const open = this.consume();
      const inner = this.parseExpr();
      this.expectClose(open);
      return inner;
    }

    if (t.type === 'ident') {
      this.consume();
      // Check for function call (a [quoted] name is always a channel)
      if (!t.quoted && this.peek().type === 'lparen') {
        const open = this.consume(); // consume '('
        const args: ASTNode[] = [];
        if (this.peek().type !== 'rparen') {
          args.push(this.parseExpr());
          while (this.peek().type === 'comma') {
            this.consume();
            args.push(this.parseExpr());
          }
        }
        const close = this.expectClose(open);
        return { kind: 'call', name: t.value, args, start: t.pos, end: close.end };
      }
      // Channel identifier (falls back to e/pi constant if channel not present)
      return t.quoted
        ? { kind: 'channel', name: t.value, quoted: true, start: t.pos, end: t.end }
        : { kind: 'channel', name: t.value, start: t.pos, end: t.end };
    }

    const p = this.prev();
    const friendly = t.type === 'eof'
      ? (p && p.type === 'op' ? `Missing something after the '${p.value}'`
        : p && p.type === 'comma' ? "Missing something after the ','"
        : p && p.type === 'lparen' ? "Missing something inside the '('"
        : 'The formula is empty')
      : p && p.type === 'op' ? `Missing something between '${p.value}' and '${t.value}'`
      : `Unexpected '${t.value}'`;
    const at = t.type === 'eof' && p ? p : t;
    throw new ParseError(`Unexpected token '${t.value}' at position ${t.pos}`, friendly, at.pos, at.end);
  }
}

// ─── Evaluator ────────────────────────────────────────────────────────────────

/** What evaluating a node yields: a number for a constant subtree, else a channel. */
type EvalResult = number | ChannelData;

/** A number passed where a channel is expected becomes one sample at t=0. */
function ensureChannel(v: EvalResult): ChannelData {
  return typeof v === 'number' ? { timestamps: [0], values: [v] } : v;
}

/** Timestamps for combining two operands, at least one of them a channel.
 *  A scalar takes on the channel's timestamps; it must never add samples of
 *  its own (that would fabricate a point at t=0 before the channel starts). */
function combinedTimestamps(a: EvalResult, b: EvalResult): number[] {
  if (typeof a === 'number') return (b as ChannelData).timestamps;
  if (typeof b === 'number') return a.timestamps;
  return mergeTimestamps([a.timestamps, b.timestamps]);
}

/** Pointwise f over two operands on their combined timestamps. */
function combine(a: EvalResult, b: EvalResult, f: (x: number, y: number) => number): ChannelData {
  const ts = combinedTimestamps(a, b);
  const values = ts.map(t => {
    const av = typeof a === 'number' ? a : interpolateAt(a, t);
    const bv = typeof b === 'number' ? b : interpolateAt(b, t);
    return f(av, bv);
  });
  return { timestamps: ts, values };
}

function applyBinop(op: string, a: EvalResult, b: EvalResult): EvalResult {
  // Scalar × scalar
  if (typeof a === 'number' && typeof b === 'number') {
    switch (op) {
      case '+': return a + b;
      case '-': return a - b;
      case '*': return a * b;
      case '/': return b !== 0 ? a / b : NaN;
      case '^': return Math.pow(a, b);
    }
  }

  // At least one is a channel — interpolate onto the combined timestamps
  return combine(a, b, (av, bv) => {
    switch (op) {
      case '+': return av + bv;
      case '-': return av - bv;
      case '*': return av * bv;
      case '/': return bv !== 0 ? av / bv : NaN;
      case '^': return Math.pow(av, bv);
      default: return NaN;
    }
  });
}

/** A one-number function, applied to each sample of a channel. */
function pointwise(f: (x: number) => number) {
  return ([x]: EvalResult[]): EvalResult =>
    typeof x === 'number' ? f(x) : { timestamps: x.timestamps, values: x.values.map(f) };
}

function pairwise(f: (a: number, b: number) => number) {
  return ([a, b]: EvalResult[]): EvalResult =>
    typeof a === 'number' && typeof b === 'number' ? f(a, b) : combine(a, b, f);
}

interface FormulaFunction {
  arity: number;
  /** Added to the wrong-argument-count error. */
  arityHint?: string;
  /** Plain-language help shown in the editor. */
  signature: string;
  description: string;
  apply: (args: EvalResult[]) => EvalResult;
}

/** Every function a formula can call, by lowercase name, in help order. */
const FUNCTIONS = new Map<string, FormulaFunction>(Object.entries({
  abs: { arity: 1, signature: 'abs(x)', description: 'Absolute value (drops the minus sign)', apply: pointwise(Math.abs) },
  sqrt: { arity: 1, signature: 'sqrt(x)', description: 'Square root', apply: pointwise(Math.sqrt) },
  pow: { arity: 2, signature: 'pow(x, power)', description: 'x raised to a power (same as x ^ power)', apply: ([a, b]) => applyBinop('^', a, b) },
  min: { arity: 2, signature: 'min(a, b)', description: 'The smaller of two values at each moment', apply: pairwise(Math.min) },
  max: { arity: 2, signature: 'max(a, b)', description: 'The larger of two values at each moment', apply: pairwise(Math.max) },
  round: { arity: 1, signature: 'round(x)', description: 'Round to the nearest whole number', apply: pointwise(Math.round) },
  floor: { arity: 1, signature: 'floor(x)', description: 'Round down', apply: pointwise(Math.floor) },
  ceil: { arity: 1, signature: 'ceil(x)', description: 'Round up', apply: pointwise(Math.ceil) },
  sign: { arity: 1, signature: 'sign(x)', description: '−1, 0 or 1 depending on the sign', apply: pointwise(Math.sign) },
  sin: { arity: 1, signature: 'sin(radians)', description: 'Sine (input in radians)', apply: pointwise(Math.sin) },
  cos: { arity: 1, signature: 'cos(radians)', description: 'Cosine (input in radians)', apply: pointwise(Math.cos) },
  tan: { arity: 1, signature: 'tan(radians)', description: 'Tangent (input in radians)', apply: pointwise(Math.tan) },
  log: { arity: 1, signature: 'log(x)', description: 'Natural logarithm', apply: pointwise(Math.log) },
  log10: { arity: 1, signature: 'log10(x)', description: 'Base-10 logarithm', apply: pointwise(Math.log10) },
  log2: { arity: 1, signature: 'log2(x)', description: 'Base-2 logarithm', apply: pointwise(Math.log2) },
  exp: { arity: 1, signature: 'exp(x)', description: 'e raised to x', apply: pointwise(Math.exp) },
  diff: { arity: 1, signature: 'diff(channel)', description: 'Rate of change per second', apply: ([x]) => applyDiff(ensureChannel(x)) },
  mavg: {
    arity: 2, arityHint: ': expression, window_ms',
    signature: 'mavg(channel, milliseconds)', description: 'Moving average over a time window',
    apply: ([x, win]) => {
      if (typeof win !== 'number') throw new Error('mavg() window must be a number (milliseconds)');
      return applyMavg(ensureChannel(x), win);
    },
  },
  smooth: {
    arity: 2, signature: 'smooth(channel, samples)', description: 'Moving average over a number of samples',
    apply: ([x, win]) => {
      if (typeof win !== 'number') throw new Error('smooth() window must be a number');
      return applySmooth(ensureChannel(x), Math.round(win));
    },
  },
  delay: {
    arity: 2, signature: 'delay(channel, samples)', description: 'Shift later in time by a number of samples (negative = earlier)',
    apply: ([x, n]) => {
      if (typeof n !== 'number') throw new Error('delay() samples must be a number');
      return applyDelay(ensureChannel(x), n);
    },
  },
} satisfies Record<string, FormulaFunction>));

/** Names that stand for a number when no channel has them (and aren't [quoted]). */
const CONSTANTS = new Map([['e', Math.E], ['pi', Math.PI], ['PI', Math.PI]]);

function evalNode(node: ASTNode, channels: ChannelMap): EvalResult {
  switch (node.kind) {
    case 'number':
      return node.value;

    case 'channel': {
      const ch = channels[node.name];
      if (ch) return ch;
      const constant = node.quoted ? undefined : CONSTANTS.get(node.name);
      if (constant === undefined) throw new Error(`Unknown channel: '${node.name}'`);
      return constant;
    }

    case 'unary': {
      const v = evalNode(node.arg, channels);
      if (typeof v === 'number') return -v;
      return { timestamps: v.timestamps, values: v.values.map(x => -x) };
    }

    case 'binop': {
      const left = evalNode(node.left, channels);
      const right = evalNode(node.right, channels);
      return applyBinop(node.op, left, right);
    }

    case 'call': {
      const name = node.name.toLowerCase();
      const fn = FUNCTIONS.get(name);
      if (!fn) throw new Error(`Unknown function: '${node.name}'`);
      // Checked before the arguments, so a wrong count is reported first.
      if (node.args.length !== fn.arity) {
        throw new Error(`${name}() takes ${fn.arity} argument${fn.arity === 1 ? '' : 's'}${fn.arityHint ?? ''}`);
      }
      return fn.apply(node.args.map(a => evalNode(a, channels)));
    }
  }
}

// ─── AST helpers ──────────────────────────────────────────────────────────────

function walkChannelNames(node: ASTNode, out: Set<string>): void {
  switch (node.kind) {
    case 'channel': out.add(node.name); return;
    case 'unary': walkChannelNames(node.arg, out); return;
    case 'binop':
      walkChannelNames(node.left, out);
      walkChannelNames(node.right, out);
      return;
    case 'call':
      for (const a of node.args) walkChannelNames(a, out);
      return;
  }
}

/** Extract identifiers the parser treats as channel references.
 *  Returns [] if the expression doesn't parse — caller can ignore and let
 *  the real evaluator surface the syntax error later. */
export function extractChannelNames(expression: string): string[] {
  try {
    const tokens = tokenize(expression.trim());
    const ast = new Parser(tokens).parse();
    const names = new Set<string>();
    walkChannelNames(ast, names);
    return Array.from(names);
  } catch {
    return [];
  }
}

// ─── Editor helpers ───────────────────────────────────────────────────────────

/** Plain-language reference for every function the engine supports. */
export const FUNCTION_HELP: { name: string; signature: string; description: string }[] =
  Array.from(FUNCTIONS, ([name, { signature, description }]) => ({ name, signature, description }));

const PLAIN_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** How to write a channel code inside a formula: bare when it's a plain
 *  identifier that isn't also a function name, otherwise `[quoted]`. */
export function formatChannelRef(code: string): string {
  return PLAIN_IDENT.test(code) && !FUNCTIONS.has(code.toLowerCase()) ? code : `[${code}]`;
}

export interface FormulaProblem {
  message: string;
  start: number;
  end: number;
}

function checkNode(node: ASTNode, isKnown: (name: string) => boolean): FormulaProblem | null {
  switch (node.kind) {
    case 'number': return null;
    case 'channel':
      if (isKnown(node.name)) return null;
      if (!node.quoted && CONSTANTS.has(node.name)) return null;
      return { message: `There's no channel called '${node.name}' in this session`, start: node.start, end: node.end };
    case 'unary': return checkNode(node.arg, isKnown);
    case 'binop': return checkNode(node.left, isKnown) ?? checkNode(node.right, isKnown);
    case 'call': {
      const fn = FUNCTIONS.get(node.name.toLowerCase());
      if (!fn) {
        return { message: `Unknown function '${node.name}'`, start: node.start, end: node.start + node.name.length };
      }
      if (node.args.length !== fn.arity) {
        const inputs = fn.arity === 1 ? '1 input' : `${fn.arity} inputs`;
        return { message: `${node.name}() needs ${inputs}: ${fn.signature}`, start: node.start, end: node.end };
      }
      for (const a of node.args) {
        const p = checkNode(a, isKnown);
        if (p) return p;
      }
      return null;
    }
  }
}

/** Check a formula without evaluating it. Returns a plain-language problem
 *  with the character range it refers to, or null when the formula is fine. */
export function checkFormula(expr: string, isKnown: (name: string) => boolean): FormulaProblem | null {
  try {
    const ast = new Parser(tokenize(expr)).parse();
    return checkNode(ast, isKnown);
  } catch (err) {
    if (err instanceof ParseError) return { message: err.friendly, start: err.start, end: err.end };
    return { message: err instanceof Error ? err.message : String(err), start: 0, end: expr.length };
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

// Parsed formulas by source text. A live widget evaluates the same formula on
// every snapshot (several times a second); parsing it once is enough. Evaluation
// never changes the tree, and a formula that fails to parse fails the same way
// each time, so the error is remembered too.
const PARSE_CACHE_MAX = 500;
const parseCache = new Map<string, { ast: ASTNode } | { error: Error }>();

function parseCached(expression: string): ASTNode {
  const key = expression.trim();
  let entry = parseCache.get(key);
  if (!entry) {
    try {
      entry = { ast: new Parser(tokenize(key)).parse() };
    } catch (err) {
      entry = { error: err instanceof Error ? err : new Error(String(err)) };
    }
    if (parseCache.size >= PARSE_CACHE_MAX) parseCache.clear();
    parseCache.set(key, entry);
  }
  if ('error' in entry) throw entry.error;
  return entry.ast;
}

/**
 * Evaluate a math formula expression.
 * Returns { timestamps, values } on success, or an error string.
 */
export function evaluateFormula(
  expression: string,
  channels: ChannelMap,
): ChannelData | string {
  try {
    const result = evalNode(parseCached(expression), channels);
    if (typeof result === 'number') {
      if (!Number.isFinite(result)) {
        return 'Expression evaluated to non-finite result (division by zero)';
      }
      return { timestamps: [0], values: [result] };
    }
    // Filter NaN values
    const clean: ChannelData = { timestamps: [], values: [] };
    for (let i = 0; i < result.timestamps.length; i++) {
      if (isFinite(result.values[i])) {
        clean.timestamps.push(result.timestamps[i]);
        clean.values.push(result.values[i]);
      }
    }
    return clean;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

