// Safe arithmetic evaluator — tokenizer + shunting-yard + RPN evaluation. No eval().
//
// Supports: + - * / % ^ (right-assoc), unary minus/plus, parentheses, implicit
// percent ("15% of 80" → 12, "80 + 15%" → 92), constants (pi, e, tau, phi),
// functions (sqrt, cbrt, abs, round(x[,digits]), floor, ceil, trunc, sign,
// ln, log (base 10), log2, log(x, base), exp, pow, sin/cos/tan (+ a/h variants,
// radians), deg(x)=x·180/π, rad, min, max, avg/mean, sum, hypot, fact), thousands
// separators ("1,234.5") and factorial postfix "5!".
export class MathError extends Error {
  constructor(message: string, public readonly position?: number) {
    super(message);
    this.name = "MathError";
  }
}

type Tok =
  | { t: "num"; v: number; pos: number }
  | { t: "op"; v: string; pos: number; unary?: boolean }
  | { t: "lp"; pos: number }
  | { t: "rp"; pos: number }
  | { t: "comma"; pos: number }
  | { t: "fn"; v: string; pos: number }
  | { t: "pct"; pos: number }
  | { t: "fact"; pos: number };

export const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E, tau: 2 * Math.PI, phi: (1 + Math.sqrt(5)) / 2, inf: Infinity };

type Fn = { min: number; max: number; f: (...a: number[]) => number };
const factorial = (n: number): number => {
  if (!Number.isInteger(n) || n < 0) throw new MathError("factorial needs a non-negative integer");
  if (n > 170) return Infinity;
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
};

export const FUNCTIONS: Record<string, Fn> = {
  sqrt: { min: 1, max: 1, f: Math.sqrt },
  cbrt: { min: 1, max: 1, f: Math.cbrt },
  abs: { min: 1, max: 1, f: Math.abs },
  round: { min: 1, max: 2, f: (x, d = 0) => { const m = 10 ** d; return Math.round(x * m) / m; } },
  floor: { min: 1, max: 1, f: Math.floor },
  ceil: { min: 1, max: 1, f: Math.ceil },
  trunc: { min: 1, max: 1, f: Math.trunc },
  sign: { min: 1, max: 1, f: Math.sign },
  ln: { min: 1, max: 1, f: Math.log },
  log: { min: 1, max: 2, f: (x, b) => (b === undefined ? Math.log10(x) : Math.log(x) / Math.log(b)) },
  log10: { min: 1, max: 1, f: Math.log10 },
  log2: { min: 1, max: 1, f: Math.log2 },
  exp: { min: 1, max: 1, f: Math.exp },
  pow: { min: 2, max: 2, f: Math.pow },
  sin: { min: 1, max: 1, f: Math.sin },
  cos: { min: 1, max: 1, f: Math.cos },
  tan: { min: 1, max: 1, f: Math.tan },
  asin: { min: 1, max: 1, f: Math.asin },
  acos: { min: 1, max: 1, f: Math.acos },
  atan: { min: 1, max: 1, f: Math.atan },
  atan2: { min: 2, max: 2, f: Math.atan2 },
  sinh: { min: 1, max: 1, f: Math.sinh },
  cosh: { min: 1, max: 1, f: Math.cosh },
  tanh: { min: 1, max: 1, f: Math.tanh },
  deg: { min: 1, max: 1, f: (x) => (x * 180) / Math.PI },
  rad: { min: 1, max: 1, f: (x) => (x * Math.PI) / 180 },
  min: { min: 1, max: Infinity, f: Math.min },
  max: { min: 1, max: Infinity, f: Math.max },
  sum: { min: 1, max: Infinity, f: (...a) => a.reduce((s, x) => s + x, 0) },
  avg: { min: 1, max: Infinity, f: (...a) => a.reduce((s, x) => s + x, 0) / a.length },
  mean: { min: 1, max: Infinity, f: (...a) => a.reduce((s, x) => s + x, 0) / a.length },
  hypot: { min: 1, max: Infinity, f: Math.hypot },
  fact: { min: 1, max: 1, f: factorial },
};

const PREC: Record<string, number> = { "+": 1, "-": 1, "*": 2, "/": 2, "%": 2, "of": 2, "^": 4, "u-": 3, "u+": 3 };
const RIGHT = new Set(["^", "u-", "u+"]);

export function tokenize(src: string): Tok[] {
  const s = src.replace(/×/g, "*").replace(/÷/g, "/").replace(/−/g, "-").replace(/\*\*/g, "^");
  const toks: Tok[] = [];
  let i = 0;
  const prevIsValue = () => {
    const p = toks[toks.length - 1];
    return !!p && (p.t === "num" || p.t === "rp" || p.t === "pct" || p.t === "fact");
  };
  while (i < s.length) {
    const ch = s[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    // number: 1,234.56 | .5 | 1e3
    if (/[0-9.]/.test(ch)) {
      const m = /^(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(s.slice(i));
      const raw = m?.[0] ?? "";
      if (!raw || raw === ".") throw new MathError(`Unexpected "${ch}"`, i);
      const v = Number(raw.replace(/,/g, ""));
      if (!Number.isFinite(v)) throw new MathError(`Bad number "${raw}"`, i);
      if (prevIsValue()) toks.push({ t: "op", v: "*", pos: i }); // implicit multiplication: "2(3)" handled below; "(2)3"
      toks.push({ t: "num", v, pos: i });
      i += raw.length;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const m = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(s.slice(i))!;
      const word = m[0].toLowerCase();
      const next = s.slice(i + word.length).replace(/^\s+/, "");
      if (word === "of") {
        toks.push({ t: "op", v: "of", pos: i });
      } else if (word === "mod") {
        toks.push({ t: "op", v: "%", pos: i });
      } else if (Object.hasOwn(FUNCTIONS, word) && next.startsWith("(")) {
        if (prevIsValue()) toks.push({ t: "op", v: "*", pos: i });
        toks.push({ t: "fn", v: word, pos: i });
      } else if (Object.hasOwn(CONSTANTS, word)) {
        if (prevIsValue()) toks.push({ t: "op", v: "*", pos: i });
        toks.push({ t: "num", v: CONSTANTS[word]!, pos: i });
      } else if (Object.hasOwn(FUNCTIONS, word)) {
        throw new MathError(`Function "${word}" needs parentheses, e.g. ${word}(x)`, i);
      } else {
        throw new MathError(`Unknown identifier "${m[0]}"`, i);
      }
      i += m[0].length;
      continue;
    }
    switch (ch) {
      case "(":
        if (prevIsValue()) toks.push({ t: "op", v: "*", pos: i });
        toks.push({ t: "lp", pos: i });
        break;
      case ")":
        toks.push({ t: "rp", pos: i });
        break;
      case ",":
        toks.push({ t: "comma", pos: i });
        break;
      case "!":
        toks.push({ t: "fact", pos: i });
        break;
      case "%": {
        // "%" after a value and followed by an operand → modulo; else percent postfix.
        const rest = s.slice(i + 1).replace(/^\s+/, "");
        const operandFollows = /^[0-9.(a-zA-Z_]/.test(rest) && !/^(of|mod)\b/.test(rest);
        if (prevIsValue() && operandFollows) toks.push({ t: "op", v: "%", pos: i });
        else toks.push({ t: "pct", pos: i });
        break;
      }
      case "+":
      case "-":
      case "*":
      case "/":
      case "^": {
        const unary = (ch === "-" || ch === "+") && !prevIsValue();
        toks.push({ t: "op", v: unary ? `u${ch}` : ch, pos: i, unary });
        break;
      }
      default:
        throw new MathError(`Unexpected character "${ch}"`, i);
    }
    i++;
  }
  return toks;
}

type Rpn = Tok | { t: "call"; v: string; argc: number; pos: number };

/** Shunting-yard: infix tokens → RPN. */
export function toRpn(toks: Tok[]): Rpn[] {
  const out: Rpn[] = [];
  const stack: Tok[] = [];
  const argc: number[] = []; // per open paren that follows a function
  for (const tok of toks) {
    switch (tok.t) {
      case "num":
        out.push(tok);
        break;
      case "pct":
      case "fact":
        out.push(tok); // postfix: applies to the value already on the output
        break;
      case "fn":
        stack.push(tok);
        break;
      case "comma": {
        while (stack.length && stack[stack.length - 1]!.t !== "lp") out.push(stack.pop()!);
        if (!stack.length) throw new MathError("Misplaced comma", tok.pos);
        if (argc.length) argc[argc.length - 1]!++;
        break;
      }
      case "op": {
        const p1 = PREC[tok.v]!;
        while (stack.length) {
          const top = stack[stack.length - 1]!;
          if (top.t !== "op") break;
          const p2 = PREC[top.v]!;
          if (p2 > p1 || (p2 === p1 && !RIGHT.has(tok.v))) out.push(stack.pop()!);
          else break;
        }
        stack.push(tok);
        break;
      }
      case "lp": {
        stack.push(tok);
        const below = stack[stack.length - 2];
        argc.push(below && below.t === "fn" ? 1 : -1);
        break;
      }
      case "rp": {
        while (stack.length && stack[stack.length - 1]!.t !== "lp") out.push(stack.pop()!);
        if (!stack.length) throw new MathError("Unmatched ')'", tok.pos);
        stack.pop(); // lp
        const n = argc.pop() ?? -1;
        const fn = stack[stack.length - 1];
        if (fn && fn.t === "fn") {
          stack.pop();
          // An empty call "f()" still reports argc 1 here and fails later with "Missing operand".
          out.push({ t: "call", v: fn.v, argc: n < 0 ? 1 : n, pos: fn.pos });
        }
        break;
      }
    }
  }
  while (stack.length) {
    const t = stack.pop()!;
    if (t.t === "lp") throw new MathError("Unmatched '('", t.pos);
    if (t.t === "fn") throw new MathError(`Function "${t.v}" missing arguments`, t.pos);
    out.push(t);
  }
  return out;
}

const PCT = Symbol("percent");
type Val = number | { [PCT]: number };
const isPct = (v: Val): v is { [PCT]: number } => typeof v === "object";
const asNum = (v: Val): number => (isPct(v) ? v[PCT] / 100 : v);

/** Evaluate RPN. Percent values stay tagged so "80 + 15%" means 80 × 1.15. */
export function evalRpn(rpn: Rpn[]): number {
  const st: Val[] = [];
  const pop = (what: string, pos?: number): Val => {
    if (!st.length) throw new MathError(`Missing operand for ${what}`, pos);
    return st.pop()!;
  };
  for (const tok of rpn) {
    switch (tok.t) {
      case "num":
        st.push(tok.v);
        break;
      case "pct": {
        const v = pop("%", tok.pos);
        st.push({ [PCT]: asNum(v) * (isPct(v) ? 100 : 1) });
        break;
      }
      case "fact":
        st.push(factorial(asNum(pop("!", tok.pos))));
        break;
      case "call": {
        const spec = FUNCTIONS[tok.v]!;
        if (tok.argc < spec.min || tok.argc > spec.max) throw new MathError(`${tok.v}() takes ${spec.min === spec.max ? spec.min : `${spec.min}–${spec.max === Infinity ? "n" : spec.max}`} argument(s), got ${tok.argc}`, tok.pos);
        const args: number[] = [];
        for (let i = 0; i < tok.argc; i++) args.unshift(asNum(pop(tok.v, tok.pos)));
        st.push(spec.f(...args));
        break;
      }
      case "op": {
        if (tok.v === "u-" || tok.v === "u+") {
          const v = pop(tok.v[1]!, tok.pos);
          st.push(isPct(v) ? { [PCT]: tok.v === "u-" ? -v[PCT] : v[PCT] } : tok.v === "u-" ? -v : v);
          break;
        }
        const b = pop(tok.v, tok.pos);
        const a = pop(tok.v, tok.pos);
        const an = asNum(a);
        const bn = asNum(b);
        switch (tok.v) {
          case "+":
            st.push(isPct(b) && !isPct(a) ? an * (1 + bn) : an + bn);
            break;
          case "-":
            st.push(isPct(b) && !isPct(a) ? an * (1 - bn) : an - bn);
            break;
          case "*":
            st.push(an * bn);
            break;
          case "of":
            st.push(an * bn); // "15% of 80": a is 0.15
            break;
          case "/":
            if (bn === 0) throw new MathError("Division by zero", tok.pos);
            st.push(an / bn);
            break;
          case "%":
            if (bn === 0) throw new MathError("Modulo by zero", tok.pos);
            st.push(an % bn);
            break;
          case "^":
            st.push(an ** bn);
            break;
          default:
            throw new MathError(`Unknown operator ${tok.v}`, tok.pos);
        }
        break;
      }
      default:
        throw new MathError("Internal: unexpected token");
    }
  }
  if (st.length !== 1) throw new MathError(st.length === 0 ? "Empty expression" : "Malformed expression (too many operands)");
  return asNum(st[0]!);
}

/** Evaluate an arithmetic expression safely. Throws MathError with a position for bad input. */
export function evaluate(expression: string): number {
  const src = String(expression ?? "").trim();
  if (!src) throw new MathError("Empty expression");
  if (src.length > 2000) throw new MathError("Expression too long");
  const result = evalRpn(toRpn(tokenize(src)));
  if (typeof result !== "number" || Number.isNaN(result)) throw new MathError("Result is not a number (check domain, e.g. sqrt of a negative)");
  return result;
}

/** Human-friendly number formatting: trims float noise, keeps big ints exact. */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return n > 0 ? "∞" : n < 0 ? "-∞" : "NaN";
  if (Number.isInteger(n) && Math.abs(n) < 1e21) return n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  const abs = Math.abs(n);
  if (abs >= 1e21 || abs < 1e-9) return n.toExponential(6).replace(/\.?0+e/, "e");
  const rounded = Number(n.toPrecision(12));
  return rounded.toLocaleString("en-US", { maximumFractionDigits: 10 });
}
